import type { VercelRequest, VercelResponse } from '@vercel/node'
import {
  createHash,
  randomUUID as createRandomUuid,
  timingSafeEqual,
} from 'node:crypto'
import { isIP } from 'node:net'
import { env as processEnvironment } from 'node:process'
import {
  loadServerConfig,
  type ServerConfig,
} from '../../server/config'
import {
  createGoogleDriveSessionCreator,
  type GoogleDriveSession,
  type GoogleDriveSessionRequest,
} from '../../server/google-drive'
import { getGoogleAccessToken } from '../../server/google-oauth'
import {
  createInMemoryRateLimiter,
  createPrivacyPreservingClientKey,
  type RateLimitDecision,
  type RateLimiter,
} from '../../server/rate-limit'
import {
  createDriveFilename,
  validateUploadRequest,
  type UploadValidationErrorCode,
} from '../../server/upload-validation'

type UploadErrorCode =
  | UploadValidationErrorCode
  | 'METHOD_NOT_ALLOWED'
  | 'UPLOADS_DISABLED'
  | 'INVALID_EVENT'
  | 'CONFIGURATION_ERROR'
  | 'GOOGLE_SESSION_ERROR'
  | 'RATE_LIMITED'

type GoogleDriveSessionCreator = (
  request: GoogleDriveSessionRequest,
) => Promise<GoogleDriveSession>

export interface UploadStartHandlerOptions {
  readonly loadConfig?: () => ServerConfig
  readonly getAccessToken?: () => Promise<string>
  readonly fetch?: typeof globalThis.fetch
  readonly createDriveSession?: GoogleDriveSessionCreator
  readonly rateLimiter?: RateLimiter
  readonly getClientKey?: (request: VercelRequest) => string
  readonly now?: () => Date
  readonly randomUUID?: () => string
  readonly logDiagnostic?: (message: string) => void
}

const defaultRateLimiter = createInMemoryRateLimiter()

function readSingleHeader(
  request: VercelRequest,
  name: string,
): string | undefined {
  const value = request.headers[name]

  return typeof value === 'string' ? value : undefined
}

function readFirstForwardedIp(value: string | undefined): string | undefined {
  const candidate = value?.split(',', 1)[0]?.trim()

  return candidate !== undefined && isIP(candidate) !== 0
    ? candidate
    : undefined
}

function getDefaultClientKey(request: VercelRequest): string {
  let clientIdentifier: string | undefined

  if (processEnvironment.VERCEL === '1') {
    clientIdentifier =
      readFirstForwardedIp(
        readSingleHeader(request, 'x-vercel-forwarded-for'),
      ) ??
      readFirstForwardedIp(
        readSingleHeader(request, 'x-forwarded-for'),
      )
  }

  const socketAddress = request.socket?.remoteAddress

  if (
    clientIdentifier === undefined &&
    socketAddress !== undefined &&
    isIP(socketAddress) !== 0
  ) {
    clientIdentifier = socketAddress
  }

  return createPrivacyPreservingClientKey(
    clientIdentifier ?? 'unknown-client',
  )
}

function tokensMatch(actual: string, expected: string): boolean {
  const actualDigest = createHash('sha256').update(actual).digest()
  const expectedDigest = createHash('sha256').update(expected).digest()

  return timingSafeEqual(actualDigest, expectedDigest)
}

function hasJsonContentType(request: VercelRequest): boolean {
  const rawContentType = request.headers['content-type']

  if (Array.isArray(rawContentType)) {
    return false
  }

  const contentType = rawContentType

  if (contentType === undefined) {
    return true
  }

  return /^application\/json(?:\s*;\s*charset=(?:utf-8|"utf-8"))?\s*$/i.test(
    contentType,
  )
}

function isApprovedPreflight(request: VercelRequest): boolean {
  const requestedMethod = readSingleHeader(
    request,
    'access-control-request-method',
  )

  if (
    requestedMethod === undefined ||
    requestedMethod.toUpperCase() !== 'POST'
  ) {
    return false
  }

  const requestedHeaders =
    request.headers['access-control-request-headers']

  if (Array.isArray(requestedHeaders)) {
    return false
  }

  if (requestedHeaders === undefined || requestedHeaders.trim() === '') {
    return true
  }

  return requestedHeaders
    .split(',')
    .map((header) => header.trim().toLowerCase())
    .every((header) => header === 'content-type')
}

