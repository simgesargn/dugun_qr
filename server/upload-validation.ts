import { Buffer } from 'node:buffer'

const MAX_ORIGINAL_FILENAME_LENGTH = 255
const MAX_ORIGINAL_FILENAME_CODE_UNITS = 1_024
const MAX_MIME_TYPE_LENGTH = 100
const MAX_EVENT_TOKEN_LENGTH = 512
const MAX_REQUEST_BODY_BYTES = 8 * 1024
const ORIGINAL_FILENAME_PROPERTY_KEY = 'originalFilename'
const MAX_APP_PROPERTY_BYTES = 124
const MAX_SAFE_ORIGINAL_FILENAME_BYTES =
  MAX_APP_PROPERTY_BYTES -
  Buffer.byteLength(ORIGINAL_FILENAME_PROPERTY_KEY, 'utf8')
const MAX_GENERATED_FILENAME_BYTES = 240

const MIME_TYPE_TO_EXTENSIONS = {
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/webp': ['webp'],
  'image/heic': ['heic'],
  'image/heif': ['heif'],
  'video/mp4': ['mp4', 'm4v'],
  'video/quicktime': ['mov'],
} as const

const GENERIC_MIME_TYPES = new Set([
  '',
  'application/octet-stream',
])

export type AllowedMimeType = keyof typeof MIME_TYPE_TO_EXTENSIONS

export type UploadValidationErrorCode =
  | 'INVALID_REQUEST'
  | 'UNSUPPORTED_FILE'
  | 'FILE_TOO_LARGE'

export interface ValidatedUploadRequest {
  readonly eventToken: string
  readonly size: number
  readonly mimeType: AllowedMimeType
  readonly extension: string
  readonly safeOriginalFilename: string
  readonly sanitizedStem: string
}

export type UploadValidationResult =
  | {
      readonly ok: true
      readonly value: ValidatedUploadRequest
    }
  | {
      readonly ok: false
      readonly code: UploadValidationErrorCode
    }

export interface DriveFilenameOptions {
  readonly now: Date
  readonly uuid: string
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  )
}

function decodeRequestBody(body: unknown): unknown {
  if (typeof body === 'string') {
    if (Buffer.byteLength(body, 'utf8') > MAX_REQUEST_BODY_BYTES) {
      throw new Error('Request body is too large.')
    }

    return JSON.parse(body) as unknown
  }

  if (Buffer.isBuffer(body)) {
    if (body.byteLength > MAX_REQUEST_BODY_BYTES) {
      throw new Error('Request body is too large.')
    }

    return JSON.parse(body.toString('utf8')) as unknown
  }

  return body
}

function truncateUtf8(value: string, maximumBytes: number): string {
  let result = ''
  let currentBytes = 0

  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8')

    if (currentBytes + characterBytes > maximumBytes) {
      break
    }

    result += character
    currentBytes += characterBytes
  }

  return result
}

function getLeafFilename(filename: string): string {
  const segments = filename.normalize('NFKC').split(/[\\/]/)
  return segments.at(-1) ?? ''
}

interface FilenameExtension {
  readonly normalized: string
  readonly original: string
}

function getExtension(
  filename: string,
): FilenameExtension | undefined {
  const dotIndex = filename.lastIndexOf('.')

  if (dotIndex <= 0 || dotIndex === filename.length - 1) {
    return undefined
  }

  const original = filename.slice(dotIndex + 1)

  return {
    normalized: original.toLowerCase(),
    original,
  }
}

function findMimeTypeForExtension(
  extension: string,
): AllowedMimeType | undefined {
  const entries = Object.entries(MIME_TYPE_TO_EXTENSIONS) as Array<
    [AllowedMimeType, readonly string[]]
  >

  for (const [mimeType, extensions] of entries) {
    if (extensions.includes(extension)) {
      return mimeType
    }
  }

  return undefined
}

function isAllowedMimeType(value: string): value is AllowedMimeType {
  return Object.prototype.hasOwnProperty.call(
    MIME_TYPE_TO_EXTENSIONS,
    value,
  )
}

