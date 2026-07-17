import {
  isGoogleOAuthConfigured,
  loadGoogleOAuthConfig,
  type GoogleOAuthConfig,
} from './config'

export const GOOGLE_OAUTH_TOKEN_ENDPOINT =
  'https://oauth2.googleapis.com/token'
export const GOOGLE_OAUTH_REQUEST_TIMEOUT_MS = 15_000

const MAX_CACHE_SAFETY_MARGIN_MS = 60_000
const CACHE_SAFETY_MARGIN_RATIO = 0.1

interface ParsedTokenResponse {
  readonly accessToken: string
  readonly expiresInSeconds: number
}

interface CachedAccessToken {
  readonly accessToken: string
  readonly usableUntilMs: number
}

export interface GoogleAccessTokenProviderOptions {
  readonly loadConfig?: () => GoogleOAuthConfig
  readonly fetch?: typeof globalThis.fetch
  readonly now?: () => number
}

export class GoogleOAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GoogleOAuthError'
  }
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  )
}

function parseTokenResponse(payload: unknown): ParsedTokenResponse {
  if (!isUnknownRecord(payload)) {
    throw new GoogleOAuthError(
      'Google OAuth returned an invalid token response.',
    )
  }

  const accessToken = payload.access_token

  if (typeof accessToken !== 'string' || accessToken.trim() === '') {
    throw new GoogleOAuthError(
      'Google OAuth did not return a valid access token.',
    )
  }

  const expiresInSeconds = payload.expires_in
  const maximumSafeSeconds = Math.floor(
    Number.MAX_SAFE_INTEGER / 1_000,
  )

  if (
    typeof expiresInSeconds !== 'number' ||
    !Number.isSafeInteger(expiresInSeconds) ||
    expiresInSeconds <= 0 ||
    expiresInSeconds > maximumSafeSeconds
  ) {
    throw new GoogleOAuthError(
      'Google OAuth returned an invalid token expiry.',
    )
  }

  return {
    accessToken,
    expiresInSeconds,
  }
}

export function createGoogleAccessTokenProvider(
  options: GoogleAccessTokenProviderOptions = {},
): () => Promise<string> {
  const loadConfig = options.loadConfig ?? loadGoogleOAuthConfig
  const fetchToken = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now

  let cachedAccessToken: CachedAccessToken | undefined
  let inFlightRequest: Promise<string> | undefined

  async function refreshAccessToken(): Promise<string> {
    let config: GoogleOAuthConfig

    try {
      config = loadConfig()
    } catch {
      throw new GoogleOAuthError(
        'Google OAuth server configuration is invalid.',
      )
    }

    if (!isGoogleOAuthConfigured(config)) {
      throw new GoogleOAuthError(
        'Google OAuth server configuration is invalid.',
      )
    }

    const requestBody = new URLSearchParams({
      client_id: config.googleClientId,
      client_secret: config.googleClientSecret,
      refresh_token: config.googleRefreshToken,
      grant_type: 'refresh_token',
    })

    let response: Response

    try {
      response = await fetchToken(GOOGLE_OAUTH_TOKEN_ENDPOINT, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: requestBody,
        signal: AbortSignal.timeout(GOOGLE_OAUTH_REQUEST_TIMEOUT_MS),
      })
    } catch {
      throw new GoogleOAuthError(
        'Google OAuth token service is unavailable.',
      )
    }

    if (!response.ok) {
      throw new GoogleOAuthError(
        'Google OAuth rejected the token refresh request.',
      )
    }

    let payload: unknown

    try {
      payload = await response.json()
    } catch {
      throw new GoogleOAuthError(
        'Google OAuth returned an invalid token response.',
      )
    }

    const tokenResponse = parseTokenResponse(payload)
    const lifetimeMs = tokenResponse.expiresInSeconds * 1_000
    const safetyMarginMs = Math.min(
      MAX_CACHE_SAFETY_MARGIN_MS,
      Math.floor(lifetimeMs * CACHE_SAFETY_MARGIN_RATIO),
    )

    cachedAccessToken = {
      accessToken: tokenResponse.accessToken,
      usableUntilMs: now() + lifetimeMs - safetyMarginMs,
    }

    return tokenResponse.accessToken
  }

  return function getAccessToken(): Promise<string> {
    const cachedToken = cachedAccessToken

    if (cachedToken !== undefined && now() < cachedToken.usableUntilMs) {
      return Promise.resolve(cachedToken.accessToken)
    }

    if (inFlightRequest !== undefined) {
      return inFlightRequest
    }

    const refreshRequest = refreshAccessToken()
    inFlightRequest = refreshRequest

    void refreshRequest.then(
      () => {
        if (inFlightRequest === refreshRequest) {
          inFlightRequest = undefined
        }
      },
      () => {
        if (inFlightRequest === refreshRequest) {
          inFlightRequest = undefined
        }
      },
    )

    return refreshRequest
  }
}

const defaultGoogleAccessTokenProvider =
  createGoogleAccessTokenProvider()

export function getGoogleAccessToken(): Promise<string> {
  return defaultGoogleAccessTokenProvider()
}
