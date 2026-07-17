import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  GOOGLE_UPLOAD_CHUNK_GRANULARITY_BYTES,
  GOOGLE_UPLOAD_CHUNK_SIZE_BYTES,
  parseGoogleUploadedRange,
  readEventTokenFromUrl,
  uploadOneFile,
  type UploadDiagnostic,
  type UploadOptions,
  type UploadProgress,
} from './upload'

const EVENT_TOKEN = 'browser-event-token-test-secret'
const UPLOAD_URL =
  'https://www.googleapis.com/upload/drive/v3/files?upload_id=browser-session-test-secret'
const SECOND_UPLOAD_URL =
  'https://www.googleapis.com/upload/drive/v3/files?upload_id=second-browser-session'
const DRIVE_FILE_NAME =
  '20260715-123456_123e4567-e89b-12d3-a456-426614174000_photo.jpg'

class FakeUploadTarget {
  private readonly progressListeners: Array<
    (event: ProgressEvent) => void
  > = []

  addEventListener(
    type: string,
    listener: (event: ProgressEvent) => void,
  ): void {
    if (type === 'progress') {
      this.progressListeners.push(listener)
    }
  }

  emitProgress(
    loaded: number,
    total: number,
    lengthComputable = true,
  ): void {
    const event = {
      lengthComputable,
      loaded,
      total,
    } as ProgressEvent

    for (const listener of this.progressListeners) {
      listener(event)
    }
  }
}

class FakeXmlHttpRequest {
  readonly upload = new FakeUploadTarget()
  readonly requestHeaders = new Map<string, string>()
  method?: string
  url?: string
  async?: boolean
  sentBody?: Document | XMLHttpRequestBodyInit | null
  sendCalled = false
  responseText = ''
  status = 0

  private readonly listeners = new Map<
    string,
    Array<() => void>
  >()
  private readonly responseHeaders = new Map<string, string>()

  addEventListener(type: string, listener: () => void): void {
    const listeners = this.listeners.get(type) ?? []
    listeners.push(listener)
    this.listeners.set(type, listeners)
  }

  open(method: string, url: string, async = true): void {
    this.method = method
    this.url = url
    this.async = async
  }

  setRequestHeader(name: string, value: string): void {
    this.requestHeaders.set(name.toLowerCase(), value)
  }

  getResponseHeader(name: string): string | null {
    return this.responseHeaders.get(name.toLowerCase()) ?? null
  }

  send(body?: Document | XMLHttpRequestBodyInit | null): void {
    this.sentBody = body
    this.sendCalled = true
  }

  respond(
    status: number,
    options: {
      readonly range?: string
      readonly responseText?: string
    } = {},
  ): void {
    this.status = status
    this.responseText = options.responseText ?? ''

    if (options.range !== undefined) {
      this.responseHeaders.set('range', options.range)
    }

    this.dispatch('load')
  }

  dispatch(type: 'load' | 'error' | 'abort' | 'timeout'): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener()
    }
  }
}

interface UploadRun {
  readonly fetchMock: ReturnType<typeof createSessionFetch>
  readonly promise: ReturnType<typeof uploadOneFile>
  readonly requests: FakeXmlHttpRequest[]
}

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolvePromise: ((value: T) => void) | undefined
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve
  })

  return {
    promise,
    resolve: (value) => resolvePromise?.(value),
  }
}

function createFile(
  name = 'photo.jpg',
  type = 'image/jpeg',
  bytes: readonly number[] = [1, 2, 3, 4],
): File {
  return new File([new Uint8Array(bytes)], name, { type })
}

function createPatternedFile(
  size: number,
  name = 'large-video.mp4',
  type = 'video/mp4',
): { readonly bytes: Uint8Array; readonly file: File } {
  const bytes = new Uint8Array(size)

  for (let index = 0; index < size; index += 4093) {
    bytes[index] = (index * 31 + 17) % 256
  }

  if (size > 0) {
    bytes[size - 1] = 255
  }

  return {
    bytes,
    file: new File([bytes], name, { type }),
  }
}

