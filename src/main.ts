import './styles.css'
import { appConfig } from './config'
import {
  MAX_UPLOAD_FILES,
  UploadQueue,
  type AddUploadFilesResult,
  type UploadQueueItemSnapshot,
  type UploadQueueSnapshot,
} from './upload-queue'
import {
  readEventTokenFromUrl,
  type UploadDiagnostic,
} from './upload'

const app = document.querySelector<HTMLDivElement>('#app')

if (!app) {
  throw new Error('Application root element was not found.')
}

app.innerHTML = [
  '<main class="page-shell">',
  '  <section class="upload-card" aria-labelledby="page-title">',
  '    <header class="hero">',
  '      <div class="wedding-mark" aria-hidden="true"><span></span><span></span></div>',
  '      <p class="eyebrow">Birlikte biriktirdiğimiz anılar</p>',
  '      <h1 id="page-title"></h1>',
  '      <p class="lede">Bu özel güne ait fotoğraf ve videolarınızı bizimle paylaşın. Orijinal dosyalarınız değiştirilmeden güvenle yüklenir.</p>',
  '    </header>',
  '    <p id="token-warning" class="notice" hidden>Bu bağlantıda geçerli bir etkinlik anahtarı yok. Etkinlik sahibinden doğru bağlantıyı isteyin.</p>',
  '    <form id="upload-form" novalidate>',
  '      <label class="file-picker" for="file-input">',
  '        <span class="picker-mark" aria-hidden="true">+</span>',
  '        <span class="file-picker-title">Fotoğraf ve videolarınızı ekleyin</span>',
  '        <small id="file-picker-help">JPG, HEIC, MP4 veya MOV · En fazla 50 dosya</small>',
  '        <input id="file-input" type="file" multiple aria-describedby="file-picker-help" accept=".jpg,.jpeg,.heic,.mp4,.mov,image/jpeg,image/heic,video/mp4,video/quicktime">',
  '      </label>',
  '      <p id="selection-notice" class="selection-notice" role="status" aria-live="polite"></p>',
  '      <div class="queue-heading">',
  '        <h2>Yükleme sırası</h2>',
  '        <span id="queue-count">0 / 50</span>',
  '      </div>',
  '      <p id="empty-queue" class="empty-queue">Henüz dosya seçilmedi.</p>',
  '      <ul id="upload-list" class="upload-list" aria-label="Seçilen dosyalar"></ul>',
  '      <section class="total-progress" aria-labelledby="total-progress-label">',
  '        <div class="progress-heading">',
  '          <span id="total-progress-label">Toplam ilerleme</span>',
  '          <strong id="total-progress-text">0%</strong>',
  '        </div>',
  '        <progress id="total-upload-progress" max="100" value="0" aria-labelledby="total-progress-label">0%</progress>',
  '        <p id="queue-summary">Sıra boş.</p>',
  '      </section>',
  '      <p id="page-close-warning" class="page-close-warning" role="alert" hidden><strong>Bu sayfayı kapatmayın.</strong> Yüklemeler tamamlanana kadar sekmeyi açık tutun.</p>',
  '      <button id="upload-button" type="submit" data-loading="false" aria-busy="false" disabled><span class="button-spinner" aria-hidden="true"></span><span id="upload-button-label">Yüklemeyi başlat</span></button>',
  '      <p id="upload-status" class="upload-status" data-state="idle" role="status" aria-live="polite">Dosyalarınızı seçerek başlayın.</p>',
  '      <p id="development-diagnostic" class="development-diagnostic" hidden></p>',
  '    </form>',
  '  </section>',
  '</main>',
].join('')

function requireElement<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector)

  if (element === null) {
    throw new Error('Required interface element was not found.')
  }

  return element
}

const title = requireElement<HTMLHeadingElement>('#page-title')
const form = requireElement<HTMLFormElement>('#upload-form')
const fileInput = requireElement<HTMLInputElement>('#file-input')
const uploadButton = requireElement<HTMLButtonElement>('#upload-button')
const uploadButtonLabel = requireElement<HTMLElement>(
  '#upload-button-label',
)
const uploadList = requireElement<HTMLUListElement>('#upload-list')
const queueCount = requireElement<HTMLElement>('#queue-count')
const emptyQueue = requireElement<HTMLElement>('#empty-queue')
const totalProgress = requireElement<HTMLProgressElement>(
  '#total-upload-progress',
)
const totalProgressText = requireElement<HTMLElement>(
  '#total-progress-text',
)
const queueSummary = requireElement<HTMLElement>('#queue-summary')
const status = requireElement<HTMLElement>('#upload-status')
const selectionNotice = requireElement<HTMLElement>(
  '#selection-notice',
)
const tokenWarning = requireElement<HTMLElement>('#token-warning')
const pageCloseWarning = requireElement<HTMLElement>(
  '#page-close-warning',
)
const developmentDiagnostic = requireElement<HTMLElement>(
  '#development-diagnostic',
)

