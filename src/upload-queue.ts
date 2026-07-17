import {
  UploadError,
  uploadOneFile,
  validateFileForUpload,
  type UploadDiagnostic,
  type UploadOptions,
  type UploadResult,
} from './upload'

export const MAX_UPLOAD_FILES = 50
export const MAX_CONCURRENT_UPLOADS = 2

export type UploadQueueItemState =
  | 'waiting'
  | 'uploading'
  | 'success'
  | 'error'

export interface UploadQueueItemSnapshot {
  readonly id: string
  readonly file: File
  readonly state: UploadQueueItemState
  readonly loadedBytes: number
  readonly percentage: number
  readonly errorMessage?: string
}

export interface UploadQueueSnapshot {
  readonly items: readonly UploadQueueItemSnapshot[]
  readonly totalBytes: number
  readonly totalLoadedBytes: number
  readonly totalPercentage: number
  readonly waitingCount: number
  readonly uploadingCount: number
  readonly successCount: number
  readonly errorCount: number
  readonly isUploading: boolean
  readonly allSucceeded: boolean
}

export interface RejectedUploadFile {
  readonly fileName: string
  readonly message: string
}

export interface AddUploadFilesResult {
  readonly addedCount: number
  readonly invalidFiles: readonly RejectedUploadFile[]
  readonly limitExceededCount: number
  readonly busy: boolean
}

export type UploadFileFunction = (
  file: File,
  eventToken: string,
  options: Pick<UploadOptions, 'onProgress' | 'onDiagnostic'>,
) => Promise<UploadResult>

export interface UploadQueueOptions {
  readonly eventToken: string
  readonly uploadFile?: UploadFileFunction
  readonly onChange?: (snapshot: UploadQueueSnapshot) => void
  readonly onDiagnostic?: (diagnostic: UploadDiagnostic) => void
  readonly idFactory?: () => string
}

interface UploadQueueItem {
  readonly id: string
  readonly file: File
  state: UploadQueueItemState
  loadedBytes: number
  percentage: number
  errorMessage?: string
  attempt: number
}

const GENERIC_UPLOAD_FAILURE =
  'Yükleme tamamlanamadı. Lütfen tekrar deneyin.'

let generatedId = 0

function defaultIdFactory(): string {
  generatedId += 1
  return 'upload-' + Date.now().toString(36) + '-' + generatedId.toString(36)
}

function safeUploadErrorMessage(error: unknown): string {
  return error instanceof UploadError
    ? error.message
    : GENERIC_UPLOAD_FAILURE
}

function progressForFile(fileSize: number, loadedBytes: number): {
  readonly loadedBytes: number
  readonly percentage: number
} {
  const safeLoadedBytes = Math.max(
    0,
    Math.min(Number.isFinite(loadedBytes) ? loadedBytes : 0, fileSize),
  )

  return {
    loadedBytes: safeLoadedBytes,
    percentage:
      safeLoadedBytes >= fileSize
        ? 99
        : Math.max(
            0,
            Math.min(
              99,
              Math.floor((safeLoadedBytes / fileSize) * 100),
            ),
          ),
  }
}

export class UploadQueue {
  private readonly eventToken: string
  private readonly uploadFile: UploadFileFunction
  private readonly onChange?: (snapshot: UploadQueueSnapshot) => void
  private readonly onDiagnostic?: (diagnostic: UploadDiagnostic) => void
  private readonly idFactory: () => string
  private readonly items: UploadQueueItem[] = []
  private activeUploads = 0
  private runPromise: Promise<UploadQueueSnapshot> | undefined

  constructor(options: UploadQueueOptions) {
    this.eventToken = options.eventToken
    this.uploadFile = options.uploadFile ?? uploadOneFile
    this.onChange = options.onChange
    this.onDiagnostic = options.onDiagnostic
    this.idFactory = options.idFactory ?? defaultIdFactory
  }

  addFiles(files: readonly File[]): AddUploadFilesResult {
    if (this.runPromise !== undefined) {
      return {
        addedCount: 0,
        invalidFiles: [],
        limitExceededCount: 0,
        busy: true,
      }
    }

    let addedCount = 0
    let limitExceededCount = 0
    const invalidFiles: RejectedUploadFile[] = []

    for (const file of files) {
      if (this.items.length >= MAX_UPLOAD_FILES) {
        limitExceededCount += 1
        continue
      }

      try {
        validateFileForUpload(file)
      } catch (error: unknown) {
        invalidFiles.push({
          fileName: file.name,
          message: safeUploadErrorMessage(error),
        })
        continue
      }

      this.items.push({
        id: this.createUniqueId(),
        file,
        state: 'waiting',
        loadedBytes: 0,
        percentage: 0,
        attempt: 0,
      })
      addedCount += 1
    }

    if (addedCount > 0) {
      this.notify()
    }

    return {
      addedCount,
      invalidFiles,
      limitExceededCount,
      busy: false,
    }
  }

  remove(itemId: string): boolean {
    const itemIndex = this.items.findIndex(
      (item) => item.id === itemId && item.state === 'waiting',
    )

    if (itemIndex === -1) {
      return false
    }

    this.items.splice(itemIndex, 1)
    this.notify()
    return true
  }

  start(): Promise<UploadQueueSnapshot> {
    if (this.runPromise !== undefined) {
      return this.runPromise
    }

    if (!this.items.some((item) => item.state === 'waiting')) {
      return Promise.resolve(this.getSnapshot())
    }

    const workersPromise = Promise.resolve().then(() => this.runWorkers())
    let runPromise: Promise<UploadQueueSnapshot>

    runPromise = workersPromise.then(
      () => this.finishRun(runPromise),
      (error: unknown) => {
        this.finishRun(runPromise)
        throw error
      },
    )
    this.runPromise = runPromise
    this.notify()

    return runPromise
  }

