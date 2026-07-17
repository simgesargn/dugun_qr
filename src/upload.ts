const UPLOAD_SESSION_ENDPOINT = '/api/upload/start'

export const GOOGLE_UPLOAD_CHUNK_GRANULARITY_BYTES = 256 * 1024
export const GOOGLE_UPLOAD_CHUNK_SIZE_BYTES =
  32 * GOOGLE_UPLOAD_CHUNK_GRANULARITY_BYTES

const MAX_RESUMABLE_RETRIES = 5
const INITIAL_RETRY_DELAY_MS = 1_000
const MAX_RETRY_DELAY_MS = 32_000
const RETRY_JITTER_MS = 1_000
const UPLOAD_REQUEST_TIMEOUT_MS = 120_000

const PROTOTYPE_MIME_TYPES = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  heic: 'image/heic',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
} as const

const GENERIC_MIME_TYPES = new Set([
  '',
  'application/octet-stream',
])

type PrototypeExtension = keyof typeof PROTOTYPE_MIME_TYPES

export type UploadErrorCode =
  | 'MISSING_EVENT_TOKEN'
  | 'INVALID_FILE'
  | 'UNSUPPORTED_FILE'
  | 'SESSION_REQUEST_FAILED'
  | 'DIRECT_UPLOAD_HTTP_FAILED'
  | 'DIRECT_UPLOAD_NETWORK_OR_CORS_FAILED'
  | 'DIRECT_UPLOAD_ABORTED'

export type UploadDiagnosticCode =
  | 'SESSION_NETWORK_FAILURE'
  | 'DIRECT_UPLOAD_NETWORK_OR_CORS_FAILURE'

export interface UploadProgress {
  readonly loadedBytes: number
  readonly totalBytes: number
  readonly percentage: number
}

export interface UploadResult {
  readonly fileName: string
}

export interface UploadDiagnostic {
  readonly code: UploadDiagnosticCode
  readonly message: string
}

export interface UploadOptions {
  readonly fetch?: typeof globalThis.fetch
  readonly createXhr?: () => XMLHttpRequest
  readonly sleep?: (delayMs: number) => Promise<void>
  readonly random?: () => number
  readonly onProgress?: (progress: UploadProgress) => void
  readonly onDiagnostic?: (diagnostic: UploadDiagnostic) => void
}

interface PreparedFile {
  readonly uploadMimeType: string
}

interface UploadSession {
  readonly uploadUrl: string
  readonly fileName: string
}

interface GoogleHttpResponse {
  readonly kind: 'response'
  readonly status: number
  readonly rangeHeader: string | null
}

interface GoogleNetworkFailure {
  readonly kind: 'network-failure'
}

interface GoogleAbort {
  readonly kind: 'abort'
}

type GoogleRequestResult =
  | GoogleHttpResponse
  | GoogleNetworkFailure
  | GoogleAbort

interface GoogleRequestOptions {
  readonly body: Blob | null
  readonly contentRange: string
  readonly contentType?: string
  readonly onProgress?: (loadedBytes: number) => void
}

interface RecoveryResult {
  readonly completed: boolean
  readonly confirmedOffset: number
  readonly retryAttempt: number
}

type RetryFailureKind = 'network' | 'http'

export class UploadError extends Error {
  readonly code: UploadErrorCode

  constructor(code: UploadErrorCode, publicMessage: string) {
    super(publicMessage)
    this.name = 'UploadError'
    this.code = code
  }
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  )
}

function isTrustedGoogleUploadUrl(value: string): boolean {
  try {
    const url = new URL(value)

    return (
      url.protocol === 'https:' &&
      url.username === '' &&
      url.password === '' &&
      url.port === '' &&
      (url.hostname === 'googleapis.com' ||
        url.hostname.endsWith('.googleapis.com'))
    )
  } catch {
    return false
  }
}

function readUploadSession(value: unknown): UploadSession | undefined {
  if (!isUnknownRecord(value)) {
    return undefined
  }

  const keys = Object.keys(value)

  if (
    keys.length !== 2 ||
    !keys.includes('uploadUrl') ||
    !keys.includes('fileName') ||
    typeof value.uploadUrl !== 'string' ||
    typeof value.fileName !== 'string' ||
    value.fileName.trim() === '' ||
    !isTrustedGoogleUploadUrl(value.uploadUrl)
  ) {
    return undefined
  }

  return {
    uploadUrl: value.uploadUrl,
    fileName: value.fileName,
  }
}