const eventToken = readEventTokenFromUrl(window.location.href)
let latestSnapshot: UploadQueueSnapshot

title.textContent = appConfig.name

if (eventToken !== undefined) {
  const scrubbedUrl = new URL(window.location.href)
  scrubbedUrl.hash = ''
  window.history.replaceState(
    null,
    '',
    scrubbedUrl.pathname + scrubbedUrl.search,
  )
}

function formatFileSize(size: number): string {
  const formatter = new Intl.NumberFormat('tr-TR', {
    maximumFractionDigits: 1,
  })

  if (size >= 1024 * 1024 * 1024) {
    return formatter.format(size / (1024 * 1024 * 1024)) + ' GB'
  }

  if (size >= 1024 * 1024) {
    return formatter.format(size / (1024 * 1024)) + ' MB'
  }

  if (size >= 1024) {
    return formatter.format(size / 1024) + ' KB'
  }

  return new Intl.NumberFormat('tr-TR').format(size) + ' bayt'
}

function stateLabel(item: UploadQueueItemSnapshot): string {
  switch (item.state) {
    case 'waiting':
      return 'Bekliyor'
    case 'uploading':
      return 'Yükleniyor'
    case 'success':
      return 'Tamamlandı'
    case 'error':
      return 'Hata'
  }
}

interface RenderedQueueItem {
  readonly root: HTMLLIElement
  readonly state: HTMLSpanElement
  readonly progress: HTMLProgressElement
  readonly percentage: HTMLSpanElement
  readonly errorMessage: HTMLParagraphElement
  readonly action: HTMLButtonElement
}

const renderedQueueItems = new Map<string, RenderedQueueItem>()

function setText(element: Element, value: string): void {
  if (element.textContent !== value) {
    element.textContent = value
  }
}

function createQueueItem(
  item: UploadQueueItemSnapshot,
): RenderedQueueItem {
  const listItem = document.createElement('li')
  listItem.className = 'upload-item'
  listItem.dataset.itemId = item.id

  const heading = document.createElement('div')
  heading.className = 'upload-item-heading'

  const fileDetails = document.createElement('div')
  fileDetails.className = 'upload-item-copy'

  const fileName = document.createElement('strong')
  fileName.className = 'upload-item-name'
  fileName.textContent = item.file.name

  const fileMeta = document.createElement('span')
  fileMeta.className = 'upload-item-meta'
  fileMeta.textContent = formatFileSize(item.file.size)

  fileDetails.append(fileName, fileMeta)

  const state = document.createElement('span')
  state.className = 'state-badge'

  heading.append(fileDetails, state)

  const progressRow = document.createElement('div')
  progressRow.className = 'item-progress-row'

  const progress = document.createElement('progress')
  progress.max = 100
  progress.setAttribute(
    'aria-label',
    item.file.name + ' yükleme ilerlemesi',
  )

  const percentage = document.createElement('span')

  progressRow.append(progress, percentage)
  listItem.append(heading, progressRow)

  const errorMessage = document.createElement('p')
  errorMessage.className = 'item-error'
  errorMessage.hidden = true

  const action = document.createElement('button')
  action.className = 'item-action'
  action.type = 'button'
  action.dataset.itemId = item.id
  action.hidden = true

  listItem.append(errorMessage, action)

  return {
    root: listItem,
    state,
    progress,
    percentage,
    errorMessage,
    action,
  }
}

