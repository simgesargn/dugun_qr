import { Buffer } from 'node:buffer'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type ServerResponse } from 'node:http'
import {
  env as processEnvironment,
  stderr,
  stdout,
} from 'node:process'

const GOOGLE_AUTHORIZATION_ENDPOINT =
  'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const GOOGLE_DRIVE_FILE_SCOPE =
  'https://www.googleapis.com/auth/drive.file'

const CALLBACK_HOST = '127.0.0.1'
const CALLBACK_PORT = 53_682
const CALLBACK_PATH = '/oauth2/callback'
const CALLBACK_ORIGIN =
  'http://' + CALLBACK_HOST + ':' + String(CALLBACK_PORT)
const REDIRECT_URI = CALLBACK_ORIGIN + CALLBACK_PATH
const CALLBACK_TIMEOUT_MS = 10 * 60 * 1_000

class LocalOAuthSetupError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LocalOAuthSetupError'
  }
}

function readRequiredEnvironmentValue(variableName: string): string {
  const value = processEnvironment[variableName]

  if (value === undefined || value.trim() === '') {
    throw new LocalOAuthSetupError(
      variableName + ' must be set in .env.local.',
    )
  }

  return value
}

function createAuthorizationUrl(
  clientId: string,
  state: string,
): string {
  const authorizationUrl = new URL(GOOGLE_AUTHORIZATION_ENDPOINT)

  authorizationUrl.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: GOOGLE_DRIVE_FILE_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state,
  }).toString()

  return authorizationUrl.toString()
}

function stateMatches(
  expectedState: string,
  receivedState: string | null,
): boolean {
  if (receivedState === null) {
    return false
  }

  const expectedBytes = Buffer.from(expectedState)
  const receivedBytes = Buffer.from(receivedState)

  return (
    expectedBytes.length === receivedBytes.length &&
    timingSafeEqual(expectedBytes, receivedBytes)
  )
}

function sendBrowserResponse(
  response: ServerResponse,
  statusCode: number,
  message: string,
): void {
  response.writeHead(statusCode, {
    'Cache-Control': 'no-store',
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Security-Policy':
      "default-src 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  })
  response.end(message)
}

type AuthorizationResult =
  | {
      readonly ok: true
      readonly code: string
    }
  | {
      readonly ok: false
      readonly error: LocalOAuthSetupError
    }

function waitForAuthorizationCode(
  expectedState: string,
  authorizationUrl: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false
    let timeout: ReturnType<typeof setTimeout> | undefined

    const server = createServer((request, response) => {
      if (request.method !== 'GET') {
        sendBrowserResponse(response, 405, 'Method not allowed.')
        return
      }

      const requestUrl = new URL(
        request.url ?? '/',
        CALLBACK_ORIGIN,
      )

      if (requestUrl.pathname !== CALLBACK_PATH) {
        sendBrowserResponse(response, 404, 'Not found.')
        return
      }

      const receivedStates = requestUrl.searchParams.getAll('state')

      if (
        receivedStates.length !== 1 ||
        !stateMatches(expectedState, receivedStates[0] ?? null)
      ) {
        sendBrowserResponse(
          response,
          400,
          'Authorization state validation failed. Return to the terminal.',
        )
        finish({
          ok: false,
          error: new LocalOAuthSetupError(
            'OAuth state validation failed.',
          ),
        })
        return
      }

      if (requestUrl.searchParams.has('error')) {
        sendBrowserResponse(
          response,
          400,
          'Google authorization was not completed. Return to the terminal.',
        )
        finish({
          ok: false,
          error: new LocalOAuthSetupError(
            'Google authorization was denied or failed.',
          ),
        })
        return
      }

      const authorizationCodes = requestUrl.searchParams.getAll('code')
      const authorizationCode = authorizationCodes[0]

      if (
        authorizationCodes.length !== 1 ||
        authorizationCode === undefined ||
        authorizationCode.trim() === ''
      ) {
        sendBrowserResponse(
          response,
          400,
          'No authorization code was received. Return to the terminal.',
        )
        finish({
          ok: false,
          error: new LocalOAuthSetupError(
            'Google did not return an authorization code.',
          ),
        })
        return
      }

      sendBrowserResponse(
        response,
        200,
        'Authorization received. You can close this tab and return to the terminal.',
      )
      finish({ ok: true, code: authorizationCode })
    })

    function finish(result: AuthorizationResult): void {
      if (settled) {
        return
      }

      settled = true

      if (timeout !== undefined) {
        clearTimeout(timeout)
      }

      if (server.listening) {
        server.close()
      }

      if (result.ok) {
        resolve(result.code)
      } else {
        reject(result.error)
      }
    }

    server.once('error', () => {
      finish({
        ok: false,
        error: new LocalOAuthSetupError(
          'The localhost OAuth callback could not start. Ensure port 53682 is available.',
        ),
      })
    })

    server.listen(CALLBACK_PORT, CALLBACK_HOST, () => {
      stdout.write(
        'Open this URL in your browser and authorize the application:\n\n' +
          authorizationUrl +
          '\n\nWaiting for the localhost callback...\n',
      )
    })

    timeout = setTimeout(() => {
      finish({
        ok: false,
        error: new LocalOAuthSetupError(
          'OAuth setup timed out before authorization completed.',
        ),
      })
    }, CALLBACK_TIMEOUT_MS)
  })
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  )
}