function emitDiagnostic(
  diagnostic: UploadDiagnostic,
  listener: UploadOptions['onDiagnostic'],
): void {
  try {
    if (listener !== undefined) {
      listener(diagnostic)
      return
    }

    console.warn('[' + diagnostic.code + '] ' + diagnostic.message)
  } catch {
    // Diagnostics must never interrupt or replace a sanitized upload error.
  }
}

function getExtension(filename: string): string | undefined {
  const dotIndex = filename.lastIndexOf('.')

  if (dotIndex <= 0 || dotIndex === filename.length - 1) {
    return undefined
  }

  return filename.slice(dotIndex + 1).toLowerCase()
}

function prepareFile(file: File): PreparedFile {
  if (
    file.name.trim() === '' ||
    !Number.isSafeInteger(file.size) ||
    file.size <= 0
  ) {
    throw new UploadError(
      'INVALID_FILE',
      'Boş veya geçersiz bir dosya yüklenemez.',
    )
  }

  const extension = getExtension(file.name)

  if (
    extension === undefined ||
    !Object.prototype.hasOwnProperty.call(
      PROTOTYPE_MIME_TYPES,
      extension,
    )
  ) {
    throw new UploadError(
      'UNSUPPORTED_FILE',
      'Bu prototip yalnızca JPG, HEIC, MP4 ve MOV dosyalarını destekler.',
    )
  }

  const prototypeExtension = extension as PrototypeExtension
  const expectedMimeType = PROTOTYPE_MIME_TYPES[prototypeExtension]
  const declaredMimeType = file.type.trim().toLowerCase()

  if (
    !GENERIC_MIME_TYPES.has(declaredMimeType) &&
    declaredMimeType !== expectedMimeType
  ) {
    throw new UploadError(
      'UNSUPPORTED_FILE',
      'Dosya uzantısı ve dosya türü birbiriyle uyumlu değil.',
    )
  }

  return { uploadMimeType: expectedMimeType }
}

export function validateFileForUpload(file: File): void {
  prepareFile(file)
}

function createProgress(
  loadedBytes: number,
  totalBytes: number,
  completed = false,
): UploadProgress {
  const safeLoadedBytes = Math.max(
    0,
    Math.min(loadedBytes, totalBytes),
  )
  const percentage =
    completed && safeLoadedBytes >= totalBytes
      ? 100
      : Math.max(
          0,
          Math.min(
            99,
            Math.floor((safeLoadedBytes / totalBytes) * 100),
          ),
        )

  return {
    loadedBytes: safeLoadedBytes,
    totalBytes,
    percentage,
  }
}

function emitProgress(
  progress: UploadProgress,
  listener: UploadOptions['onProgress'],
): void {
  try {
    listener?.(progress)
  } catch {
    // UI callback failures must not change the upload's network result.
  }
}

export function parseGoogleUploadedRange(
  rangeHeader: string | null,
  totalBytes: number,
): number | undefined {
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
    return undefined
  }

  if (rangeHeader === null || rangeHeader.trim() === '') {
    return 0
  }

  const match = /^bytes\s*=\s*0\s*-\s*(\d+)$/i.exec(
    rangeHeader.trim(),
  )

  if (match === null) {
    return undefined
  }

  const lastReceivedByte = Number(match[1])

  if (
    !Number.isSafeInteger(lastReceivedByte) ||
    lastReceivedByte < 0 ||
    lastReceivedByte >= totalBytes
  ) {
    return undefined
  }

  return lastReceivedByte + 1
}

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, delayMs)
  })
}