function updateQueueItem(
  renderedItem: RenderedQueueItem,
  item: UploadQueueItemSnapshot,
  isUploading: boolean,
): void {
  renderedItem.root.dataset.state = item.state
  setText(renderedItem.state, stateLabel(item))

  if (renderedItem.progress.value !== item.percentage) {
    renderedItem.progress.value = item.percentage
  }

  const percentage = item.percentage + '%'
  setText(renderedItem.progress, percentage)
  setText(renderedItem.percentage, percentage)
  renderedItem.progress.setAttribute(
    'aria-valuetext',
    percentage + ' · ' + stateLabel(item),
  )

  if (item.state === 'error' && item.errorMessage !== undefined) {
    setText(renderedItem.errorMessage, item.errorMessage)
    renderedItem.errorMessage.hidden = false
  } else {
    renderedItem.errorMessage.hidden = true
  }

  if (item.state === 'waiting') {
    renderedItem.action.dataset.action = 'remove'
    setText(renderedItem.action, 'Kaldır')
    renderedItem.action.setAttribute(
      'aria-label',
      'Kaldır: ' + item.file.name,
    )
    renderedItem.action.disabled = false
    renderedItem.action.hidden = false
  } else if (item.state === 'error') {
    renderedItem.action.dataset.action = 'retry'
    setText(renderedItem.action, 'Tekrar dene')
    renderedItem.action.setAttribute(
      'aria-label',
      'Tekrar dene: ' + item.file.name,
    )
    renderedItem.action.disabled = isUploading
    renderedItem.action.hidden = false
  } else {
    renderedItem.action.hidden = true
  }
}

function renderQueue(snapshot: UploadQueueSnapshot): void {
  const retainedItemIds = new Set<string>()

  for (const item of snapshot.items) {
    retainedItemIds.add(item.id)
    let renderedItem = renderedQueueItems.get(item.id)

    if (renderedItem === undefined) {
      renderedItem = createQueueItem(item)
      renderedQueueItems.set(item.id, renderedItem)
      uploadList.append(renderedItem.root)
    }

    updateQueueItem(renderedItem, item, snapshot.isUploading)
  }

  for (const [itemId, renderedItem] of renderedQueueItems) {
    if (!retainedItemIds.has(itemId)) {
      renderedItem.root.remove()
      renderedQueueItems.delete(itemId)
    }
  }
}

function setStatus(
  state: 'idle' | 'uploading' | 'success' | 'error',
  message: string,
): void {
  form.dataset.state = state
  const isUploading = state === 'uploading'
  uploadButton.dataset.loading = isUploading.toString()
  uploadButton.setAttribute('aria-busy', isUploading.toString())
  setText(
    uploadButtonLabel,
    isUploading ? 'Yükleniyor…' : 'Yüklemeyi başlat',
  )

  if (status.dataset.state !== state) {
    status.dataset.state = state
  }
  setText(status, message)
}

function render(snapshot: UploadQueueSnapshot): void {
  latestSnapshot = snapshot
  setText(
    queueCount,
    snapshot.items.length.toString() +
      ' / ' +
      MAX_UPLOAD_FILES.toString(),
  )
  emptyQueue.hidden = snapshot.items.length > 0
  renderQueue(snapshot)

  if (totalProgress.value !== snapshot.totalPercentage) {
    totalProgress.value = snapshot.totalPercentage
  }
  const totalPercentage = snapshot.totalPercentage + '%'
  setText(totalProgress, totalPercentage)
  setText(totalProgressText, totalPercentage)
  totalProgress.setAttribute('aria-valuetext', totalPercentage)
  uploadList.setAttribute(
    'aria-busy',
    snapshot.isUploading.toString(),
  )
  pageCloseWarning.hidden = !snapshot.isUploading

  fileInput.disabled =
    eventToken === undefined ||
    snapshot.isUploading ||
    snapshot.items.length >= MAX_UPLOAD_FILES
  uploadButton.disabled =
    eventToken === undefined ||
    snapshot.isUploading ||
    snapshot.waitingCount === 0

  if (snapshot.isUploading) {
    setText(
      queueSummary,
      [
        snapshot.successCount.toString() + ' tamamlandı',
        snapshot.uploadingCount.toString() + ' yükleniyor',
        snapshot.waitingCount.toString() + ' bekliyor',
      ].join(' · '),
    )
    setStatus(
      'uploading',
      "Dosyalar doğrudan Google Drive'a gönderiliyor…",
    )
    return
  }

  if (snapshot.allSucceeded) {
    setText(
      queueSummary,
      snapshot.successCount.toString() + ' dosya tamamlandı.',
    )
    setStatus(
      'success',
      'Tüm dosyalar başarıyla yüklendi.',
    )
    return
  }

  if (snapshot.errorCount > 0) {
    setText(
      queueSummary,
      [
        snapshot.successCount.toString() + ' tamamlandı',
        snapshot.errorCount.toString() + ' başarısız',
      ].join(' · '),
    )
    setStatus(
      'error',
      'Başarısız dosyaları tek tek yeniden deneyin.',
    )
    return
  }

  if (snapshot.waitingCount > 0) {
    setText(
      queueSummary,
      snapshot.waitingCount.toString() + ' dosya yüklemeyi bekliyor.',
    )
    setStatus('idle', 'Dosyalar yüklemeye hazır.')
    return
  }

  setText(queueSummary, 'Sıra boş.')
  setStatus('idle', 'Dosyalarınızı seçerek başlayın.')
}

