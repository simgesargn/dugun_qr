import { env as processEnvironment } from 'node:process'

export const DEFAULT_MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024 * 1024
export const DEFAULT_UPLOAD_RATE_LIMIT = 10
export const DEFAULT_UPLOAD_RATE_WINDOW_MS = 60_000
export const MINIMUM_EVENT_TOKEN_LENGTH = 32

export interface GoogleOAuthConfig {
  readonly googleClientId: string
  readonly googleClientSecret: string
  readonly googleRefreshToken: string
}

export interface ServerConfig extends GoogleOAuthConfig {
  readonly googleDriveFolderId: string
  readonly eventToken: string
  readonly uploadsEnabled: boolean
  readonly maxFileSizeBytes: number
  readonly allowedOrigin: string
  readonly uploadRateLimit: number
  readonly uploadRateWindowMs: number
}

export type ServerEnvironment = Readonly<
  Record<string, string | undefined>
>

export class ServerConfigurationError extends Error {
  readonly issues: readonly string[]

  constructor(issues: readonly string[]) {
    super('Server configuration is invalid: ' + issues.join(' '))
    this.name = 'ServerConfigurationError'
    this.issues = Object.freeze([...issues])
  }
}

function readRequiredValue(
  environment: ServerEnvironment,
  variableName: string,
  issues: string[],
): string {
  const value = environment[variableName]

  if (value === undefined || value.trim() === '') {
    issues.push(variableName + ' is required.')
    return ''
  }

  return value
}

function readGoogleOAuthConfig(
  environment: ServerEnvironment,
  issues: string[],
): GoogleOAuthConfig {
  return {
    googleClientId: readRequiredValue(
      environment,
      'GOOGLE_CLIENT_ID',
      issues,
    ),
    googleClientSecret: readRequiredValue(
      environment,
      'GOOGLE_CLIENT_SECRET',
      issues,
    ),
    googleRefreshToken: readRequiredValue(
      environment,
      'GOOGLE_REFRESH_TOKEN',
      issues,
    ),
  }
}

export function parseGoogleOAuthConfig(
  environment: ServerEnvironment,
): GoogleOAuthConfig {
  const issues: string[] = []
  const config = readGoogleOAuthConfig(environment, issues)

  if (issues.length > 0) {
    throw new ServerConfigurationError(issues)
  }

  return Object.freeze(config)
}

export function loadGoogleOAuthConfig(): GoogleOAuthConfig {
  return parseGoogleOAuthConfig(processEnvironment)
}

export function isGoogleOAuthConfigured(
  config: Partial<GoogleOAuthConfig>,
): boolean {
  const values: readonly unknown[] = [
    config.googleClientId,
    config.googleClientSecret,
    config.googleRefreshToken,
  ]

  return values.every(
    (value) => typeof value === 'string' && value.trim() !== '',
  )
}

function parseUploadsEnabled(
  environment: ServerEnvironment,
  issues: string[],
): boolean {
  const value = environment.UPLOADS_ENABLED

  if (value === undefined || value === '') {
    issues.push('UPLOADS_ENABLED is required.')
    return false
  }

  if (value === 'true') {
    return true
  }

  if (value === 'false') {
    return false
  }

  issues.push('UPLOADS_ENABLED must be either "true" or "false".')
  return false
}

function parseMaximumFileSize(
  environment: ServerEnvironment,
  issues: string[],
): number {
  const value = environment.MAX_FILE_SIZE_BYTES

  if (value === undefined) {
    return DEFAULT_MAX_FILE_SIZE_BYTES
  }

  if (!/^[1-9]\d*$/.test(value)) {
    issues.push('MAX_FILE_SIZE_BYTES must be a positive safe integer.')
    return DEFAULT_MAX_FILE_SIZE_BYTES
  }

  const parsedValue = Number(value)

  if (!Number.isSafeInteger(parsedValue)) {
    issues.push('MAX_FILE_SIZE_BYTES must be a positive safe integer.')
    return DEFAULT_MAX_FILE_SIZE_BYTES
  }

  return parsedValue
}

function parseOptionalPositiveSafeInteger(
  environment: ServerEnvironment,
  variableName: string,
  defaultValue: number,
  issues: string[],
): number {
  const value = environment[variableName]

  if (value === undefined) {
    return defaultValue
  }

  if (!/^[1-9]\d*$/.test(value)) {
    issues.push(variableName + ' must be a positive safe integer.')
    return defaultValue
  }

  const parsedValue = Number(value)

  if (!Number.isSafeInteger(parsedValue)) {
    issues.push(variableName + ' must be a positive safe integer.')
    return defaultValue
  }

  return parsedValue
}

function parseAllowedOrigin(
  environment: ServerEnvironment,
  issues: string[],
): string {
  const value = readRequiredValue(
    environment,
    'ALLOWED_ORIGIN',
    issues,
  )

  if (value === '') {
    return value
  }

  try {
    const url = new URL(value)

    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.origin !== value ||
      url.username !== '' ||
      url.password !== ''
    ) {
      throw new Error('Invalid origin.')
    }
  } catch {
    issues.push(
      'ALLOWED_ORIGIN must be an exact HTTP(S) origin.',
    )
    return ''
  }

  return value
}

function parseEventToken(
  environment: ServerEnvironment,
  issues: string[],
): string {
  const value = readRequiredValue(environment, 'EVENT_TOKEN', issues)

  if (value !== '' && value.length < MINIMUM_EVENT_TOKEN_LENGTH) {
    issues.push(
      'EVENT_TOKEN must be at least ' +
        MINIMUM_EVENT_TOKEN_LENGTH.toString() +
        ' characters.',
    )
  }

  return value
}

export function parseServerConfig(
  environment: ServerEnvironment,
): ServerConfig {
  const issues: string[] = []

  const googleOAuthConfig = readGoogleOAuthConfig(environment, issues)
  const googleDriveFolderId = readRequiredValue(
    environment,
    'GOOGLE_DRIVE_FOLDER_ID',
    issues,
  )
  const eventToken = parseEventToken(environment, issues)
  const uploadsEnabled = parseUploadsEnabled(environment, issues)
  const maxFileSizeBytes = parseMaximumFileSize(environment, issues)
  const uploadRateLimit = parseOptionalPositiveSafeInteger(
    environment,
    'UPLOAD_RATE_LIMIT',
    DEFAULT_UPLOAD_RATE_LIMIT,
    issues,
  )
  const uploadRateWindowMs = parseOptionalPositiveSafeInteger(
    environment,
    'UPLOAD_RATE_WINDOW_MS',
    DEFAULT_UPLOAD_RATE_WINDOW_MS,
    issues,
  )
  const allowedOrigin = parseAllowedOrigin(environment, issues)

  if (issues.length > 0) {
    throw new ServerConfigurationError(issues)
  }

  return Object.freeze({
    ...googleOAuthConfig,
    googleDriveFolderId,
    eventToken,
    uploadsEnabled,
    maxFileSizeBytes,
    allowedOrigin,
    uploadRateLimit,
    uploadRateWindowMs,
  })
}

export function loadServerConfig(): ServerConfig {
  return parseServerConfig(processEnvironment)
}