function retryDelayMs(
  retryAttempt: number,
  random: () => number,
): number {
  let randomValue = 0

  try {
    const generatedValue = random()
    randomValue = Number.isFinite(generatedValue)
      ? Math.max(0, Math.min(generatedValue, 0.999_999))
      : 0
  } catch {
    randomValue = 0
  }

  const exponentialDelay = Math.min(
    INITIAL_RETRY_DELAY_MS * 2 ** retryAttempt,
    MAX_RETRY_DELAY_MS,
  )
  const jitter = Math.floor(randomValue * RETRY_JITTER_MS)

  return Math.min(exponentialDelay + jitter, MAX_RETRY_DELAY_MS)
}

function isFinalGoogleResponse(status: number): boolean {
  return status >= 200 && status < 300
}

function isRetryableGoogleResponse(status: number): boolean {
  return (
    status === 408 ||
    status === 429 ||
    (status >= 500 && status < 600)
  )
}

function readResponseHeader(
  request: XMLHttpRequest,
  name: string,
): string | null {
  try {
    return request.getResponseHeader(name)
  } catch {
    return null
  }
}

function sendGoogleRequest(
  uploadUrl: string,
  requestOptions: GoogleRequestOptions,
  options: UploadOptions,
): Promise<GoogleRequestResult> {
  return new Promise((resolve) => {
    let request: XMLHttpRequest

    try {
      request =
        options.createXhr?.() ?? new globalThis.XMLHttpRequest()
    } catch {
      resolve({ kind: 'network-failure' })
      return
    }

    let settled = false

    const finish = (result: GoogleRequestResult): void => {
      if (settled) {
        return
      }

      settled = true
      resolve(result)
    }

    request.upload.addEventListener('progress', (event) => {
      if (!settled) {
        requestOptions.onProgress?.(event.loaded)
      }
    })
    request.addEventListener('load', () => {
      if (request.status === 0) {
        finish({ kind: 'network-failure' })
        return
      }

      finish({
        kind: 'response',
        status: request.status,
        rangeHeader: readResponseHeader(request, 'Range'),
      })
    })
    request.addEventListener('error', () => {
      finish({ kind: 'network-failure' })
    })
    request.addEventListener('timeout', () => {
      finish({ kind: 'network-failure' })
    })
    request.addEventListener('abort', () => {
      finish({ kind: 'abort' })
    })

    try {
      request.open('PUT', uploadUrl, true)
      request.timeout = UPLOAD_REQUEST_TIMEOUT_MS
      request.setRequestHeader(
        'Content-Range',
        requestOptions.contentRange,
      )

      if (requestOptions.contentType !== undefined) {
        request.setRequestHeader(
          'Content-Type',
          requestOptions.contentType,
        )
      }

      request.send(requestOptions.body)
    } catch {
      finish({ kind: 'network-failure' })
    }
  })
}

function httpUploadFailure(): UploadError {
  return new UploadError(
    'DIRECT_UPLOAD_HTTP_FAILED',
    'Google Drive yüklemeyi tamamlamadı. Lütfen tekrar deneyin.',
  )
}

function abortedUploadFailure(): UploadError {
  return new UploadError(
    'DIRECT_UPLOAD_ABORTED',
    'Yükleme iptal edildi.',
  )
}

function networkUploadFailure(options: UploadOptions): UploadError {
  emitDiagnostic(
    {
      code: 'DIRECT_UPLOAD_NETWORK_OR_CORS_FAILURE',
      message:
        'The direct Google upload returned no readable HTTP response after bounded retries and resumable status checks (XHR status 0). In DevTools Network, inspect the Google OPTIONS and PUT requests. A failed preflight or missing Access-Control-Allow-Origin indicates CORS; no response indicates a network failure.',
    },
    options.onDiagnostic,
  )

  return new UploadError(
    'DIRECT_UPLOAD_NETWORK_OR_CORS_FAILED',
    "Dosya Google Drive'a gönderilemedi. Ağ veya CORS engelini kontrol edin.",
  )
}

