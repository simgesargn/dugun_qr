import type { VercelRequest, VercelResponse } from '@vercel/node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHealthHandler } from '../api/health'
import {
  parseServerConfig,
  type ServerConfig,
} from '../server/config'

interface ResponseState {
  statusCode?: number
  body?: unknown
  readonly headers: Map<string, unknown>
}

function createRequest(method: string): VercelRequest {
  return { method } as VercelRequest
}

function createResponse(): {
  readonly response: VercelResponse
  readonly state: ResponseState
} {
  const state: ResponseState = {
    headers: new Map<string, unknown>(),
  }

  const responseMethods = {
    setHeader(name: string, value: unknown) {
      state.headers.set(name.toLowerCase(), value)
      return responseMethods
    },
    status(statusCode: number) {
      state.statusCode = statusCode
      return responseMethods
    },
    json(body: unknown) {
      state.body = body
      return responseMethods
    },
  }

  return {
    response: responseMethods as unknown as VercelResponse,
    state,
  }
}

function createConfig(): ServerConfig {
  return parseServerConfig({
    GOOGLE_CLIENT_ID: 'health-test-client-id',
    GOOGLE_CLIENT_SECRET: 'health-test-client-secret',
    GOOGLE_REFRESH_TOKEN: 'health-test-refresh-token',
    GOOGLE_DRIVE_FOLDER_ID: 'health-test-folder-id',
    EVENT_TOKEN: 'health-test-event-token-at-least-32-characters',
    UPLOADS_ENABLED: 'true',
    MAX_FILE_SIZE_BYTES: '2048',
    ALLOWED_ORIGIN: 'https://health-test-origin.invalid',
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('GET /api/health', () => {
  it('returns health status and upload availability for GET', () => {
    const handler = createHealthHandler(() => createConfig())
    const { response, state } = createResponse()

    handler(createRequest('GET'), response)

    expect(state.statusCode).toBe(200)
    expect(state.body).toEqual({
      status: 'ok',
      uploadsEnabled: true,
      oauthConfigured: true,
    })
    expect(state.headers.get('cache-control')).toBe('no-store')
  })

  it('rejects non-GET methods without loading configuration', () => {
    const loadConfig = vi.fn(() => createConfig())
    const handler = createHealthHandler(loadConfig)
    const { response, state } = createResponse()

    handler(createRequest('POST'), response)

    expect(loadConfig).not.toHaveBeenCalled()
    expect(state.statusCode).toBe(405)
    expect(state.body).toEqual({ error: 'Method not allowed.' })
    expect(state.headers.get('allow')).toBe('GET')
    expect(state.headers.get('cache-control')).toBe('no-store')
  })

  it('never includes server configuration values in its response', () => {
    const config = createConfig()
    const handler = createHealthHandler(() => config)
    const { response, state } = createResponse()

    handler(createRequest('GET'), response)

    const serializedBody = JSON.stringify(state.body)
    const privateValues = [
      config.googleClientId,
      config.googleClientSecret,
      config.googleRefreshToken,
      config.googleDriveFolderId,
      config.eventToken,
      config.allowedOrigin,
    ]

    for (const privateValue of privateValues) {
      expect(serializedBody).not.toContain(privateValue)
    }
  })

  it('reports OAuth configuration locally without contacting Google', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const config: ServerConfig = {
      ...createConfig(),
      googleRefreshToken: '',
    }
    const handler = createHealthHandler(() => config)
    const { response, state } = createResponse()

    handler(createRequest('GET'), response)

    expect(state.statusCode).toBe(200)
    expect(state.body).toEqual({
      status: 'ok',
      uploadsEnabled: true,
      oauthConfigured: false,
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns a generic 500 and logs only a sanitized diagnostic', () => {
    const secretMarker = 'must-not-appear-in-output'
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const handler = createHealthHandler(() =>
      parseServerConfig({
        GOOGLE_CLIENT_ID: secretMarker,
        GOOGLE_CLIENT_SECRET: secretMarker,
        GOOGLE_REFRESH_TOKEN: secretMarker,
        GOOGLE_DRIVE_FOLDER_ID: secretMarker,
        EVENT_TOKEN: secretMarker,
        UPLOADS_ENABLED: secretMarker,
        MAX_FILE_SIZE_BYTES: '2048',
        ALLOWED_ORIGIN: 'https://health-test-origin.invalid',
      }),
    )
    const { response, state } = createResponse()

    handler(createRequest('GET'), response)

    expect(state.statusCode).toBe(500)
    expect(state.body).toEqual({ status: 'error' })
    expect(state.headers.get('cache-control')).toBe('no-store')

    const loggedDiagnostic = errorSpy.mock.calls.flat().join(' ')
    expect(loggedDiagnostic).toContain('UPLOADS_ENABLED')
    expect(loggedDiagnostic).not.toContain(secretMarker)
  })
})
