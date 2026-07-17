import { getGoogleAccessToken } from './google-oauth'

export const GOOGLE_DRIVE_RESUMABLE_UPLOAD_ENDPOINT =
  'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&ignoreDefaultVisibility=true&fields=id,name,size,mimeType'

export const GOOGLE_DRIVE_REQUEST_TIMEOUT_MS = 15_000

export interface GoogleDriveSessionRequest {
  readonly fileName: string
  readonly originalFilename: string
  readonly mimeType: string
  readonly size: number
  readonly folderId: string
}

export interface GoogleDriveSession {
  readonly uploadUrl: string
}

export interface GoogleDriveSessionCreatorOptions {
  readonly getAccessToken?: () => Promise<string>
  readonly fetch?: typeof globalThis.fetch
}

export class GoogleDriveSessionError extends Error {
  constructor() {
    super('Google Drive resumable session creation failed.')
    this.name = 'GoogleDriveSessionError'
  }
}

function isValidGoogleSessionUrl(value: string): boolean {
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

export function createGoogleDriveSessionCreator(
  options: GoogleDriveSessionCreatorOptions = {},
): (
  request: GoogleDriveSessionRequest,
) => Promise<GoogleDriveSession> {
  const loadAccessToken =
    options.getAccessToken ?? getGoogleAccessToken
  const sendRequest = options.fetch ?? globalThis.fetch

  return async function createGoogleDriveSession(
    request: GoogleDriveSessionRequest,
  ): Promise<GoogleDriveSession> {
    let accessToken: string

    try {
      accessToken = await loadAccessToken()
    } catch {
      throw new GoogleDriveSessionError()
    }

    const metadata = {
      name: request.fileName,
      parents: [request.folderId],
      appProperties: {
        originalFilename: request.originalFilename,
      },
    }

    let response: Response

    try {
      response = await sendRequest(
        GOOGLE_DRIVE_RESUMABLE_UPLOAD_ENDPOINT,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + accessToken,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': request.mimeType,
            'X-Upload-Content-Length': String(request.size),
          },
          body: JSON.stringify(metadata),
          signal: AbortSignal.timeout(
            GOOGLE_DRIVE_REQUEST_TIMEOUT_MS,
          ),
        },
      )
    } catch {
      throw new GoogleDriveSessionError()
    }

    if (!response.ok) {
      throw new GoogleDriveSessionError()
    }

    const uploadUrl = response.headers.get('Location')?.trim()

    if (
      uploadUrl === undefined ||
      uploadUrl === '' ||
      !isValidGoogleSessionUrl(uploadUrl)
    ) {
      throw new GoogleDriveSessionError()
    }

    return { uploadUrl }
  }
}
