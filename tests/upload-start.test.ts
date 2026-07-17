import type { VercelRequest, VercelResponse } from '@vercel/node'
import { describe, expect, it, vi } from 'vitest'
import { createUploadStartHandler } from '../api/upload/start'
import {
  parseServerConfig,
  type ServerConfig,
} from '../server/config'
import { createInMemoryRateLimiter } from '../server/rate-limit'

const ALLOWED_ORIGIN = 'https://upload-client.test'
const EVENT_TOKEN = 'event-token-test-secret-at-least-32-characters'
const ACCESS_TOKEN = 'access-token-test-secret'
const FOLDER_ID = 'drive-folder-test-secret'
const SESSION_URL =
  'https://www.googleapis.com/upload/drive/v3/files?upload_id=test-session'
const FIXED_UUID = '123e4567-e89b-12d3-a456-426614174000'

interface UploadBody {
  readonly filename: string
  readonly mimeType: string
  readonly size: number
  readonly eventToken: string
}

interface RequestOptions {
  readonly method?: string
  readonly body?: unknown
  readonly headers?: Readonly<Record<string, string>>
}

interface ResponseState {
  statusCode?: number
  body?: unknown
  ended: boolean
  readonly headers: Map<string, unknown>
}

interface HandlerHarnessOptions {
  readonly config?: ServerConfig
  readonly loadConfig?: () => ServerConfig
  readonly responseFactory?: () => Response
  readonly rateLimiter?: ReturnType<typeof createInMemoryRateLimiter>
  readonly getClientKey?: (request: VercelRequest) => string
}

function createConfig(
  overrides: Partial<ServerConfig> = {},
): ServerConfig {
  return {
    ...parseServerConfig({
      GOOGLE_CLIENT_ID: 'client-id-test-secret',
      GOOGLE_CLIENT_SECRET: 'client-secret-test-secret',
      GOOGLE_REFRESH_TOKEN: 'refresh-token-test-secret',
      GOOGLE_DRIVE_FOLDER_ID: FOLDER_ID,
      EVENT_TOKEN,
      UPLOADS_ENABLED: 'true',
      MAX_FILE_SIZE_BYTES: '20000000',
      ALLOWED_ORIGIN,
      UPLOAD_RATE_LIMIT: '100',
      UPLOAD_RATE_WINDOW_MS: '60000',
    }),
    ...overrides,
  }
}

function validBody(overrides: Partial<UploadBody> = {}): UploadBody {
  return {
    filename: 'IMG_1234.HEIC',
    mimeType: 'image/heic',
    size: 12_345_678,
    eventToken: EVENT_TOKEN,
    ...overrides,
  }
}

