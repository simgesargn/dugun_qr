import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import {
  createDriveFilename,
  validateUploadRequest,
} from '../server/upload-validation'

const EVENT_TOKEN = 'validation-event-token'
const MAXIMUM_SIZE = 10_000

function createBody(filename: string, mimeType: string) {
  return {
    filename,
    mimeType,
    size: 1_000,
    eventToken: EVENT_TOKEN,
  }
}

describe('upload request validation', () => {
  it.each([
    ['photo.JPG', 'image/jpeg'],
    ['photo.jpeg', 'image/jpeg'],
    ['photo.png', 'image/png'],
    ['photo.webp', 'image/webp'],
    ['photo.heic', 'image/heic'],
    ['photo.heif', 'image/heif'],
    ['video.mp4', 'video/mp4'],
    ['video.m4v', 'video/mp4'],
    ['video.mov', 'video/quicktime'],
  ])('accepts the listed %s / %s pairing', (filename, mimeType) => {
    const result = validateUploadRequest(
      createBody(filename, mimeType),
      MAXIMUM_SIZE,
    )

    expect(result.ok).toBe(true)

    if (result.ok) {
      expect(result.value.mimeType).toBe(mimeType)
    }
  })

  it.each(['', 'application/octet-stream'])(
    'uses the allowed extension for the generic MIME type %j',
    (mimeType) => {
      const result = validateUploadRequest(
        createBody('iphone-photo.HEIF', mimeType),
        MAXIMUM_SIZE,
      )

      expect(result.ok).toBe(true)

      if (result.ok) {
        expect(result.value.mimeType).toBe('image/heif')
      }
    },
  )

  it('never lets the generic MIME fallback admit an unlisted extension', () => {
    expect(
      validateUploadRequest(
        createBody('payload.exe', 'application/octet-stream'),
        MAXIMUM_SIZE,
      ),
    ).toEqual({ ok: false, code: 'UNSUPPORTED_FILE' })
  })

  it('bounds generated names and Drive app property metadata by UTF-8 bytes', () => {
    const originalName = 'düğün 📷 '.repeat(25) + '.jpeg'
    const result = validateUploadRequest(
      createBody(originalName, 'image/jpeg'),
      MAXIMUM_SIZE,
    )

    expect(result.ok).toBe(true)

    if (result.ok) {
      const generatedName = createDriveFilename(result.value, {
        now: new Date('2026-07-15T12:34:56.000Z'),
        uuid: '123e4567-e89b-12d3-a456-426614174000',
      })

      expect(Buffer.byteLength(generatedName, 'utf8')).toBeLessThanOrEqual(
        240,
      )
      expect(
        Buffer.byteLength(
          'originalFilename' + result.value.safeOriginalFilename,
          'utf8',
        ),
      ).toBeLessThanOrEqual(124)
      expect(generatedName.endsWith('.jpeg')).toBe(true)
    }
  })

  it('rejects dot-path filenames', () => {
    expect(
      validateUploadRequest(
        createBody('../.jpeg', 'image/jpeg'),
        MAXIMUM_SIZE,
      ),
    ).toEqual({ ok: false, code: 'UNSUPPORTED_FILE' })
  })

  it('converts throwing object access into INVALID_REQUEST', () => {
    const body = {
      mimeType: 'image/jpeg',
      size: 100,
      eventToken: EVENT_TOKEN,
    }
    Object.defineProperty(body, 'filename', {
      enumerable: true,
      get() {
        throw new Error('must-not-escape')
      },
    })

    expect(validateUploadRequest(body, MAXIMUM_SIZE)).toEqual({
      ok: false,
      code: 'INVALID_REQUEST',
    })
  })

  it.each([
    { eventToken: 'x'.repeat(513) },
    { mimeType: 'x'.repeat(101) },
    { filename: 'x'.repeat(1_025) + '.jpg' },
  ])('bounds fields in an already-parsed request body', (override) => {
    expect(
      validateUploadRequest(
        {
          ...createBody('photo.jpg', 'image/jpeg'),
          ...override,
        },
        MAXIMUM_SIZE,
      ),
    ).toEqual({ ok: false, code: 'INVALID_REQUEST' })
  })
})
