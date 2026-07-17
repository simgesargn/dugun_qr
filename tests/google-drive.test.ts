import { describe, expect, it, vi } from 'vitest'
import {
  createGoogleDriveSessionCreator,
  GOOGLE_DRIVE_RESUMABLE_UPLOAD_ENDPOINT,
  GOOGLE_DRIVE_REQUEST_TIMEOUT_MS,
  GoogleDriveSessionError,
} from '../server/google-drive'

const ACCESS_TOKEN = 'google-access-token-test-secret'

function createRequest() {
  return {
    fileName:
      '20260715-123456_123e4567-e89b-12d3-a456-426614174000_IMG_1234.HEIC',
    originalFilename: 'IMG_1234.HEIC',
    mimeType: 'image/heic',
    size: 12_345_678,
    folderId: 'private-drive-folder-test-secret',
  }
}

function createFetchMock(response: Response) {
  return vi.fn(
    async (
      _input: RequestInfo | URL,
      _init?: RequestInit,
    ): Promise<Response> => response,
  )
}

describe('Google Drive resumable session creation', () => {
  it('uses the Drive v3 resumable endpoint and exact upload metadata', async () => {
    const uploadUrl =
      'https://www.googleapis.com/upload/drive/v3/files?upload_id=test-session'
    const fetchMock = createFetchMock(
      new Response(null, {
        status: 200,
        headers: { Location: uploadUrl },
      }),
    )
    const getAccessToken = vi.fn(async () => ACCESS_TOKEN)
    const createSession = createGoogleDriveSessionCreator({
      getAccessToken,
      fetch: fetchMock as typeof globalThis.fetch,
    })
    const request = createRequest()

    await expect(createSession(request)).resolves.toEqual({ uploadUrl })
    expect(getAccessToken).toHaveBeenCalledOnce()
    expect(fetchMock).toHaveBeenCalledOnce()

    const [endpoint, init] = fetchMock.mock.calls[0] ?? []

    expect(endpoint).toBe(GOOGLE_DRIVE_RESUMABLE_UPLOAD_ENDPOINT)
    const endpointUrl = new URL(String(endpoint))
    expect(endpointUrl.searchParams.get('uploadType')).toBe('resumable')
    expect(endpointUrl.searchParams.get('ignoreDefaultVisibility')).toBe(
      'true',
    )
    expect(init).toMatchObject({
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + ACCESS_TOKEN,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': 'image/heic',
        'X-Upload-Content-Length': '12345678',
      },
    })
    expect(typeof init?.body).toBe('string')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(GOOGLE_DRIVE_REQUEST_TIMEOUT_MS).toBe(15_000)
    expect(JSON.parse(String(init?.body))).toEqual({
      name: request.fileName,
      parents: [request.folderId],
      appProperties: {
        originalFilename: request.originalFilename,
      },
    })
  })

  it('rejects a successful Google response without Location', async () => {
    const createSession = createGoogleDriveSessionCreator({
      getAccessToken: async () => ACCESS_TOKEN,
      fetch: createFetchMock(
        new Response(null, { status: 200 }),
      ) as typeof globalThis.fetch,
    })

    await expect(createSession(createRequest())).rejects.toBeInstanceOf(
      GoogleDriveSessionError,
    )
  })

  it('rejects non-2xx Google responses without reading their body', async () => {
    const rawGoogleSecret = 'raw-google-error-test-secret'
    const response = new Response(rawGoogleSecret, { status: 403 })
    const textSpy = vi.spyOn(response, 'text')
    const createSession = createGoogleDriveSessionCreator({
      getAccessToken: async () => ACCESS_TOKEN,
      fetch: createFetchMock(response) as typeof globalThis.fetch,
    })

    const rejection = createSession(createRequest())

    await expect(rejection).rejects.toBeInstanceOf(
      GoogleDriveSessionError,
    )
    await expect(rejection).rejects.not.toThrow(rawGoogleSecret)
    expect(textSpy).not.toHaveBeenCalled()
  })

  it('returns only a sanitized error when OAuth or fetch fails', async () => {
    const oauthSecret = 'oauth-failure-test-secret'
    const createSession = createGoogleDriveSessionCreator({
      getAccessToken: async () => {
        throw new Error(oauthSecret)
      },
      fetch: createFetchMock(
        new Response(null, { status: 200 }),
      ) as typeof globalThis.fetch,
    })

    let caughtError: unknown

    try {
      await createSession(createRequest())
    } catch (error: unknown) {
      caughtError = error
    }

    expect(caughtError).toBeInstanceOf(GoogleDriveSessionError)
    expect(String(caughtError)).not.toContain(oauthSecret)
    expect(String(caughtError)).not.toContain(ACCESS_TOKEN)
  })

  it('rejects an untrusted Location URL', async () => {
    const createSession = createGoogleDriveSessionCreator({
      getAccessToken: async () => ACCESS_TOKEN,
      fetch: createFetchMock(
        new Response(null, {
          status: 200,
          headers: {
            Location: 'https://attacker.invalid/capture-session',
          },
        }),
      ) as typeof globalThis.fetch,
    })

    await expect(createSession(createRequest())).rejects.toBeInstanceOf(
      GoogleDriveSessionError,
    )
  })
})