let pendingSnapshot: UploadQueueSnapshot | undefined
let scheduledRender: number | undefined

function scheduleRender(snapshot: UploadQueueSnapshot): void {
  latestSnapshot = snapshot
  pendingSnapshot = snapshot

  if (scheduledRender !== undefined) {
    return
  }

  scheduledRender = window.requestAnimationFrame(() => {
    scheduledRender = undefined
    const snapshotToRender = pendingSnapshot
    pendingSnapshot = undefined

    if (snapshotToRender !== undefined) {
      render(snapshotToRender)
    }
  })
}

function describeSelection(result: AddUploadFilesResult): string {
  if (result.busy) {
    return 'Yükleme sürerken yeni dosya eklenemez.'
  }

  const messages: string[] = []

  if (result.addedCount > 0) {
    messages.push(result.addedCount.toString() + ' dosya sıraya eklendi.')
  }

  if (result.invalidFiles.length > 0) {
    messages.push(
      result.invalidFiles.length.toString() +
        ' dosya desteklenmedi veya geçersizdi.',
    )
  }

  if (result.limitExceededCount > 0) {
    messages.push(
      '50 dosya sınırını aşan ' +
        result.limitExceededCount.toString() +
        ' dosya eklenmedi.',
    )
  }

  return messages.join(' ')
}

function showDiagnostic(diagnostic: UploadDiagnostic): void {
  console.warn('[' + diagnostic.code + '] ' + diagnostic.message)
  developmentDiagnostic.textContent = diagnostic.message
  developmentDiagnostic.hidden = false
}

const queue = new UploadQueue({
  eventToken: eventToken ?? '',
  onChange: scheduleRender,
  onDiagnostic: showDiagnostic,
})

latestSnapshot = queue.getSnapshot()
render(latestSnapshot)

if (eventToken === undefined) {
  tokenWarning.hidden = false
  render(latestSnapshot)
  setStatus(
    'error',
    'Yükleme için geçerli bir etkinlik bağlantısı gerekli.',
  )
}

fileInput.addEventListener('change', () => {
  const selectedFiles = Array.from(fileInput.files ?? [])
  fileInput.value = ''

  if (selectedFiles.length === 0) {
    return
  }

  developmentDiagnostic.hidden = true
  developmentDiagnostic.textContent = ''
  const result = queue.addFiles(selectedFiles)
  selectionNotice.textContent = describeSelection(result)
  selectionNotice.dataset.state =
    result.invalidFiles.length > 0 || result.limitExceededCount > 0
      ? 'error'
      : 'success'
})

uploadList.addEventListener('click', (event) => {
  const target = event.target

  if (!(target instanceof HTMLButtonElement)) {
    return
  }

  const itemId = target.dataset.itemId

  if (itemId === undefined) {
    return
  }

  if (target.dataset.action === 'remove') {
    if (queue.remove(itemId)) {
      selectionNotice.textContent = 'Dosya sıradan kaldırıldı.'
      selectionNotice.dataset.state = 'success'
    }
    return
  }

  if (
    target.dataset.action === 'retry' &&
    !latestSnapshot.isUploading
  ) {
    developmentDiagnostic.hidden = true
    developmentDiagnostic.textContent = ''
    void queue.retry(itemId)
  }
})

form.addEventListener('submit', (event) => {
  event.preventDefault()

  if (
    eventToken === undefined ||
    latestSnapshot.isUploading ||
    latestSnapshot.waitingCount === 0
  ) {
    return
  }

  developmentDiagnostic.hidden = true
  developmentDiagnostic.textContent = ''
  selectionNotice.textContent = ''
  void queue.start()
})

window.addEventListener('beforeunload', (event) => {
  if (!latestSnapshot.isUploading) {
    return
  }

  event.preventDefault()
  event.returnValue = ''
})