function createSessionFetch(
  responseFactory?: () => Response,
) {
  return vi.fn(
    async (
      _input: RequestInfo | URL,
      _init?: RequestInit,
    ): Promise<Response> =>
      responseFactory?.() ??
      Response.json({
        uploadUrl: UPLOAD_URL,
        fileName: DRIVE_FILE_NAME,
      }),
  )
}

type BeginUploadOverrides = Pick<
  UploadOptions,
  'onProgress' | 'onDiagnostic' | 'sleep' | 'random'
> & {
  readonly fetch?: ReturnType<typeof createSessionFetch>
}

async function beginUpload(
  file: File = createFile(),
  overrides: BeginUploadOverrides = {},
): Promise<UploadRun> {
  const requests: FakeXmlHttpRequest[] = []
  const fetchMock = overrides.fetch ?? createSessionFetch()
  const promise = uploadOneFile(file, EVENT_TOKEN, {
    fetch: fetchMock as typeof globalThis.fetch,
    createXhr: () => {
      const request = new FakeXmlHttpRequest()
      requests.push(request)
      return request as unknown as XMLHttpRequest
    },
    onProgress: overrides.onProgress,
    onDiagnostic: overrides.onDiagnostic,
    sleep: overrides.sleep,
    random: overrides.random,
  })

  await waitForRequest(requests, 0)

  return { fetchMock, promise, requests }
}

async function waitForRequest(
  requests: readonly FakeXmlHttpRequest[],
  index: number,
): Promise<FakeXmlHttpRequest> {
  await vi.waitFor(() => {
    expect(requests[index]?.sendCalled).toBe(true)
  })

  return requests[index]!
}

function expectChunkRequest(
  request: FakeXmlHttpRequest,
  contentRange: string,
  expectedSize: number,
  uploadUrl = UPLOAD_URL,
): Blob {
  expect(request.method).toBe('PUT')
  expect(request.url).toBe(uploadUrl)
  expect(request.requestHeaders.get('content-range')).toBe(contentRange)
  expect(request.sentBody).toBeInstanceOf(Blob)
  expect((request.sentBody as Blob).size).toBe(expectedSize)
  return request.sentBody as Blob
}

async function expectStatusProbe(
  request: FakeXmlHttpRequest,
  totalBytes: number,
  uploadUrl = UPLOAD_URL,
): Promise<void> {
  expect(request.method).toBe('PUT')
  expect(request.url).toBe(uploadUrl)
  expect(request.requestHeaders.get('content-range')).toBe(
    `bytes */${totalBytes.toString()}`,
  )

  if (request.sentBody instanceof Blob) {
    expect(request.sentBody.size).toBe(0)
  } else {
    expect(request.sentBody == null).toBe(true)
  }
}