  retry(itemId: string): Promise<UploadQueueSnapshot> {
    if (this.runPromise !== undefined) {
      return Promise.resolve(this.getSnapshot())
    }

    const item = this.items.find(
      (candidate) =>
        candidate.id === itemId && candidate.state === 'error',
    )

    if (item === undefined) {
      return Promise.resolve(this.getSnapshot())
    }

    this.resetForRetry(item)
    return this.start()
  }

  retryAllFailed(): Promise<UploadQueueSnapshot> {
    if (this.runPromise !== undefined) {
      return Promise.resolve(this.getSnapshot())
    }

    let resetCount = 0

    for (const item of this.items) {
      if (item.state === 'error') {
        this.resetForRetry(item)
        resetCount += 1
      }
    }

    return resetCount > 0
      ? this.start()
      : Promise.resolve(this.getSnapshot())
  }

  getSnapshot(): UploadQueueSnapshot {
    let totalBytes = 0
    let totalLoadedBytes = 0
    let waitingCount = 0
    let uploadingCount = 0
    let successCount = 0
    let errorCount = 0

    const snapshotItems = this.items.map((item) => {
      totalBytes += item.file.size
      totalLoadedBytes +=
        item.state === 'success' ? item.file.size : item.loadedBytes

      switch (item.state) {
        case 'waiting':
          waitingCount += 1
          break
        case 'uploading':
          uploadingCount += 1
          break
        case 'success':
          successCount += 1
          break
        case 'error':
          errorCount += 1
          break
      }

      return {
        id: item.id,
        file: item.file,
        state: item.state,
        loadedBytes: item.loadedBytes,
        percentage: item.percentage,
        ...(item.errorMessage === undefined
          ? {}
          : { errorMessage: item.errorMessage }),
      }
    })

    const allSucceeded =
      snapshotItems.length > 0 && successCount === snapshotItems.length
    const calculatedPercentage =
      totalBytes === 0
        ? 0
        : Math.floor((totalLoadedBytes / totalBytes) * 100)

    return {
      items: snapshotItems,
      totalBytes,
      totalLoadedBytes,
      totalPercentage: allSucceeded
        ? 100
        : Math.max(0, Math.min(99, calculatedPercentage)),
      waitingCount,
      uploadingCount,
      successCount,
      errorCount,
      isUploading:
        this.runPromise !== undefined || this.activeUploads > 0,
      allSucceeded,
    }
  }

  private async runWorkers(): Promise<UploadQueueSnapshot> {
    await Promise.all(
      Array.from(
        { length: MAX_CONCURRENT_UPLOADS },
        async () => this.runWorker(),
      ),
    )

    return this.getSnapshot()
  }

  private async runWorker(): Promise<void> {
    while (true) {
      const item = this.items.find(
        (candidate) => candidate.state === 'waiting',
      )

      if (item === undefined) {
        return
      }

      item.state = 'uploading'
      item.loadedBytes = 0
      item.percentage = 0
      item.errorMessage = undefined
      item.attempt += 1
      const attempt = item.attempt
      this.activeUploads += 1
      this.notify()

      try {
        await this.uploadFile(item.file, this.eventToken, {
          onProgress: (progress) => {
            if (
              item.state !== 'uploading' ||
              item.attempt !== attempt
            ) {
              return
            }

            const nextProgress = progressForFile(
              item.file.size,
              progress.loadedBytes,
            )
            item.loadedBytes = nextProgress.loadedBytes
            item.percentage = nextProgress.percentage
            this.notify()
          },
          onDiagnostic: (diagnostic) => {
            this.emitDiagnostic(diagnostic)
          },
        })

        item.state = 'success'
        item.loadedBytes = item.file.size
        item.percentage = 100
      } catch (error: unknown) {
        item.state = 'error'
        item.loadedBytes = 0
        item.percentage = 0
        item.errorMessage = safeUploadErrorMessage(error)
      } finally {
        this.activeUploads -= 1
        this.notify()
      }
    }
  }

  private resetForRetry(item: UploadQueueItem): void {
    item.state = 'waiting'
    item.loadedBytes = 0
    item.percentage = 0
    item.errorMessage = undefined
  }

  private finishRun(
    runPromise: Promise<UploadQueueSnapshot>,
  ): UploadQueueSnapshot {
    if (this.runPromise === runPromise) {
      this.runPromise = undefined
    }

    const snapshot = this.getSnapshot()
    this.notify()
    return snapshot
  }

  private createUniqueId(): string {
    const requestedId = this.idFactory()

    if (!this.items.some((item) => item.id === requestedId)) {
      return requestedId
    }

    let suffix = 2
    let candidate = requestedId + '-' + suffix.toString()

    while (this.items.some((item) => item.id === candidate)) {
      suffix += 1
      candidate = requestedId + '-' + suffix.toString()
    }

    return candidate
  }

  private notify(): void {
    try {
      this.onChange?.(this.getSnapshot())
    } catch {
      // UI listeners must never alter queue behavior.
    }
  }

  private emitDiagnostic(diagnostic: UploadDiagnostic): void {
    try {
      this.onDiagnostic?.(diagnostic)
    } catch {
      // Diagnostics must never alter queue behavior.
    }
  }
}