function sendError(
  response: VercelResponse,
  statusCode: number,
  error: UploadErrorCode,
): void {
  response.status(statusCode).json({ error })
}

export function createUploadStartHandler(
  options: UploadStartHandlerOptions = {},
) {
  const loadConfig = options.loadConfig ?? loadServerConfig
  const rateLimiter = options.rateLimiter ?? defaultRateLimiter
  const getClientKey = options.getClientKey ?? getDefaultClientKey
  const now = options.now ?? (() => new Date())
  const randomUUID = options.randomUUID ?? createRandomUuid
  const logDiagnostic =
    options.logDiagnostic ?? ((message: string) => console.error(message))
  const createDriveSession =
    options.createDriveSession ??
    createGoogleDriveSessionCreator({
      getAccessToken: options.getAccessToken ?? getGoogleAccessToken,
      fetch: options.fetch,
    })

  return async function uploadStartHandler(
    request: VercelRequest,
    response: VercelResponse,
  ): Promise<void> {
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Vary', 'Origin')

    if (request.method !== 'POST' && request.method !== 'OPTIONS') {
      response.setHeader('Allow', 'POST, OPTIONS')
      sendError(response, 405, 'METHOD_NOT_ALLOWED')
      return
    }

    let config: ServerConfig

    try {
      config = loadConfig()
    } catch {
      logDiagnostic('Upload session configuration is invalid.')
      sendError(response, 500, 'CONFIGURATION_ERROR')
      return
    }

    const origin = readSingleHeader(request, 'origin')

    if (origin !== config.allowedOrigin) {
      sendError(response, 403, 'INVALID_REQUEST')
      return
    }

    response.setHeader('Access-Control-Allow-Origin', config.allowedOrigin)

    if (request.method === 'OPTIONS') {
      if (!isApprovedPreflight(request)) {
        sendError(response, 403, 'INVALID_REQUEST')
        return
      }

      response.setHeader('Access-Control-Allow-Methods', 'POST')
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type')
      response.status(204).end()
      return
    }

    if (!hasJsonContentType(request)) {
      sendError(response, 400, 'INVALID_REQUEST')
      return
    }

    if (!config.uploadsEnabled) {
      sendError(response, 503, 'UPLOADS_DISABLED')
      return
    }

    const validationResult = validateUploadRequest(
      request.body as unknown,
      config.maxFileSizeBytes,
    )

    if (!validationResult.ok) {
      const statusCode =
        validationResult.code === 'FILE_TOO_LARGE'
          ? 413
          : validationResult.code === 'UNSUPPORTED_FILE'
            ? 415
            : 400

      sendError(response, statusCode, validationResult.code)
      return
    }

    if (
      !tokensMatch(validationResult.value.eventToken, config.eventToken)
    ) {
      sendError(response, 403, 'INVALID_EVENT')
      return
    }

    let rateLimitDecision: RateLimitDecision

    try {
      rateLimitDecision = await rateLimiter.consume(
        getClientKey(request),
        {
          limit: config.uploadRateLimit,
          windowMs: config.uploadRateWindowMs,
        },
      )
    } catch {
      logDiagnostic('Upload session rate limiter failed.')
      sendError(response, 500, 'CONFIGURATION_ERROR')
      return
    }

    if (!rateLimitDecision.allowed) {
      response.setHeader(
        'Access-Control-Expose-Headers',
        'Retry-After',
      )
      response.setHeader(
        'Retry-After',
        String(rateLimitDecision.retryAfterSeconds),
      )
      sendError(response, 429, 'RATE_LIMITED')
      return
    }

    const fileName = createDriveFilename(validationResult.value, {
      now: now(),
      uuid: randomUUID(),
    })

    let session: GoogleDriveSession

    try {
      session = await createDriveSession({
        fileName,
        originalFilename:
          validationResult.value.safeOriginalFilename,
        mimeType: validationResult.value.mimeType,
        size: validationResult.value.size,
        folderId: config.googleDriveFolderId,
      })
    } catch {
      logDiagnostic('Google Drive upload session creation failed.')
      sendError(response, 502, 'GOOGLE_SESSION_ERROR')
      return
    }

    response.status(200).json({
      uploadUrl: session.uploadUrl,
      fileName,
    })
  }
}

export default createUploadStartHandler()