async function expectBlobMatches(
  blob: Blob,
  source: Uint8Array,
  start: number,
): Promise<void> {
  const actual = new Uint8Array(await blob.arrayBuffer())
  expect(actual.byteLength).toBe(blob.size)
  expect(
    actual.every((value, index) => value === source[start + index]),
  ).toBe(true)
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Google resumable upload protocol', () => {
  it('uses Google-aligned chunks with exact Content-Range values and original bytes', async () => {
    const chunkSize = GOOGLE_UPLOAD_CHUNK_SIZE_BYTES
    const totalBytes = chunkSize * 2 + 13
    const source = createPatternedFile(totalBytes)
    const arrayBufferSpy = vi.spyOn(source.file, 'arrayBuffer')
    const run = await beginUpload(source.file)

    expect(GOOGLE_UPLOAD_CHUNK_GRANULARITY_BYTES).toBe(256 * 1024)
    expect(chunkSize).toBeGreaterThanOrEqual(
      GOOGLE_UPLOAD_CHUNK_GRANULARITY_BYTES,
    )
    expect(chunkSize % GOOGLE_UPLOAD_CHUNK_GRANULARITY_BYTES).toBe(0)

    const first = run.requests[0]!
    const firstBody = expectChunkRequest(
      first,
      `bytes 0-${(chunkSize - 1).toString()}/${totalBytes.toString()}`,
      chunkSize,
    )
    expect(first.requestHeaders.get('content-type')).toBe('video/mp4')
    first.respond(308, { range: `bytes=0-${(chunkSize - 1).toString()}` })

    const second = await waitForRequest(run.requests, 1)
    const secondBody = expectChunkRequest(
      second,
      `bytes ${chunkSize.toString()}-${(chunkSize * 2 - 1).toString()}/${totalBytes.toString()}`,
      chunkSize,
    )
    second.respond(308, {
      range: `bytes=0-${(chunkSize * 2 - 1).toString()}`,
    })

    const final = await waitForRequest(run.requests, 2)
    const finalBody = expectChunkRequest(
      final,
      `bytes ${(chunkSize * 2).toString()}-${(totalBytes - 1).toString()}/${totalBytes.toString()}`,
      13,
    )
    final.respond(201)

    await expect(run.promise).resolves.toEqual({
      fileName: DRIVE_FILE_NAME,
    })
    expect(run.requests).toHaveLength(3)
    expect(arrayBufferSpy).not.toHaveBeenCalled()
    await expectBlobMatches(firstBody, source.bytes, 0)
    await expectBlobMatches(secondBody, source.bytes, chunkSize)
    await expectBlobMatches(finalBody, source.bytes, chunkSize * 2)
  })

  it('uploads a small file as one final chunk', async () => {
    const file = createFile('small.jpg', 'image/jpeg', [9, 8, 7])
    const run = await beginUpload(file)
    const request = run.requests[0]!

    expectChunkRequest(request, 'bytes 0-2/3', 3)
    request.respond(200)

    await expect(run.promise).resolves.toEqual({
      fileName: DRIVE_FILE_NAME,
    })
    expect(run.requests).toHaveLength(1)
  })

  it('does not create an empty trailing request for an exact chunk multiple', async () => {
    const chunkSize = GOOGLE_UPLOAD_CHUNK_SIZE_BYTES
    const source = createPatternedFile(chunkSize * 2)
    const run = await beginUpload(source.file)

    const first = run.requests[0]!
    expectChunkRequest(
      first,
      `bytes 0-${(chunkSize - 1).toString()}/${(chunkSize * 2).toString()}`,
      chunkSize,
    )
    first.respond(308, { range: `bytes=0-${(chunkSize - 1).toString()}` })

    const final = await waitForRequest(run.requests, 1)
    expectChunkRequest(
      final,
      `bytes ${chunkSize.toString()}-${(chunkSize * 2 - 1).toString()}/${(chunkSize * 2).toString()}`,
      chunkSize,
    )
    final.respond(200)

    await run.promise
    expect(run.requests).toHaveLength(2)
  })

  it('continues from the inclusive Range end returned by a 308 response', async () => {
    const chunkSize = GOOGLE_UPLOAD_CHUNK_SIZE_BYTES
    const acknowledgedBytes = chunkSize / 2
    const totalBytes = chunkSize + 13
    const source = createPatternedFile(totalBytes)
    const run = await beginUpload(source.file)

    run.requests[0]!.respond(308, {
      range: `bytes=0-${(acknowledgedBytes - 1).toString()}`,
    })

    const resumed = await waitForRequest(run.requests, 1)
    const resumedBody = expectChunkRequest(
      resumed,
      `bytes ${acknowledgedBytes.toString()}-${(totalBytes - 1).toString()}/${totalBytes.toString()}`,
      totalBytes - acknowledgedBytes,
    )
    await expectBlobMatches(resumedBody, source.bytes, acknowledgedBytes)
    resumed.respond(200)

    await run.promise
  })

  it('retries from byte zero when a 308 response has no Range header', async () => {
    const file = createFile('no-range.jpg')
    const run = await beginUpload(file, {
      sleep: async () => {},
      random: () => 0,
    })

    expectChunkRequest(run.requests[0]!, 'bytes 0-3/4', 4)
    run.requests[0]!.respond(308)

    const probe = await waitForRequest(run.requests, 1)
    await expectStatusProbe(probe, 4)
    probe.respond(308)

    const repeated = await waitForRequest(run.requests, 2)
    expectChunkRequest(repeated, 'bytes 0-3/4', 4)
    repeated.respond(200)

    await run.promise
  })

  it('does not treat a full-range 308 response as final success', async () => {
    const file = createFile('needs-probe.jpg')
    const run = await beginUpload(file, {
      sleep: async () => {},
      random: () => 0,
    })
    let resolved = false
    void run.promise.then(() => {
      resolved = true
    })

    run.requests[0]!.respond(308, { range: 'bytes=0-3' })
    await Promise.resolve()
    expect(resolved).toBe(false)

    const probe = await waitForRequest(run.requests, 1)
    await expectStatusProbe(probe, file.size)
    probe.respond(200)

    await expect(run.promise).resolves.toEqual({
      fileName: DRIVE_FILE_NAME,
    })
  })

  it('rejects a malformed 308 Range without skipping file bytes', async () => {
    const run = await beginUpload(createFile())
    run.requests[0]!.respond(308, { range: 'bytes=1-3' })

    await expect(run.promise).rejects.toMatchObject({
      code: 'DIRECT_UPLOAD_HTTP_FAILED',
    })
    expect(run.requests).toHaveLength(1)
  })

  it('rejects a 308 acknowledgement beyond the chunk that was sent', async () => {
    const chunkSize = GOOGLE_UPLOAD_CHUNK_SIZE_BYTES
    const run = await beginUpload(
      createPatternedFile(chunkSize * 2 + 1).file,
    )

    run.requests[0]!.respond(308, {
      range: `bytes=0-${chunkSize.toString()}`,
    })

    await expect(run.promise).rejects.toMatchObject({
      code: 'DIRECT_UPLOAD_HTTP_FAILED',
    })
    expect(run.requests).toHaveLength(1)
  })

  it('reports cumulative progress across chunks and reaches 100 only after final completion', async () => {
    const chunkSize = GOOGLE_UPLOAD_CHUNK_SIZE_BYTES
    const finalSize = 100
    const totalBytes = chunkSize + finalSize
    const progressEvents: UploadProgress[] = []
    const source = createPatternedFile(totalBytes)
    const run = await beginUpload(source.file, {
      onProgress: (progress) => progressEvents.push(progress),
    })

    run.requests[0]!.upload.emitProgress(chunkSize / 2, chunkSize)
    expect(progressEvents.at(-1)).toMatchObject({
      loadedBytes: chunkSize / 2,
      totalBytes,
    })

    run.requests[0]!.respond(308, {
      range: `bytes=0-${(chunkSize - 1).toString()}`,
    })
    const final = await waitForRequest(run.requests, 1)
    final.upload.emitProgress(50, finalSize)
    expect(progressEvents.at(-1)).toMatchObject({
      loadedBytes: chunkSize + 50,
      totalBytes,
    })

    final.upload.emitProgress(finalSize, finalSize)
    expect(progressEvents.at(-1)?.percentage).toBeLessThan(100)
    final.respond(201)

    await run.promise
    expect(progressEvents.at(-1)).toEqual({
      loadedBytes: totalBytes,
      totalBytes,
      percentage: 100,
    })
  })
})

