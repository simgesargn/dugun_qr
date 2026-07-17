import { describe, expect, it, vi } from 'vitest'
import {
  createGoogleAccessTokenProvider,
  GOOGLE_OAUTH_REQUEST_TIMEOUT_MS,
  GOOGLE_OAUTH_TOKEN_ENDPOINT,
  GoogleOAuthError,
} from '../server/google-oauth'
import type { GoogleOAuthConfig } from '../server/config'

const TEST_CONFIG: GoogleOAuthConfig = {
  googleClientId: 'test-client-id',
  googleClientSecret: 'test-client-secret',
  googleRefreshToken: 'test-refresh-token',
}

function createJsonResponse(
  body: unknown,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
    },
  })
}

function createFetchMock(responseFactory: () => Response) {
  return vi.fn<typeof globalThis.fetch>(
    async () => responseFactory(),
  )
}

async function captureGoogleOAuthError(
  promise: Promise<string>,
): Promise<GoogleOAuthError> {
  try {
    await promise
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(GoogleOAuthError)
    return error as GoogleOAuthError
  }

  throw new Error('Expected Google OAuth token refresh to fail.')
}

describe('Google OAuth access-token provider', () => {
  it('refreshes an access token using the official token endpoint', async () => {
    const fetchMock = createFetchMock(() =>
      createJsonResponse({
        access_token: 'short-lived-access-token',
        expires_in: 3600,
        token_type: 'Bearer',
      }),
    )
    const getAccessToken = createGoogleAccessTokenProvider({
      loadConfig: () => TEST_CONFIG,
      fetch: fetchMock,
    })

    await expect(getAccessToken()).resolves.toBe(
      'short-lived-access-token',
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const [requestUrl, requestInit] = fetchMock.mock.calls[0]
    expect(requestUrl).toBe(GOOGLE_OAUTH_TOKEN_ENDPOINT)
    expect(requestInit?.method).toBe('POST')
    expect(requestInit?.signal).toBeInstanceOf(AbortSignal)
    expect(GOOGLE_OAUTH_REQUEST_TIMEOUT_MS).toBe(15_000)

    const requestBody = requestInit?.body
    expect(requestBody).toBeInstanceOf(URLSearchParams)

    if (!(requestBody instanceof URLSearchParams)) {
      throw new Error('Expected a URL-encoded OAuth request body.')
    }

    expect(requestBody.get('client_id')).toBe(
      TEST_CONFIG.googleClientId,
    )
    expect(requestBody.get('client_secret')).toBe(
      TEST_CONFIG.googleClientSecret,
    )
    expect(requestBody.get('refresh_token')).toBe(
      TEST_CONFIG.googleRefreshToken,
    )
    expect(requestBody.get('grant_type')).toBe('refresh_token')
  })

  it('rejects malformed JSON token responses', async () => {
    const fetchMock = createFetchMock(
      () =>
        new Response('{invalid-json', {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
          },
        }),
    )
    const getAccessToken = createGoogleAccessTokenProvider({
      loadConfig: () => TEST_CONFIG,
      fetch: fetchMock,
    })

    const error = await captureGoogleOAuthError(getAccessToken())

    expect(error.message).toBe(
      'Google OAuth returned an invalid token response.',
    )
  })

  it('rejects a token response with no access token', async () => {
    const fetchMock = createFetchMock(() =>
      createJsonResponse({ expires_in: 3600 }),
    )
    const getAccessToken = createGoogleAccessTokenProvider({
      loadConfig: () => TEST_CONFIG,
      fetch: fetchMock,
    })

    const error = await captureGoogleOAuthError(getAccessToken())

    expect(error.message).toBe(
      'Google OAuth did not return a valid access token.',
    )
  })

  it('rejects token responses with an invalid expiry', async () => {
    const fetchMock = createFetchMock(() =>
      createJsonResponse({
        access_token: 'short-lived-access-token',
        expires_in: '3600',
      }),
    )
    const getAccessToken = createGoogleAccessTokenProvider({
      loadConfig: () => TEST_CONFIG,
      fetch: fetchMock,
    })

    const error = await captureGoogleOAuthError(getAccessToken())

    expect(error.message).toBe(
      'Google OAuth returned an invalid token expiry.',
    )
  })

  it('rejects non-2xx Google responses without exposing the body', async () => {
    const responseSecret = 'private-google-error-detail'
    const fetchMock = createFetchMock(() =>
      createJsonResponse(
        {
          error: 'invalid_grant',
          error_description: responseSecret,
        },
        400,
      ),
    )
    const getAccessToken = createGoogleAccessTokenProvider({
      loadConfig: () => TEST_CONFIG,
      fetch: fetchMock,
    })

    const error = await captureGoogleOAuthError(getAccessToken())

    expect(error.message).toBe(
      'Google OAuth rejected the token refresh request.',
    )
    expect(error.message).not.toContain(responseSecret)
  })

  it('reuses a cached token before its safety-adjusted expiry', async () => {
    let currentTimeMs = 1_000
    const fetchMock = createFetchMock(() =>
      createJsonResponse({
        access_token: 'cached-access-token',
        expires_in: 120,
      }),
    )
    const getAccessToken = createGoogleAccessTokenProvider({
      loadConfig: () => TEST_CONFIG,
      fetch: fetchMock,
      now: () => currentTimeMs,
    })

    await expect(getAccessToken()).resolves.toBe(
      'cached-access-token',
    )

    currentTimeMs += 100_000

    await expect(getAccessToken()).resolves.toBe(
      'cached-access-token',
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('refreshes at the safety-adjusted cache boundary', async () => {
    let currentTimeMs = 0
    const fetchMock = createFetchMock(() =>
      createJsonResponse({
        access_token:
          fetchMock.mock.calls.length === 1
            ? 'first-access-token'
            : 'second-access-token',
        expires_in: 120,
      }),
    )
    const getAccessToken = createGoogleAccessTokenProvider({
      loadConfig: () => TEST_CONFIG,
      fetch: fetchMock,
      now: () => currentTimeMs,
    })

    await expect(getAccessToken()).resolves.toBe(
      'first-access-token',
    )

    currentTimeMs = 108_000

    await expect(getAccessToken()).resolves.toBe(
      'second-access-token',
    )
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('shares one in-flight refresh across concurrent callers', async () => {
    let resolveResponse:
      | ((response: Response) => void)
      | undefined
    const pendingResponse = new Promise<Response>((resolve) => {
      resolveResponse = resolve
    })
    const fetchMock = vi.fn<typeof globalThis.fetch>(
      async () => pendingResponse,
    )
    const getAccessToken = createGoogleAccessTokenProvider({
      loadConfig: () => TEST_CONFIG,
      fetch: fetchMock,
    })

    const firstRequest = getAccessToken()
    const secondRequest = getAccessToken()

    expect(firstRequest).toBe(secondRequest)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    if (resolveResponse === undefined) {
      throw new Error('Expected the token request to be pending.')
    }

    resolveResponse(
      createJsonResponse({
        access_token: 'shared-access-token',
        expires_in: 3600,
      }),
    )

    await expect(
      Promise.all([firstRequest, secondRequest]),
    ).resolves.toEqual([
      'shared-access-token',
      'shared-access-token',
    ])
  })

  it('removes secret values from network errors', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async () => {
      throw new Error(
        TEST_CONFIG.googleClientSecret +
          TEST_CONFIG.googleRefreshToken,
      )
    })
    const getAccessToken = createGoogleAccessTokenProvider({
      loadConfig: () => TEST_CONFIG,
      fetch: fetchMock,
    })

    const error = await captureGoogleOAuthError(getAccessToken())

    expect(error.message).toBe(
      'Google OAuth token service is unavailable.',
    )
    expect(error.message).not.toContain(
      TEST_CONFIG.googleClientSecret,
    )
    expect(error.message).not.toContain(
      TEST_CONFIG.googleRefreshToken,
    )
  })

  it('removes secret values from configuration errors', async () => {
    const secretMarker =
      TEST_CONFIG.googleClientSecret +
      TEST_CONFIG.googleRefreshToken
    const fetchMock = createFetchMock(() =>
      createJsonResponse({
        access_token: 'unused-access-token',
        expires_in: 3600,
      }),
    )
    const getAccessToken = createGoogleAccessTokenProvider({
      loadConfig: () => {
        throw new Error(secretMarker)
      },
      fetch: fetchMock,
    })

    const error = await captureGoogleOAuthError(getAccessToken())

    expect(error.message).toBe(
      'Google OAuth server configuration is invalid.',
    )
    expect(error.message).not.toContain(secretMarker)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