async function recoverUploadPosition(
  uploadUrl: string,
  fileSize: number,
  confirmedOffset: number,
  maximumRecoverableOffset: number,
  retryAttempt: number,
  initialFailureKind: RetryFailureKind,
  options: UploadOptions,
): Promise<RecoveryResult> {
  const sleep = options.sleep ?? defaultSleep
  const random = options.random ?? Math.random
  let lastFailureKind = initialFailureKind

  while (retryAttempt < MAX_RESUMABLE_RETRIES) {
    const delayMs = retryDelayMs(retryAttempt, random)
    retryAttempt += 1

    try {
      await sleep(delayMs)
    } catch {
      throw networkUploadFailure(options)
    }

    const result = await sendGoogleRequest(
      uploadUrl,
      {
        body: null,
        contentRange: 'bytes */' + fileSize.toString(),
      },
      options,
    )

    if (result.kind === 'abort') {
      throw abortedUploadFailure()
    }

    if (result.kind === 'network-failure') {
      lastFailureKind = 'network'
      continue
    }

    if (isFinalGoogleResponse(result.status)) {
      emitProgress(
        createProgress(fileSize, fileSize, true),
        options.onProgress,
      )
      return {
        completed: true,
        confirmedOffset: fileSize,
        retryAttempt: 0,
      }
    }

    if (result.status === 308) {
      const nextOffset = parseGoogleUploadedRange(
        result.rangeHeader,
        fileSize,
      )

      if (
        nextOffset === undefined ||
        nextOffset < confirmedOffset ||
        nextOffset > maximumRecoverableOffset
      ) {
        throw httpUploadFailure()
      }

      emitProgress(
        createProgress(nextOffset, fileSize),
        options.onProgress,
      )

      if (nextOffset === fileSize) {
        lastFailureKind = 'http'
        continue
      }

      return {
        completed: false,
        confirmedOffset: nextOffset,
        retryAttempt:
          nextOffset > confirmedOffset ? 0 : retryAttempt,
      }
    }

    if (isRetryableGoogleResponse(result.status)) {
      lastFailureKind = 'http'
      continue
    }

    throw httpUploadFailure()
  }

  throw lastFailureKind === 'network'
    ? networkUploadFailure(options)
    : httpUploadFailure()
}

async function uploadDirectlyToGoogle(
  file: File,
  session: UploadSession,
  uploadMimeType: string,
  options: UploadOptions,
): Promise<void> {
  let confirmedOffset = 0
  let retryAttempt = 0

  emitProgress(createProgress(0, file.size), options.onProgress)

  while (confirmedOffset < file.size) {
    const chunkStart = confirmedOffset
    const chunkEndExclusive = Math.min(
      chunkStart + GOOGLE_UPLOAD_CHUNK_SIZE_BYTES,
      file.size,
    )
    const chunk = file.slice(chunkStart, chunkEndExclusive)
    const result = await sendGoogleRequest(
      session.uploadUrl,
      {
        body: chunk,
        contentRange:
          'bytes ' +
          chunkStart.toString() +
          '-' +
          (chunkEndExclusive - 1).toString() +
          '/' +
          file.size.toString(),
        contentType: uploadMimeType,
        onProgress: (chunkLoadedBytes) => {
          const safeChunkLoadedBytes = Math.max(
            0,
            Math.min(chunkLoadedBytes, chunk.size),
          )
          emitProgress(
            createProgress(
              chunkStart + safeChunkLoadedBytes,
              file.size,
            ),
            options.onProgress,
          )
        },
      },
      options,
    )

    if (result.kind === 'abort') {
      throw abortedUploadFailure()
    }

    if (result.kind === 'network-failure') {
      emitProgress(
        createProgress(confirmedOffset, file.size),
        options.onProgress,
      )
      const recovery = await recoverUploadPosition(
        session.uploadUrl,
        file.size,
        confirmedOffset,
        chunkEndExclusive,
        retryAttempt,
        'network',
        options,
      )

      if (recovery.completed) {
        return
      }

      confirmedOffset = recovery.confirmedOffset
      retryAttempt = recovery.retryAttempt
      continue
    }

    if (isFinalGoogleResponse(result.status)) {
      emitProgress(
        createProgress(file.size, file.size, true),
        options.onProgress,
      )
      return
    }

    if (result.status === 308) {
      const nextOffset = parseGoogleUploadedRange(
        result.rangeHeader,
        file.size,
      )

      if (
        nextOffset === undefined ||
        nextOffset < confirmedOffset ||
        nextOffset > chunkEndExclusive
      ) {
        throw httpUploadFailure()
      }

      emitProgress(
        createProgress(nextOffset, file.size),
        options.onProgress,
      )

      if (nextOffset > confirmedOffset && nextOffset < file.size) {
        confirmedOffset = nextOffset
        retryAttempt = 0
        continue
      }

      confirmedOffset = nextOffset
      const recovery = await recoverUploadPosition(
        session.uploadUrl,
        file.size,
        confirmedOffset,
        chunkEndExclusive,
        retryAttempt,
        'http',
        options,
      )

      if (recovery.completed) {
        return
      }

      confirmedOffset = recovery.confirmedOffset
      retryAttempt = recovery.retryAttempt
      continue
    }

    if (isRetryableGoogleResponse(result.status)) {
      emitProgress(
        createProgress(confirmedOffset, file.size),
        options.onProgress,
      )
      const recovery = await recoverUploadPosition(
        session.uploadUrl,
        file.size,
        confirmedOffset,
        chunkEndExclusive,
        retryAttempt,
        'http',
        options,
      )

      if (recovery.completed) {
        return
      }

      confirmedOffset = recovery.confirmedOffset
      retryAttempt = recovery.retryAttempt
      continue
    }

    throw httpUploadFailure()
  }

  const recovery = await recoverUploadPosition(
    session.uploadUrl,
    file.size,
    confirmedOffset,
    file.size,
    retryAttempt,
    'http',
    options,
  )

  if (!recovery.completed) {
    throw httpUploadFailure()
  }
}