function sanitizeFilenameStem(
  leafFilename: string,
  extension: string,
): string {
  const suffixLength = extension.length + 1
  const rawStem = leafFilename.slice(0, -suffixLength)

  return rawStem
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/[<>:"|?*]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.\s_-]+|[.\s_-]+$/g, '')
    .trim()
}

function buildSafeOriginalFilename(
  sanitizedStem: string,
  extension: string,
): string {
  const suffix = '.' + extension
  const maximumStemBytes =
    MAX_SAFE_ORIGINAL_FILENAME_BYTES -
    Buffer.byteLength(suffix, 'utf8')
  const truncatedStem = truncateUtf8(
    sanitizedStem,
    maximumStemBytes,
  ).trim()

  return truncatedStem + suffix
}

function validateObjectShape(
  value: Record<string, unknown>,
): boolean {
  const allowedFields = new Set([
    'filename',
    'mimeType',
    'size',
    'eventToken',
  ])
  const keys = Object.keys(value)

  return (
    keys.length === allowedFields.size &&
    keys.every((key) => allowedFields.has(key))
  )
}

function validateUploadRequestUnsafe(
  requestBody: unknown,
  maximumFileSizeBytes: number,
): UploadValidationResult {
  let decodedBody: unknown

  try {
    decodedBody = decodeRequestBody(requestBody)
  } catch {
    return { ok: false, code: 'INVALID_REQUEST' }
  }

  if (
    !isUnknownRecord(decodedBody) ||
    !validateObjectShape(decodedBody)
  ) {
    return { ok: false, code: 'INVALID_REQUEST' }
  }

  const { filename, mimeType, size, eventToken } = decodedBody

  if (
    typeof filename !== 'string' ||
    typeof mimeType !== 'string' ||
    typeof size !== 'number' ||
    typeof eventToken !== 'string' ||
    filename.length > MAX_ORIGINAL_FILENAME_CODE_UNITS ||
    mimeType.length > MAX_MIME_TYPE_LENGTH ||
    eventToken.length === 0 ||
    eventToken.length > MAX_EVENT_TOKEN_LENGTH ||
    filename.trim() === '' ||
    Array.from(filename).length > MAX_ORIGINAL_FILENAME_LENGTH ||
    !Number.isSafeInteger(size) ||
    size <= 0
  ) {
    return { ok: false, code: 'INVALID_REQUEST' }
  }

  if (size > maximumFileSizeBytes) {
    return { ok: false, code: 'FILE_TOO_LARGE' }
  }

  const leafFilename = getLeafFilename(filename.trim())
  const filenameExtension = getExtension(leafFilename)

  if (filenameExtension === undefined) {
    return { ok: false, code: 'UNSUPPORTED_FILE' }
  }

  const extensionMimeType = findMimeTypeForExtension(
    filenameExtension.normalized,
  )

  if (extensionMimeType === undefined) {
    return { ok: false, code: 'UNSUPPORTED_FILE' }
  }

  const normalizedMimeType = mimeType.trim().toLowerCase()
  let validatedMimeType: AllowedMimeType

  if (GENERIC_MIME_TYPES.has(normalizedMimeType)) {
    validatedMimeType = extensionMimeType
  } else if (!isAllowedMimeType(normalizedMimeType)) {
    return { ok: false, code: 'UNSUPPORTED_FILE' }
  } else {
    const compatibleExtensions =
      MIME_TYPE_TO_EXTENSIONS[normalizedMimeType]

    if (
      !(compatibleExtensions as readonly string[]).includes(
        filenameExtension.normalized,
      )
    ) {
      return { ok: false, code: 'UNSUPPORTED_FILE' }
    }

    validatedMimeType = normalizedMimeType
  }

  const sanitizedStem = sanitizeFilenameStem(
    leafFilename,
    filenameExtension.original,
  )

  if (sanitizedStem === '') {
    return { ok: false, code: 'INVALID_REQUEST' }
  }

  return {
    ok: true,
    value: {
      eventToken,
      size,
      mimeType: validatedMimeType,
      extension: filenameExtension.original,
      safeOriginalFilename: buildSafeOriginalFilename(
        sanitizedStem,
        filenameExtension.original,
      ),
      sanitizedStem,
    },
  }
}

export function validateUploadRequest(
  requestBody: unknown,
  maximumFileSizeBytes: number,
): UploadValidationResult {
  try {
    return validateUploadRequestUnsafe(
      requestBody,
      maximumFileSizeBytes,
    )
  } catch {
    return { ok: false, code: 'INVALID_REQUEST' }
  }
}

function formatUtcTimestamp(date: Date): string {
  const year = String(date.getUTCFullYear()).padStart(4, '0')
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  const hour = String(date.getUTCHours()).padStart(2, '0')
  const minute = String(date.getUTCMinutes()).padStart(2, '0')
  const second = String(date.getUTCSeconds()).padStart(2, '0')

  return (
    year +
    month +
    day +
    '-' +
    hour +
    minute +
    second
  )
}

export function createDriveFilename(
  validatedRequest: ValidatedUploadRequest,
  options: DriveFilenameOptions,
): string {
  const prefix =
    formatUtcTimestamp(options.now) + '_' + options.uuid + '_'
  const suffix = '.' + validatedRequest.extension
  const maximumStemBytes =
    MAX_GENERATED_FILENAME_BYTES -
    Buffer.byteLength(prefix + suffix, 'utf8')
  const truncatedStem = truncateUtf8(
    validatedRequest.sanitizedStem,
    maximumStemBytes,
  ).trim()

  return prefix + truncatedStem + suffix
}
