import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_FILE_SIZE_BYTES,
  DEFAULT_UPLOAD_RATE_LIMIT,
  DEFAULT_UPLOAD_RATE_WINDOW_MS,
  MINIMUM_EVENT_TOKEN_LENGTH,
  parseServerConfig,
  ServerConfigurationError,
  type ServerEnvironment,
} from '../server/config'

function createValidEnvironment(): Record<string, string | undefined> {
  return {
    GOOGLE_CLIENT_ID: 'unit-test-client-id',
    GOOGLE_CLIENT_SECRET: 'unit-test-client-secret',
    GOOGLE_REFRESH_TOKEN: 'unit-test-refresh-token',
    GOOGLE_DRIVE_FOLDER_ID: 'unit-test-folder-id',
    EVENT_TOKEN: 'unit-test-event-token-at-least-32-characters',
    UPLOADS_ENABLED: 'true',
    MAX_FILE_SIZE_BYTES: '1048576',
    ALLOWED_ORIGIN: 'https://unit-test.invalid',
  }
}

function captureConfigurationError(
  environment: ServerEnvironment,
): ServerConfigurationError {
  try {
    parseServerConfig(environment)
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(ServerConfigurationError)
    return error as ServerConfigurationError
  }

  throw new Error('Expected server configuration parsing to fail.')
}

describe('parseServerConfig', () => {
  it('parses a valid server configuration into typed values', () => {
    const config = parseServerConfig(createValidEnvironment())

    expect(config).toEqual({
      googleClientId: 'unit-test-client-id',
      googleClientSecret: 'unit-test-client-secret',
      googleRefreshToken: 'unit-test-refresh-token',
      googleDriveFolderId: 'unit-test-folder-id',
      eventToken: 'unit-test-event-token-at-least-32-characters',
      uploadsEnabled: true,
      maxFileSizeBytes: 1048576,
      allowedOrigin: 'https://unit-test.invalid',
      uploadRateLimit: DEFAULT_UPLOAD_RATE_LIMIT,
      uploadRateWindowMs: DEFAULT_UPLOAD_RATE_WINDOW_MS,
    })
  })

  it('uses the 10 GiB default when MAX_FILE_SIZE_BYTES is omitted', () => {
    const environment = createValidEnvironment()
    delete environment.MAX_FILE_SIZE_BYTES

    const config = parseServerConfig(environment)

    expect(config.maxFileSizeBytes).toBe(DEFAULT_MAX_FILE_SIZE_BYTES)
  })

  it('rejects any UPLOADS_ENABLED value other than true or false', () => {
    const environment = createValidEnvironment()
    environment.UPLOADS_ENABLED = 'yes-unit-test-secret'

    const error = captureConfigurationError(environment)

    expect(error.message).toContain(
      'UPLOADS_ENABLED must be either "true" or "false".',
    )
    expect(error.message).not.toContain('yes-unit-test-secret')
  })

  it.each(['0', '-1', '1.5', 'not-a-number', '9007199254740992'])(
    'rejects invalid MAX_FILE_SIZE_BYTES value %s',
    (value) => {
      const environment = createValidEnvironment()
      environment.MAX_FILE_SIZE_BYTES = value

      const error = captureConfigurationError(environment)

      expect(error.message).toContain(
        'MAX_FILE_SIZE_BYTES must be a positive safe integer.',
      )
      expect(error.message).not.toContain(value)
    },
  )

  it('reports a missing required secret without exposing other values', () => {
    const environment = createValidEnvironment()
    delete environment.GOOGLE_CLIENT_SECRET

    const error = captureConfigurationError(environment)

    expect(error.message).toContain('GOOGLE_CLIENT_SECRET is required.')
    expect(error.message).not.toContain('unit-test-refresh-token')
    expect(error.message).not.toContain(
      'unit-test-event-token-at-least-32-characters',
    )
  })

  it('rejects a weak EVENT_TOKEN without exposing it', () => {
    const environment = createValidEnvironment()
    const weakToken = 'too-short-event-token'
    environment.EVENT_TOKEN = weakToken

    const error = captureConfigurationError(environment)

    expect(error.message).toContain(
      'EVENT_TOKEN must be at least ' +
        MINIMUM_EVENT_TOKEN_LENGTH.toString() +
        ' characters.',
    )
    expect(error.message).not.toContain(weakToken)
  })

  it('parses configurable upload-session rate limits', () => {
    const environment = createValidEnvironment()
    environment.UPLOAD_RATE_LIMIT = '25'
    environment.UPLOAD_RATE_WINDOW_MS = '120000'

    const config = parseServerConfig(environment)

    expect(config.uploadRateLimit).toBe(25)
    expect(config.uploadRateWindowMs).toBe(120000)
  })

  it.each(['UPLOAD_RATE_LIMIT', 'UPLOAD_RATE_WINDOW_MS'])(
    'rejects an invalid %s value without echoing it',
    (variableName) => {
      const environment = createValidEnvironment()
      environment[variableName] = 'invalid-rate-value'

      const error = captureConfigurationError(environment)

      expect(error.message).toContain(
        variableName + ' must be a positive safe integer.',
      )
      expect(error.message).not.toContain('invalid-rate-value')
    },
  )

  it('requires ALLOWED_ORIGIN to be one exact HTTP(S) origin', () => {
    const environment = createValidEnvironment()
    environment.ALLOWED_ORIGIN = 'https://unit-test.invalid/path'

    const error = captureConfigurationError(environment)

    expect(error.message).toContain(
      'ALLOWED_ORIGIN must be an exact HTTP(S) origin.',
    )
    expect(error.message).not.toContain('/path')
  })
})