function createRequest(
  options: RequestOptions = {},
): VercelRequest {
  return {
    method: options.method ?? 'POST',
    body: options.body ?? validBody(),
    headers: {
      origin: ALLOWED_ORIGIN,
      'content-type': 'application/json',
      ...options.headers,
    },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as VercelRequest
}

function createResponse(): {
  readonly response: VercelResponse
  readonly state: ResponseState
} {
  const state: ResponseState = {
    ended: false,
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
    end() {
      state.ended = true
      return responseMethods
    },
  }

  return {
    response: responseMethods as unknown as VercelResponse,
    state,
  }
}

function createHarness(options: HandlerHarnessOptions = {}) {
  const config = options.config ?? createConfig()
  const responseFactory =
    options.responseFactory ??
    (() =>
      new Response(null, {
        status: 200,
        headers: { Location: SESSION_URL },
      }))
  const fetchMock = vi.fn(
    async (
      _input: RequestInfo | URL,
      _init?: RequestInit,
    ): Promise<Response> => responseFactory(),
  )
  const getAccessToken = vi.fn(async () => ACCESS_TOKEN)
  const logDiagnostic = vi.fn<(message: string) => void>()
  const handler = createUploadStartHandler({
    loadConfig: options.loadConfig ?? (() => config),
    getAccessToken,
    fetch: fetchMock as typeof globalThis.fetch,
    rateLimiter:
      options.rateLimiter ?? createInMemoryRateLimiter(),
    getClientKey: options.getClientKey ?? (() => 'test-client-key'),
    now: () => new Date('2026-07-15T12:34:56.000Z'),
    randomUUID: () => FIXED_UUID,
    logDiagnostic,
  })

  return {
    config,
    fetchMock,
    getAccessToken,
    handler,
    logDiagnostic,
  }
}

describe('POST /api/upload/start', () => {
  it('creates a resumable session and returns only its URL and safe name', async () => {
    const harness = createHarness()
    const { response, state } = createResponse()

    await harness.handler(createRequest(), response)

    expect(state.statusCode).toBe(200)
    expect(state.body).toEqual({
      uploadUrl: SESSION_URL,
      fileName:
        '20260715-123456_' + FIXED_UUID + '_IMG_1234.HEIC',
    })
    expect(state.headers.get('cache-control')).toBe('no-store')
    expect(state.headers.get('vary')).toBe('Origin')
    expect(state.headers.get('access-control-allow-origin')).toBe(
      ALLOWED_ORIGIN,
    )
    expect(harness.getAccessToken).toHaveBeenCalledOnce()
    expect(harness.fetchMock).toHaveBeenCalledOnce()
  })

  it('sanitizes client paths, control characters, dots, and whitespace', async () => {
    const harness = createHarness()
    const { response, state } = createResponse()
    const request = createRequest({
      body: validBody({
        filename: '../../..\\  IMG\u0000   1234..name.HEIC',
      }),
    })

    await harness.handler(request, response)

    const expectedName =
      '20260715-123456_' + FIXED_UUID + '_IMG 1234.name.HEIC'
    expect(state.body).toEqual({
      uploadUrl: SESSION_URL,
      fileName: expectedName,
    })

    const [, init] = harness.fetchMock.mock.calls[0] ?? []
    expect(JSON.parse(String(init?.body))).toEqual({
      name: expectedName,
      parents: [FOLDER_ID],
      appProperties: { originalFilename: 'IMG 1234.name.HEIC' },
    })
  })

  it('uses a conservative extension fallback for an empty iPhone MIME type', async () => {
    const harness = createHarness()
    const { response, state } = createResponse()

    await harness.handler(
      createRequest({
        body: validBody({ filename: 'clip.MOV', mimeType: '' }),
      }),
      response,
    )

    expect(state.statusCode).toBe(200)
    const [, init] = harness.fetchMock.mock.calls[0] ?? []
    expect(init?.headers).toMatchObject({
      'X-Upload-Content-Type': 'video/quicktime',
    })
  })

  it('maps a missing Google Location header to a generic error', async () => {
    const harness = createHarness({
      responseFactory: () => new Response(null, { status: 200 }),
    })
    const { response, state } = createResponse()

    await harness.handler(createRequest(), response)

    expect(state.statusCode).toBe(502)
    expect(state.body).toEqual({ error: 'GOOGLE_SESSION_ERROR' })
    expect(harness.logDiagnostic).toHaveBeenCalledWith(
      'Google Drive upload session creation failed.',
    )
  })

  it('maps a non-2xx Google response to a generic error', async () => {
    const harness = createHarness({
      responseFactory: () =>
        new Response('raw-google-error-test-secret', { status: 403 }),
    })
    const { response, state } = createResponse()

    await harness.handler(createRequest(), response)

    expect(state.statusCode).toBe(502)
    expect(state.body).toEqual({ error: 'GOOGLE_SESSION_ERROR' })
  })

  it('rejects requests while uploads are disabled before OAuth', async () => {
    const harness = createHarness({
      config: createConfig({ uploadsEnabled: false }),
    })
    const { response, state } = createResponse()

    await harness.handler(createRequest(), response)

    expect(state.statusCode).toBe(503)
    expect(state.body).toEqual({ error: 'UPLOADS_DISABLED' })
    expect(harness.getAccessToken).not.toHaveBeenCalled()
    expect(harness.fetchMock).not.toHaveBeenCalled()
  })

  it('rejects an invalid event token before OAuth', async () => {
    const harness = createHarness()
    const { response, state } = createResponse()

    await harness.handler(
      createRequest({
        body: validBody({ eventToken: 'wrong-event-token' }),
      }),
      response,
    )

    expect(state.statusCode).toBe(403)
    expect(state.body).toEqual({ error: 'INVALID_EVENT' })
    expect(harness.getAccessToken).not.toHaveBeenCalled()
  })

  it('does not let an invalid event token exhaust the session quota', async () => {
    const harness = createHarness({
      config: createConfig({ uploadRateLimit: 1 }),
      rateLimiter: createInMemoryRateLimiter({ now: () => 1_000 }),
    })
    const invalidResponse = createResponse()
    const validResponse = createResponse()

    await harness.handler(
      createRequest({
        body: validBody({ eventToken: 'wrong-event-token' }),
      }),
      invalidResponse.response,
    )
    await harness.handler(createRequest(), validResponse.response)

    expect(invalidResponse.state.statusCode).toBe(403)
    expect(validResponse.state.statusCode).toBe(200)
    expect(harness.fetchMock).toHaveBeenCalledOnce()
  })

  it('rejects unsupported methods without loading configuration', async () => {
    const loadConfig = vi.fn(() => createConfig())
    const harness = createHarness({ loadConfig })
    const { response, state } = createResponse()

    await harness.handler(
      createRequest({ method: 'GET', headers: {} }),
      response,
    )

    expect(state.statusCode).toBe(405)
    expect(state.body).toEqual({ error: 'METHOD_NOT_ALLOWED' })
    expect(state.headers.get('allow')).toBe('POST, OPTIONS')
    expect(state.headers.get('cache-control')).toBe('no-store')
    expect(state.headers.get('vary')).toBe('Origin')
    expect(loadConfig).not.toHaveBeenCalled()
  })

  it.each([
    { label: 'zero', value: 0 },
    { label: 'negative', value: -1 },
    { label: 'fractional', value: 1.5 },
    { label: 'unsafe', value: Number.MAX_SAFE_INTEGER + 1 },
  ])('rejects a $label file size', async ({ value }) => {
    const harness = createHarness()
    const { response, state } = createResponse()

    await harness.handler(
      createRequest({ body: validBody({ size: value }) }),
      response,
    )

    expect(state.statusCode).toBe(400)
    expect(state.body).toEqual({ error: 'INVALID_REQUEST' })
    expect(harness.fetchMock).not.toHaveBeenCalled()
  })

  it('fails closed when an unexpected parsed body throws during access', async () => {
    const body = {
      mimeType: 'image/heic',
      size: 100,
      eventToken: EVENT_TOKEN,
    }
    Object.defineProperty(body, 'filename', {
      enumerable: true,
      get() {
        throw new Error('throwing-body-test-secret')
      },
    })
    const harness = createHarness()
    const { response, state } = createResponse()

    await harness.handler(createRequest({ body }), response)

    expect(state.statusCode).toBe(400)
    expect(state.body).toEqual({ error: 'INVALID_REQUEST' })
    expect(harness.fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a file larger than the configured maximum', async () => {
    const harness = createHarness({
      config: createConfig({ maxFileSizeBytes: 100 }),
    })
    const { response, state } = createResponse()

    await harness.handler(
      createRequest({ body: validBody({ size: 101 }) }),
      response,
    )

    expect(state.statusCode).toBe(413)
    expect(state.body).toEqual({ error: 'FILE_TOO_LARGE' })
    expect(harness.fetchMock).not.toHaveBeenCalled()
  })

  it('rejects an unsupported extension', async () => {
    const harness = createHarness()
    const { response, state } = createResponse()

    await harness.handler(
      createRequest({
        body: validBody({
          filename: 'document.pdf',
          mimeType: 'application/octet-stream',
        }),
      }),
      response,
    )

    expect(state.statusCode).toBe(415)
    expect(state.body).toEqual({ error: 'UNSUPPORTED_FILE' })
    expect(harness.fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a MIME type and extension mismatch', async () => {
    const harness = createHarness()
    const { response, state } = createResponse()

    await harness.handler(
      createRequest({
        body: validBody({
          filename: 'photo.png',
          mimeType: 'image/jpeg',
        }),
      }),
      response,
    )

    expect(state.statusCode).toBe(415)
    expect(state.body).toEqual({ error: 'UNSUPPORTED_FILE' })
  })

  it.each([
    ['malformed JSON', '{'],
    [
      'an unknown field',
      { ...validBody(), unexpectedField: 'not-allowed' },
    ],
    ['an incorrectly typed field', { ...validBody(), size: '123' }],
  ])('rejects %s in the request body', async (_label, body) => {
    const harness = createHarness()
    const { response, state } = createResponse()

    await harness.handler(createRequest({ body }), response)

    expect(state.statusCode).toBe(400)
    expect(state.body).toEqual({ error: 'INVALID_REQUEST' })
    expect(harness.fetchMock).not.toHaveBeenCalled()
  })

  it('returns a sanitized configuration error for missing environment values', async () => {
    const harness = createHarness({
      loadConfig: () => parseServerConfig({}),
    })
    const { response, state } = createResponse()

    await harness.handler(createRequest(), response)

    expect(state.statusCode).toBe(500)
    expect(state.body).toEqual({ error: 'CONFIGURATION_ERROR' })
    expect(harness.logDiagnostic).toHaveBeenCalledWith(
      'Upload session configuration is invalid.',
    )
    expect(harness.fetchMock).not.toHaveBeenCalled()
  })

  it('allows exactly the configured CORS origin', async () => {
    const harness = createHarness()
    const { response, state } = createResponse()

    await harness.handler(createRequest(), response)

    expect(state.statusCode).toBe(200)
    expect(state.headers.get('access-control-allow-origin')).toBe(
      ALLOWED_ORIGIN,
    )
    expect(state.headers.get('access-control-allow-origin')).not.toBe('*')
  })

  it('rejects an unapproved CORS origin before validation or OAuth', async () => {
    const harness = createHarness()
    const { response, state } = createResponse()

    await harness.handler(
      createRequest({
        headers: { origin: 'https://attacker.invalid' },
      }),
      response,
    )

    expect(state.statusCode).toBe(403)
    expect(state.body).toEqual({ error: 'INVALID_REQUEST' })
    expect(state.headers.has('access-control-allow-origin')).toBe(false)
    expect(harness.getAccessToken).not.toHaveBeenCalled()
    expect(harness.fetchMock).not.toHaveBeenCalled()
  })

  it('requires the configured Origin for session requests', async () => {
    const harness = createHarness()
    const { response, state } = createResponse()
    const request = {
      method: 'POST',
      body: validBody(),
      headers: { 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as VercelRequest

    await harness.handler(request, response)

    expect(state.statusCode).toBe(403)
    expect(state.body).toEqual({ error: 'INVALID_REQUEST' })
    expect(harness.fetchMock).not.toHaveBeenCalled()
  })

  it('handles an approved OPTIONS preflight without OAuth or rate limiting', async () => {
    const consume = vi.fn(async () => ({
      allowed: true,
      retryAfterSeconds: 0,
    }))
    const harness = createHarness({ rateLimiter: { consume } })
    const { response, state } = createResponse()

    await harness.handler(
      createRequest({
        method: 'OPTIONS',
        body: undefined,
        headers: {
          origin: ALLOWED_ORIGIN,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'Content-Type',
        },
      }),
      response,
    )

    expect(state.statusCode).toBe(204)
    expect(state.ended).toBe(true)
    expect(state.headers.get('access-control-allow-origin')).toBe(
      ALLOWED_ORIGIN,
    )
    expect(state.headers.get('access-control-allow-methods')).toBe(
      'POST',
    )
    expect(state.headers.get('access-control-allow-headers')).toBe(
      'Content-Type',
    )
    expect(consume).not.toHaveBeenCalled()
    expect(harness.getAccessToken).not.toHaveBeenCalled()
  })

  it('returns 429 and Retry-After when the client exceeds the configured limit', async () => {
    let currentTimeMs = 1_000
    const harness = createHarness({
      config: createConfig({
        uploadRateLimit: 1,
        uploadRateWindowMs: 60_000,
      }),
      rateLimiter: createInMemoryRateLimiter({
        now: () => currentTimeMs,
      }),
      getClientKey: () => 'repeat-client-key',
    })
    const firstResponse = createResponse()
    const secondResponse = createResponse()

    await harness.handler(createRequest(), firstResponse.response)
    currentTimeMs += 1_000
    await harness.handler(createRequest(), secondResponse.response)

    expect(firstResponse.state.statusCode).toBe(200)
    expect(secondResponse.state.statusCode).toBe(429)
    expect(secondResponse.state.body).toEqual({ error: 'RATE_LIMITED' })
    expect(secondResponse.state.headers.get('retry-after')).toBe('59')
    expect(
      secondResponse.state.headers.get(
        'access-control-expose-headers',
      ),
    ).toBe('Retry-After')
    expect(harness.fetchMock).toHaveBeenCalledOnce()
  })

  it('never exposes secrets or raw Google failures in responses or logs', async () => {
    const rawGoogleSecret = 'raw-google-response-test-secret'
    const harness = createHarness({
      responseFactory: () =>
        new Response(rawGoogleSecret, { status: 500 }),
    })
    const { response, state } = createResponse()

    await harness.handler(createRequest(), response)

    const visibleOutput = JSON.stringify({
      response: state.body,
      logs: harness.logDiagnostic.mock.calls,
    })
    const privateValues = [
      ACCESS_TOKEN,
      EVENT_TOKEN,
      FOLDER_ID,
      harness.config.googleClientId,
      harness.config.googleClientSecret,
      harness.config.googleRefreshToken,
      rawGoogleSecret,
    ]

    for (const privateValue of privateValues) {
      expect(visibleOutput).not.toContain(privateValue)
    }
  })
})
