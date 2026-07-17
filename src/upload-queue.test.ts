import { describe, expect, it, vi } from 'vitest'
import {
  MAX_CONCURRENT_UPLOADS,
  MAX_UPLOAD_FILES,
  UploadQueue,
  type UploadFileFunction,
} from './upload-queue'
import {
  UploadError,
  type UploadOptions,
  type UploadResult,
} from './upload'

const EVENT_TOKEN = 'queue-event-token-test-secret'

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
  readonly reject: (reason: unknown) => void
}

interface ControlledUpload {
  readonly file: File
  readonly options: Pick<UploadOptions, 'onProgress' | 'onDiagnostic'>
  readonly deferred: Deferred<UploadResult>
}

function createDeferred<T>(): Deferred<T> {
  let resolvePromise: ((value: T) => void) | undefined
  let rejectPromise: ((reason: unknown) => void) | undefined
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })

  return {
    promise,
    resolve: (value) => resolvePromise?.(value),
    reject: (reason) => rejectPromise?.(reason),
  }
}

function createFile(
  name: string,
  size = 4,
  type = 'image/jpeg',
): File {
  return new File([new Uint8Array(size)], name, { type })
}

function uploadResult(file: File): UploadResult {
  return { fileName: 'stored-' + file.name }
}

function createControlledUploader(): {
  readonly calls: ControlledUpload[]
  readonly upload: UploadFileFunction
} {
  const calls: ControlledUpload[] = []
  const upload: UploadFileFunction = (file, _eventToken, options) => {
    const deferred = createDeferred<UploadResult>()
    calls.push({ file, options, deferred })
    return deferred.promise
  }

  return { calls, upload }
}

function createSequentialIdFactory(): () => string {
  let nextId = 0
  return () => {
    nextId += 1
    return 'file-' + nextId.toString()
  }
}