describe('Google uploaded Range parsing', () => {
  it.each([
    [null, 10, 0],
    ['', 10, 0],
    ['bytes=0-0', 10, 1],
    ['bytes=0-4', 10, 5],
    ['bytes=0-9', 10, 10],
  ] as const)(
    'parses %j against %i bytes as next offset %i',
    (header, totalBytes, expectedOffset) => {
      expect(parseGoogleUploadedRange(header, totalBytes)).toBe(
        expectedOffset,
      )
    },
  )

  it.each([
    'items=0-1',
    'bytes=1-2',
    'bytes=0-x',
    'bytes=0-',
    'bytes=0-10',
    'bytes=0-9007199254740991',
  ])('rejects malformed or out-of-bounds Range %j', (header) => {
    expect(parseGoogleUploadedRange(header, 10)).toBeUndefined()
  })
})

describe('resumable upload retry and recovery', () => {
  it('uses exponential backoff for transient responses and probes before resending', async () => {
    const sleep = vi.fn(async (_delayMs: number): Promise<void> => {})
    const run = await beginUpload(createFile('retry.jpg'), {
      sleep,
      random: () => 0,
    })

    run.requests[0]!.respond(503)
    const firstProbe = await waitForRequest(run.requests, 1)
    await expectStatusProbe(firstProbe, 4)
    firstProbe.respond(503)

    const secondProbe = await waitForRequest(run.requests, 2)
    await expectStatusProbe(secondProbe, 4)
    secondProbe.respond(308)

    const retriedChunk = await waitForRequest(run.requests, 3)
    expectChunkRequest(retriedChunk, 'bytes 0-3/4', 4)
    retriedChunk.respond(200)
    await run.promise

    const delays = sleep.mock.calls.map(([delayMs]) => delayMs)
    expect(delays).toHaveLength(2)
    expect(delays[0]).toBeGreaterThan(0)
    expect(delays[1]).toBe(delays[0]! * 2)
  })

  it('continues after a temporary network interruption by querying committed bytes', async () => {
    const chunkSize = GOOGLE_UPLOAD_CHUNK_SIZE_BYTES
    const totalBytes = chunkSize + 10
    const source = createPatternedFile(totalBytes)
    const sleep = vi.fn(async (_delayMs: number): Promise<void> => {})
    const run = await beginUpload(source.file, { sleep, random: () => 1 })

    run.requests[0]!.dispatch('error')

    const probe = await waitForRequest(run.requests, 1)
    await expectStatusProbe(probe, totalBytes)
    probe.respond(308, {
      range: `bytes=0-${(chunkSize - 1).toString()}`,
    })

    const resumed = await waitForRequest(run.requests, 2)
    const resumedBody = expectChunkRequest(
      resumed,
      `bytes ${chunkSize.toString()}-${(totalBytes - 1).toString()}/${totalBytes.toString()}`,
      10,
    )
    await expectBlobMatches(resumedBody, source.bytes, chunkSize)
    resumed.respond(200)

    await expect(run.promise).resolves.toEqual({
      fileName: DRIVE_FILE_NAME,
    })
    expect(run.fetchMock).toHaveBeenCalledOnce()
    expect(sleep).toHaveBeenCalledOnce()
  })

  it('rejects a recovery acknowledgement beyond the interrupted chunk', async () => {
    const chunkSize = GOOGLE_UPLOAD_CHUNK_SIZE_BYTES
    const run = await beginUpload(
      createPatternedFile(chunkSize * 2 + 1).file,
      {
        sleep: async () => {},
        random: () => 1,
      },
    )

    run.requests[0]!.dispatch('error')

    const probe = await waitForRequest(run.requests, 1)
    await expectStatusProbe(probe, chunkSize * 2 + 1)
    probe.respond(308, {
      range: `bytes=0-${chunkSize.toString()}`,
    })

    await expect(run.promise).rejects.toMatchObject({
      code: 'DIRECT_UPLOAD_HTTP_FAILED',
    })
    expect(run.requests).toHaveLength(2)
  })

  it('resends from byte zero when a recovery probe reports no committed bytes', async () => {
    const run = await beginUpload(createFile('restart-current-page.jpg'), {
      sleep: async () => {},
      random: () => 1,
    })
    run.requests[0]!.dispatch('error')

    const probe = await waitForRequest(run.requests, 1)
    await expectStatusProbe(probe, 4)
    probe.respond(308)

    const repeated = await waitForRequest(run.requests, 2)
    expectChunkRequest(repeated, 'bytes 0-3/4', 4)
    repeated.respond(200)

    await run.promise
  })

  it('accepts a final 2xx recovery probe without resending the last chunk', async () => {
    const run = await beginUpload(createFile('completed-during-drop.jpg'), {
      sleep: async () => {},
      random: () => 1,
    })
    run.requests[0]!.dispatch('error')

    const probe = await waitForRequest(run.requests, 1)
    await expectStatusProbe(probe, 4)
    probe.respond(201)

    await expect(run.promise).resolves.toEqual({
      fileName: DRIVE_FILE_NAME,
    })
    expect(run.requests).toHaveLength(2)
  })

  it('does not retry a permanent Google HTTP failure or expose its response', async () => {
    const rawGoogleSecret = 'raw-google-response-test-secret'
    const sleep = vi.fn(async (_delayMs: number): Promise<void> => {})
    const run = await beginUpload(createFile(), { sleep })
    run.requests[0]!.respond(403, { responseText: rawGoogleSecret })

    let caughtError: unknown

    try {
      await run.promise
    } catch (error: unknown) {
      caughtError = error
    }

    expect(caughtError).toMatchObject({
      code: 'DIRECT_UPLOAD_HTTP_FAILED',
    })
    expect(String(caughtError)).not.toContain(rawGoogleSecret)
    expect(run.requests).toHaveLength(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('stops after bounded network retries with sanitized diagnostics', async () => {
    const privateFailure = 'private-network-detail-test-secret'
    const diagnostics: UploadDiagnostic[] = []
    const run = await beginUpload(createFile('offline.jpg'), {
      sleep: async () => {},
      random: () => 1,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })
    let settled = false
    let caughtError: unknown
    const observed = run.promise.then(
      () => {
        settled = true
      },
      (error: unknown) => {
        settled = true
        caughtError = error
      },
    )
    let requestIndex = 0

    while (!settled && requestIndex < 20) {
      await vi.waitFor(() => {
        if (!settled) {
          expect(run.requests[requestIndex]?.sendCalled).toBe(true)
        }
      })

      if (!settled) {
        run.requests[requestIndex]!.responseText = privateFailure
        run.requests[requestIndex]!.dispatch('error')
        requestIndex += 1
      }
    }

    await observed
    expect(settled).toBe(true)
    expect(caughtError).toMatchObject({
      code: 'DIRECT_UPLOAD_NETWORK_OR_CORS_FAILED',
    })
    const visibleOutput = JSON.stringify({
      error: String(caughtError),
      diagnostics,
    })
    expect(diagnostics.length).toBeGreaterThan(0)
    expect(visibleOutput).not.toContain(privateFailure)
    expect(visibleOutput).not.toContain(EVENT_TOKEN)
    expect(visibleOutput).not.toContain(UPLOAD_URL)
  })

  it('does not retry an explicit abort', async () => {
    const sleep = vi.fn(async (_delayMs: number): Promise<void> => {})
    const run = await beginUpload(createFile('aborted.jpg'), { sleep })
    run.requests[0]!.dispatch('abort')

    await expect(run.promise).rejects.toMatchObject({
      code: 'DIRECT_UPLOAD_ABORTED',
    })
    expect(run.requests).toHaveLength(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('keeps concurrent file uploads and recovery state independent', async () => {
    const recoveryDelay = createDeferred<void>()
    const firstSleep = vi.fn(
      async (_delayMs: number): Promise<void> => recoveryDelay.promise,
    )
    const firstFetch = createSessionFetch(() =>
      Response.json({
        uploadUrl: UPLOAD_URL,
        fileName: 'first.jpg',
      }),
    )
    const secondFetch = createSessionFetch(() =>
      Response.json({
        uploadUrl: SECOND_UPLOAD_URL,
        fileName: 'second.jpg',
      }),
    )
    const first = await beginUpload(createFile('first.jpg'), {
      fetch: firstFetch,
      sleep: firstSleep,
      random: () => 1,
    })
    const second = await beginUpload(createFile('second.jpg'), {
      fetch: secondFetch,
    })

    first.requests[0]!.dispatch('error')
    await vi.waitFor(() => {
      expect(firstSleep).toHaveBeenCalledOnce()
    })
    second.requests[0]!.respond(200)

    await expect(second.promise).resolves.toEqual({ fileName: 'second.jpg' })
    expect(first.requests).toHaveLength(1)

    recoveryDelay.resolve()
    const probe = await waitForRequest(first.requests, 1)
    await expectStatusProbe(probe, 4, UPLOAD_URL)
    probe.respond(308)
    const retry = await waitForRequest(first.requests, 2)
    expectChunkRequest(retry, 'bytes 0-3/4', 4, UPLOAD_URL)
    retry.respond(200)

    await expect(first.promise).resolves.toEqual({ fileName: 'first.jpg' })
    expect(second.requests).toHaveLength(1)
    expect(second.requests[0]?.url).toBe(SECOND_UPLOAD_URL)
  })
})

describe('upload session and browser safety', () => {
  it('sends the exact upload-session request payload without file bytes', async () => {
    const file = createFile('wedding-photo.jpg', 'image/jpeg', [7, 8, 9])
    const run = await beginUpload(file)

    expect(run.fetchMock).toHaveBeenCalledOnce()
    const [endpoint, init] = run.fetchMock.mock.calls[0] ?? []
    expect(endpoint).toBe('/api/upload/start')
    expect(init).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
    expect(JSON.parse(String(init?.body))).toEqual({
      filename: 'wedding-photo.jpg',
      mimeType: 'image/jpeg',
      size: 3,
      eventToken: EVENT_TOKEN,
    })
    expect(String(init?.body)).not.toContain('7,8,9')

    run.requests[0]!.respond(200)
    await run.promise
  })

  it('resolves only after Google returns a final 2xx response', async () => {
    const progressEvents: UploadProgress[] = []
    const run = await beginUpload(createFile(), {
      onProgress: (progress) => progressEvents.push(progress),
    })
    let resolved = false
    void run.promise.then(() => {
      resolved = true
    })

    run.requests[0]!.upload.emitProgress(4, 4)
    await Promise.resolve()

    expect(progressEvents.at(-1)?.percentage).toBeLessThan(100)
    expect(resolved).toBe(false)

    run.requests[0]!.respond(201)

    await expect(run.promise).resolves.toEqual({
      fileName: DRIVE_FILE_NAME,
    })
    expect(progressEvents.at(-1)?.percentage).toBe(100)
    expect(resolved).toBe(true)
  })

  it('never exposes backend or raw response secrets on session failure', async () => {
    const privateValues = [
      EVENT_TOKEN,
      'access-token-test-secret',
      'refresh-token-test-secret',
      'folder-id-test-secret',
      'raw-backend-test-secret',
    ]
    const response = new Response(privateValues.join(' '), {
      status: 500,
    })
    const textSpy = vi.spyOn(response, 'text')
    const fetchMock = createSessionFetch(() => response)
    const diagnostics: UploadDiagnostic[] = []

    let caughtError: unknown

    try {
      await uploadOneFile(createFile(), EVENT_TOKEN, {
        fetch: fetchMock as typeof globalThis.fetch,
        createXhr: () => {
          throw new Error('XHR must not be created')
        },
        onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      })
    } catch (error: unknown) {
      caughtError = error
    }

    const visibleOutput = JSON.stringify({
      error: String(caughtError),
      diagnostics,
    })

    for (const privateValue of privateValues) {
      expect(visibleOutput).not.toContain(privateValue)
    }

    expect(textSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['unsupported extension', createFile('document.pdf', 'application/pdf')],
    ['MIME mismatch', createFile('photo.jpg', 'video/mp4')],
  ])('rejects an %s before any network request', async (_label, file) => {
    const fetchMock = createSessionFetch()

    await expect(
      uploadOneFile(file, EVENT_TOKEN, {
        fetch: fetchMock as typeof globalThis.fetch,
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_FILE' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    {
      uploadUrl: 'https://attacker.invalid/upload',
      fileName: DRIVE_FILE_NAME,
    },
    { uploadUrl: UPLOAD_URL },
    { uploadUrl: UPLOAD_URL, fileName: DRIVE_FILE_NAME, extra: true },
  ])('rejects an invalid or untrusted session response', async (body) => {
    const fetchMock = createSessionFetch(() => Response.json(body))

    await expect(
      uploadOneFile(createFile(), EVENT_TOKEN, {
        fetch: fetchMock as typeof globalThis.fetch,
      }),
    ).rejects.toMatchObject({ code: 'SESSION_REQUEST_FAILED' })
  })

  it('reports a sanitized session-request network diagnostic', async () => {
    const networkSecret = 'session-network-test-secret'
    const fetchMock = vi.fn(async (): Promise<Response> => {
      throw new Error(networkSecret)
    })
    const diagnostics: UploadDiagnostic[] = []

    await expect(
      uploadOneFile(createFile(), EVENT_TOKEN, {
        fetch: fetchMock as typeof globalThis.fetch,
        onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      }),
    ).rejects.toMatchObject({ code: 'SESSION_REQUEST_FAILED' })

    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0]?.code).toBe('SESSION_NETWORK_FAILURE')
    expect(JSON.stringify(diagnostics)).not.toContain(networkSecret)
    expect(JSON.stringify(diagnostics)).not.toContain(EVENT_TOKEN)
  })

  it('settles successfully even when the progress consumer throws', async () => {
    const run = await beginUpload(createFile(), {
      onProgress: () => {
        throw new Error('ui-progress-test-error')
      },
    })
    run.requests[0]!.respond(200)

    await expect(run.promise).resolves.toEqual({
      fileName: DRIVE_FILE_NAME,
    })
  })

  it.each([
    ['photo.jpg', 'image/jpeg', 'image/jpeg'],
    ['photo.jpeg', 'image/jpeg', 'image/jpeg'],
    ['photo.HEIC', '', 'image/heic'],
    ['video.mp4', 'video/mp4', 'video/mp4'],
    ['video.MOV', 'video/quicktime', 'video/quicktime'],
  ])(
    'supports %s with declared MIME %j',
    async (filename, declaredMimeType, expectedMimeType) => {
      const file = createFile(filename, declaredMimeType)
      const run = await beginUpload(file)

      expect(
        run.requests[0]?.requestHeaders.get('content-type'),
      ).toBe(expectedMimeType)
      run.requests[0]!.respond(200)
      await run.promise
    },
  )
})

describe('readEventTokenFromUrl', () => {
  it('reads one event token from the recommended URL fragment', () => {
    expect(
      readEventTokenFromUrl(
        'http://localhost:3000/#eventToken=fragment-token',
      ),
    ).toBe('fragment-token')
  })

  it('does not accept a query token that could enter request logs', () => {
    expect(
      readEventTokenFromUrl(
        'http://localhost:3000/?eventToken=query-token',
      ),
    ).toBeUndefined()
  })

  it.each([
    'http://localhost:3000/',
    'http://localhost:3000/#eventToken=',
    'http://localhost:3000/#eventToken=one&eventToken=two',
    'not-a-url',
  ])('rejects a missing, empty, duplicate, or invalid token in %s', (url) => {
    expect(readEventTokenFromUrl(url)).toBeUndefined()
  })
})