async function exchangeAuthorizationCode(
  authorizationCode: string,
  clientId: string,
  clientSecret: string,
): Promise<string> {
  const requestBody = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code: authorizationCode,
    redirect_uri: REDIRECT_URI,
    grant_type: 'authorization_code',
  })

  let response: Response

  try {
    response = await fetch(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: requestBody,
    })
  } catch {
    throw new LocalOAuthSetupError(
      'The Google OAuth token service could not be reached.',
    )
  }

  if (!response.ok) {
    throw new LocalOAuthSetupError(
      'Google rejected the authorization code exchange. Check the OAuth client and redirect URI configuration.',
    )
  }

  let payload: unknown

  try {
    payload = await response.json()
  } catch {
    throw new LocalOAuthSetupError(
      'Google returned an invalid token response.',
    )
  }

  if (!isUnknownRecord(payload)) {
    throw new LocalOAuthSetupError(
      'Google returned an invalid token response.',
    )
  }

  const refreshToken = payload.refresh_token

  if (
    typeof refreshToken !== 'string' ||
    refreshToken.trim() === ''
  ) {
    throw new LocalOAuthSetupError(
      'Google did not return a refresh token. Confirm that offline access and consent are enabled, then try again.',
    )
  }

  return refreshToken
}

function getSanitizedDiagnostic(error: unknown): string {
  if (error instanceof LocalOAuthSetupError) {
    return error.message
  }

  return 'OAuth setup failed unexpectedly.'
}

async function main(): Promise<void> {
  const clientId = readRequiredEnvironmentValue('GOOGLE_CLIENT_ID')
  const clientSecret = readRequiredEnvironmentValue(
    'GOOGLE_CLIENT_SECRET',
  )
  const state = randomBytes(32).toString('base64url')
  const authorizationUrl = createAuthorizationUrl(clientId, state)
  const authorizationCode = await waitForAuthorizationCode(
    state,
    authorizationUrl,
  )
  const refreshToken = await exchangeAuthorizationCode(
    authorizationCode,
    clientId,
    clientSecret,
  )

  stdout.write(
    '\nRefresh token:\n' +
      refreshToken +
      '\n\nStore this exact value as GOOGLE_REFRESH_TOKEN in .env.local.\n' +
      'Do not commit .env.local or share the token.\n',
  )
}

void main().catch((error: unknown) => {
  stderr.write(
    'OAuth setup failed: ' + getSanitizedDiagnostic(error) + '\n',
  )
  process.exitCode = 1
})