describe('UploadQueue', () => {
  it('accepts no more than 50 valid files', () => {
    const queue = new UploadQueue({
      eventToken: EVENT_TOKEN,
      idFactory: createSequentialIdFactory(),
    })
    const files = Array.from(
      { length: MAX_UPLOAD_FILES + 3 },
      (_, index) => createFile('photo-' + index.toString() + '.jpg'),
    )

    const result = queue.addFiles(files)

    expect(result).toMatchObject({
      addedCount: MAX_UPLOAD_FILES,
      invalidFiles: [],
      limitExceededCount: 3,
      busy: false,
    })
    expect(queue.getSnapshot().items).toHaveLength(MAX_UPLOAD_FILES)
  })

  it('rejects invalid files without adding them to the queue', () => {
    const queue = new UploadQueue({ eventToken: EVENT_TOKEN })
    const validFile = createFile('photo.jpg')
    const invalidFile = createFile('notes.pdf', 4, 'application/pdf')

    const result = queue.addFiles([validFile, invalidFile])

    expect(result.addedCount).toBe(1)
    expect(result.invalidFiles).toEqual([
      {
        fileName: 'notes.pdf',
        message:
          'Bu prototip yalnızca JPG, HEIC, MP4 ve MOV dosyalarını destekler.',
      },
    ])
    expect(queue.getSnapshot().items.map((item) => item.file)).toEqual([
      validFile,
    ])
  })

  it('runs FIFO uploads with no more than two active at once', async () => {
    const controlled = createControlledUploader()
    let activeUploads = 0
    let maximumActiveUploads = 0
    const upload: UploadFileFunction = (file, token, options) => {
      activeUploads += 1
      maximumActiveUploads = Math.max(
        maximumActiveUploads,
        activeUploads,
      )
      return controlled.upload(file, token, options).finally(() => {
        activeUploads -= 1
      })
    }
    const files = [
      createFile('one.jpg'),
      createFile('two.jpg'),
      createFile('three.jpg'),
      createFile('four.jpg'),
    ]
    const queue = new UploadQueue({ eventToken: EVENT_TOKEN, uploadFile: upload })
    queue.addFiles(files)

    const run = queue.start()

    await vi.waitFor(() => {
      expect(controlled.calls).toHaveLength(MAX_CONCURRENT_UPLOADS)
    })
    expect(controlled.calls.map((call) => call.file)).toEqual(
      files.slice(0, 2),
    )

    controlled.calls[0]?.deferred.resolve(uploadResult(files[0]!))
    await vi.waitFor(() => {
      expect(controlled.calls).toHaveLength(3)
    })
    expect(controlled.calls[2]?.file).toBe(files[2])

    controlled.calls[1]?.deferred.resolve(uploadResult(files[1]!))
    await vi.waitFor(() => {
      expect(controlled.calls).toHaveLength(4)
    })
    expect(controlled.calls[3]?.file).toBe(files[3])

    controlled.calls[2]?.deferred.resolve(uploadResult(files[2]!))
    controlled.calls[3]?.deferred.resolve(uploadResult(files[3]!))
    await run

    expect(maximumActiveUploads).toBe(MAX_CONCURRENT_UPLOADS)
    expect(queue.getSnapshot()).toMatchObject({
      successCount: 4,
      uploadingCount: 0,
      waitingCount: 0,
      allSucceeded: true,
    })
  })

  it('uses byte-weighted progress and waits for every final response before 100%', async () => {
    const controlled = createControlledUploader()
    const smallFile = createFile('small.jpg', 10)
    const largeFile = createFile('large.jpg', 90)
    const queue = new UploadQueue({
      eventToken: EVENT_TOKEN,
      uploadFile: controlled.upload,
    })
    queue.addFiles([smallFile, largeFile])

    const run = queue.start()
    await vi.waitFor(() => {
      expect(controlled.calls).toHaveLength(2)
    })
    controlled.calls[0]?.options.onProgress?.({
      loadedBytes: 10,
      totalBytes: 10,
      percentage: 100,
    })
    controlled.calls[1]?.options.onProgress?.({
      loadedBytes: 45,
      totalBytes: 90,
      percentage: 50,
    })

    expect(queue.getSnapshot()).toMatchObject({
      totalLoadedBytes: 55,
      totalBytes: 100,
      totalPercentage: 55,
      allSucceeded: false,
    })

    controlled.calls[1]?.options.onProgress?.({
      loadedBytes: 90,
      totalBytes: 90,
      percentage: 100,
    })
    expect(queue.getSnapshot().totalPercentage).toBe(99)

    controlled.calls[0]?.deferred.resolve(uploadResult(smallFile))
    await Promise.resolve()
    expect(queue.getSnapshot().allSucceeded).toBe(false)
    expect(queue.getSnapshot().totalPercentage).toBe(99)

    controlled.calls[1]?.deferred.resolve(uploadResult(largeFile))
    await run

    expect(queue.getSnapshot()).toMatchObject({
      totalPercentage: 100,
      allSucceeded: true,
    })
  })

  it('publishes waiting, uploading, and success states per file', async () => {
    const controlled = createControlledUploader()
    const observedStates: string[] = []
    const file = createFile('state.jpg')
    const queue = new UploadQueue({
      eventToken: EVENT_TOKEN,
      uploadFile: controlled.upload,
      onChange: (snapshot) => {
        const state = snapshot.items[0]?.state
        if (state !== undefined) {
          observedStates.push(state)
        }
      },
    })

    queue.addFiles([file])
    const run = queue.start()
    await vi.waitFor(() => {
      expect(controlled.calls).toHaveLength(1)
    })
    controlled.calls[0]?.deferred.resolve(uploadResult(file))
    await run

    expect(observedStates).toContain('waiting')
    expect(observedStates).toContain('uploading')
    expect(observedStates).toContain('success')
  })

  it('continues the queue after a failure and retries only that original file', async () => {
    const failedFile = createFile('failed.jpg')
    const successfulFile = createFile('successful.jpg')
    const laterFile = createFile('later.jpg')
    let failedAttempts = 0
    const uploadedFiles: File[] = []
    const upload: UploadFileFunction = async (file) => {
      uploadedFiles.push(file)

      if (file === failedFile && failedAttempts === 0) {
        failedAttempts += 1
        throw new UploadError(
          'DIRECT_UPLOAD_HTTP_FAILED',
          'Google Drive yüklemeyi tamamlamadı. Lütfen tekrar deneyin.',
        )
      }

      return uploadResult(file)
    }
    const queue = new UploadQueue({
      eventToken: EVENT_TOKEN,
      uploadFile: upload,
      idFactory: createSequentialIdFactory(),
    })
    queue.addFiles([failedFile, successfulFile, laterFile])

    await queue.start()

    const failedItem = queue
      .getSnapshot()
      .items.find((item) => item.file === failedFile)
    expect(failedItem?.state).toBe('error')
    expect(uploadedFiles).toContain(laterFile)
    expect(queue.getSnapshot().allSucceeded).toBe(false)

    await queue.retry(failedItem!.id)

    expect(uploadedFiles.filter((file) => file === failedFile)).toHaveLength(2)
    expect(uploadedFiles.filter((file) => file === successfulFile)).toHaveLength(1)
    expect(uploadedFiles.filter((file) => file === laterFile)).toHaveLength(1)
    expect(queue.getSnapshot()).toMatchObject({
      errorCount: 0,
      successCount: 3,
      allSucceeded: true,
    })
  })

  it('removes a waiting file during a run without uploading it', async () => {
    const controlled = createControlledUploader()
    const files = [
      createFile('active-one.jpg'),
      createFile('active-two.jpg'),
      createFile('remove-me.jpg'),
      createFile('upload-me.jpg'),
    ]
    const queue = new UploadQueue({
      eventToken: EVENT_TOKEN,
      uploadFile: controlled.upload,
      idFactory: createSequentialIdFactory(),
    })
    queue.addFiles(files)
    const removedId = queue.getSnapshot().items[2]!.id

    const run = queue.start()

    expect(queue.remove(removedId)).toBe(true)
    expect(queue.getSnapshot().items.map((item) => item.file)).not.toContain(
      files[2],
    )

    await vi.waitFor(() => {
      expect(controlled.calls).toHaveLength(2)
    })
    controlled.calls[0]?.deferred.resolve(uploadResult(files[0]!))
    await vi.waitFor(() => {
      expect(controlled.calls).toHaveLength(3)
    })
    expect(controlled.calls[2]?.file).toBe(files[3])

    controlled.calls[1]?.deferred.resolve(uploadResult(files[1]!))
    controlled.calls[2]?.deferred.resolve(uploadResult(files[3]!))
    await run

    expect(controlled.calls.map((call) => call.file)).not.toContain(files[2])
    expect(queue.getSnapshot().allSucceeded).toBe(true)
  })

  it('does not remove uploading or completed files', async () => {
    const controlled = createControlledUploader()
    const file = createFile('protected.jpg')
    const queue = new UploadQueue({
      eventToken: EVENT_TOKEN,
      uploadFile: controlled.upload,
      idFactory: () => 'protected-id',
    })
    queue.addFiles([file])

    const run = queue.start()
    await vi.waitFor(() => {
      expect(controlled.calls).toHaveLength(1)
    })
    expect(queue.remove('protected-id')).toBe(false)
    controlled.calls[0]?.deferred.resolve(uploadResult(file))
    await run
    expect(queue.remove('protected-id')).toBe(false)
  })

  it('shares a running start call without duplicating uploads', async () => {
    const controlled = createControlledUploader()
    const file = createFile('once.jpg')
    const queue = new UploadQueue({
      eventToken: EVENT_TOKEN,
      uploadFile: controlled.upload,
    })
    queue.addFiles([file])

    const firstRun = queue.start()
    const secondRun = queue.start()

    expect(secondRun).toBe(firstRun)
    await vi.waitFor(() => {
      expect(controlled.calls).toHaveLength(1)
    })
    controlled.calls[0]?.deferred.resolve(uploadResult(file))
    await Promise.all([firstRun, secondRun])
    expect(controlled.calls).toHaveLength(1)
  })

  it('shares the run when a change listener starts it reentrantly', async () => {
    const controlled = createControlledUploader()
    const files = [
      createFile('reentrant-one.jpg'),
      createFile('reentrant-two.jpg'),
      createFile('reentrant-three.jpg'),
    ]
    let queue: UploadQueue
    let reentrantRun: Promise<unknown> | undefined
    let startedReentrantly = false

    queue = new UploadQueue({
      eventToken: EVENT_TOKEN,
      uploadFile: controlled.upload,
      onChange: (snapshot) => {
        if (snapshot.isUploading && !startedReentrantly) {
          startedReentrantly = true
          reentrantRun = queue.start()
        }
      },
    })
    queue.addFiles(files)

    const run = queue.start()
    expect(reentrantRun).toBe(run)
    await vi.waitFor(() => {
      expect(controlled.calls).toHaveLength(2)
    })

    controlled.calls[0]?.deferred.resolve(uploadResult(files[0]!))
    await vi.waitFor(() => {
      expect(controlled.calls).toHaveLength(3)
    })
    controlled.calls[1]?.deferred.resolve(uploadResult(files[1]!))
    controlled.calls[2]?.deferred.resolve(uploadResult(files[2]!))
    await Promise.all([run, reentrantRun])

    expect(controlled.calls).toHaveLength(3)
    expect(queue.getSnapshot().allSucceeded).toBe(true)
  })

  it('keeps duplicate filenames as distinct queue items', () => {
    const queue = new UploadQueue({
      eventToken: EVENT_TOKEN,
      idFactory: () => 'duplicate-id',
    })

    queue.addFiles([
      createFile('duplicate.jpg'),
      createFile('duplicate.jpg'),
    ])

    const ids = queue.getSnapshot().items.map((item) => item.id)
    expect(new Set(ids).size).toBe(2)
  })

  it('ignores stale progress from an earlier failed attempt', async () => {
    const controlled = createControlledUploader()
    const file = createFile('retry.jpg', 20)
    const queue = new UploadQueue({
      eventToken: EVENT_TOKEN,
      uploadFile: controlled.upload,
      idFactory: () => 'retry-id',
    })
    queue.addFiles([file])

    const firstRun = queue.start()
    await vi.waitFor(() => {
      expect(controlled.calls).toHaveLength(1)
    })
    const firstProgress = controlled.calls[0]?.options.onProgress
    controlled.calls[0]?.deferred.reject(new Error('first failure'))
    await firstRun

    const retryRun = queue.retry('retry-id')
    await vi.waitFor(() => {
      expect(controlled.calls).toHaveLength(2)
    })
    firstProgress?.({
      loadedBytes: 20,
      totalBytes: 20,
      percentage: 100,
    })
    expect(queue.getSnapshot().items[0]).toMatchObject({
      state: 'uploading',
      percentage: 0,
    })

    controlled.calls[1]?.deferred.resolve(uploadResult(file))
    await retryRun
  })

  it('sanitizes unknown failures and never exposes the event token', async () => {
    const privateFailure = 'private-network-failure-detail'
    const upload: UploadFileFunction = async () => {
      throw new Error(privateFailure)
    }
    const queue = new UploadQueue({
      eventToken: EVENT_TOKEN,
      uploadFile: upload,
    })
    queue.addFiles([createFile('safe.jpg')])

    await queue.start()

    const serializedSnapshot = JSON.stringify(queue.getSnapshot())
    expect(queue.getSnapshot().items[0]).toMatchObject({
      state: 'error',
      errorMessage: 'Yükleme tamamlanamadı. Lütfen tekrar deneyin.',
    })
    expect(serializedSnapshot).not.toContain(privateFailure)
    expect(serializedSnapshot).not.toContain(EVENT_TOKEN)
  })

  it('passes the original File object without reading or transforming it', async () => {
    const originalBytes = [0, 17, 128, 255]
    const file = new File(
      [new Uint8Array(originalBytes)],
      'original.heic',
      { type: 'image/heic' },
    )
    const arrayBufferSpy = vi.spyOn(file, 'arrayBuffer')
    const sliceSpy = vi.spyOn(file, 'slice')
    let receivedFile: File | undefined
    const upload: UploadFileFunction = async (uploadFile) => {
      receivedFile = uploadFile
      return uploadResult(uploadFile)
    }
    const queue = new UploadQueue({
      eventToken: EVENT_TOKEN,
      uploadFile: upload,
    })

    queue.addFiles([file])
    await queue.start()

    expect(receivedFile).toBe(file)
    expect(arrayBufferSpy).not.toHaveBeenCalled()
    expect(sliceSpy).not.toHaveBeenCalled()
    expect(file.size).toBe(originalBytes.length)
  })
})