async function requestUploadSession(
  file: File,
  eventToken: string,
  options: UploadOptions,
): Promise<UploadSession> {
  const sendRequest = options.fetch ?? globalThis.fetch
  let response: Response

  try {
    response = await sendRequest(UPLOAD_SESSION_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: file.name,
        mimeType: file.type,
        size: file.size,
        eventToken,
      }),
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
  } catch {
    emitDiagnostic(
      {
        code: 'SESSION_NETWORK_FAILURE',
        message:
          'The browser could not reach /api/upload/start. Inspect that request in DevTools Network.',
      },
      options.onDiagnostic,
    )
    throw new UploadError(
      'SESSION_REQUEST_FAILED',
      'Yükleme oturumu başlatılamadı. Lütfen tekrar deneyin.',
    )
  }

  if (!response.ok) {
    throw new UploadError(
      'SESSION_REQUEST_FAILED',
      'Yükleme oturumu başlatılamadı. Lütfen tekrar deneyin.',
    )
  }

  let responseBody: unknown

  try {
    responseBody = await response.json() as unknown
  } catch {
    throw new UploadError(
      'SESSION_REQUEST_FAILED',
      'Yükleme oturumu başlatılamadı. Lütfen tekrar deneyin.',
    )
  }

  const session = readUploadSession(responseBody)

  if (session === undefined) {
    throw new UploadError(
      'SESSION_REQUEST_FAILED',
      'Yükleme oturumu başlatılamadı. Lütfen tekrar deneyin.',
    )
  }

  return session
}

export function readEventTokenFromUrl(
  urlValue: string,
): string | undefined {
  let url: URL

  try {
    url = new URL(urlValue)
  } catch {
    return undefined
  }

  const hashValue = url.hash.startsWith('#')
    ? url.hash.slice(1)
    : url.hash
  const hashParameters = new URLSearchParams(
    hashValue.startsWith('?') ? hashValue.slice(1) : hashValue,
  )
  const values = hashParameters.getAll('eventToken')

  if (values.length !== 1 || values[0] === '') {
    return undefined
  }

  return values[0]
}

export async function uploadOneFile(
  file: File,
  eventToken: string,
  options: UploadOptions = {},
): Promise<UploadResult> {
  if (eventToken === '') {
    throw new UploadError(
      'MISSING_EVENT_TOKEN',
      'Etkinlik bağlantısında yükleme anahtarı bulunamadı.',
    )
  }

  const preparedFile = prepareFile(file)
  const session = await requestUploadSession(
    file,
    eventToken,
    options,
  )

  await uploadDirectlyToGoogle(
    file,
    session,
    preparedFile.uploadMimeType,
    options,
  )

  return { fileName: session.fileName }
}
