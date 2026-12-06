// PT 站点浮动下载按钮（内容脚本）
// - 仅在已配置的 PT 站点种子详情页注入固定按钮
// - 点击后将当前详情页地址发送给后台脚本打开下载面板
import { MSG, sendMessage } from '../core/bus'
import { isExtensionContextError, isExtensionContextValid } from '../core/extension-context'
import type { FloatPosition } from '../core/storage-contracts'
import { domainsMatch } from '../utils/url'

const CLS = {
  BTN: 'mp-ext-pt-float-btn',
  LOADING: 'mp-ext-pt-float-loading',
  LOADING_ACTIVE: 'mp-ext-pt-float-loading-active',
  TIPS: 'mp-ext-pt-float-tips',
  DRAGGING: 'mp-ext-pt-float-dragging',
  EDGE_LEFT: 'mp-ext-pt-float-edge-left',
  EDGE_RIGHT: 'mp-ext-pt-float-edge-right',
  READY: 'mp-ext-pt-float-ready',
} as const

type FloatPos = FloatPosition

export interface InitPtFloatOptions {
  supported?: boolean
  initialPosition?: FloatPos | null
}

let ptFloatStopped = false
let cachedInitialPos: FloatPos | null = null

function stopPtFloat(): void {
  ptFloatStopped = true
  document.querySelector('.' + CLS.BTN)?.remove()
}

function runPtFloatTask(task: () => Promise<unknown>): void {
  if (ptFloatStopped || !isExtensionContextValid()) {
    stopPtFloat()
    return
  }
  void task().catch((error) => {
    if (isExtensionContextError(error)) stopPtFloat()
  })
}

async function loadFloatPosition(): Promise<FloatPos | null> {
  return cachedInitialPos
}

async function saveFloatPosition(position: FloatPos): Promise<void> {
  cachedInitialPos = position
  await sendMessage(MSG.PT_FLOAT_SAVE_POS, position)
}

function isTorrentDetailPage(): boolean {
  try {
    const url = location.href
    const detailPatterns = [
      '/details.php?id=',
      '/detail/',
      '/torrents.php?id=',
      '/torrents-details.php?id=',
      '/torrent/',
      '/torrents/',
      '/download/',
      '/view/',
      '?id=',
      '&id=',
      '?tid=',
      '&tid=',
      '?torrentid=',
      '&torrentid=',
    ]
    return detailPatterns.some((p) => url.includes(p))
  } catch {
    return false
  }
}

export interface PageTorrentMeta {
  title: string
  enclosure?: string
  description?: string
}

function extractPageTorrentId(pageUrl: string): string {
  try {
    const u = new URL(pageUrl)
    for (const key of ['torrentid', 'torrent_id', 'id', 'tid']) {
      const val = u.searchParams.get(key)?.trim()
      if (val) return val
    }
    const m = u.pathname.match(/(?:torrents?|details?|view)[/-](\d+)(?:[/?#.]|$)/i)
    return m?.[1] || ''
  } catch {
    return ''
  }
}

function extractPageTitleFromDoc(doc: Document, pageUrl: string): string {
  try {
    const pageTitle = doc.title
    if (pageTitle && pageTitle.trim() && !pageTitle.includes('404') && !pageTitle.includes('Not Found')) {
      const cleanTitle = pageTitle
        .replace(/\s*-\s*[^-]+$/, '')
        .replace(/\s*::\s*[^:]+$/, '')
        .replace(/\s*\|\s*[^|]+$/, '')
        .trim()
      if (cleanTitle && cleanTitle.length > 3) return cleanTitle
    }

    const titleSelectors = [
      'h1#top',
      'h1.title',
      'h1',
      '.torrent-title',
      '.detail-title',
      '.movie-title',
      '#title',
      '.content-title',
    ]
    for (const selector of titleSelectors) {
      const element = doc.querySelector(selector)
      if (element?.textContent) {
        const title = element.textContent.trim()
        if (title && title.length > 3) return title
      }
    }

    const urlParams = new URLSearchParams(new URL(pageUrl).search)
    const titleParam = urlParams.get('title') || urlParams.get('name')
    if (titleParam) return decodeURIComponent(titleParam).trim()

    return pageTitle || '未知种子'
  } catch {
    return doc.title || '未知种子'
  }
}

function extractPageEnclosureFromDoc(doc: Document, pageUrl: string): string | undefined {
  let pageHost = ''
  try {
    pageHost = new URL(pageUrl).hostname
  } catch {
    return undefined
  }
  const targetId = extractPageTorrentId(pageUrl)
  const anchors = Array.from(doc.querySelectorAll('a[href]')) as HTMLAnchorElement[]

  let bestUrl = ''
  let bestScore = 0

  for (const anchor of anchors) {
    const rawHref = (anchor.getAttribute('href') || '').trim()
    if (!rawHref || rawHref.startsWith('#') || /^javascript:/i.test(rawHref)) continue

    if (/^magnet:\?xt=urn:btih:/i.test(rawHref)) {
      if (85 > bestScore) {
        bestScore = 85
        bestUrl = rawHref
      }
      continue
    }

    let resolved: URL
    try {
      resolved = new URL(rawHref, pageUrl)
    } catch {
      continue
    }
    if (!/^https?:$/i.test(resolved.protocol)) continue
    if (pageHost && !domainsMatch(resolved.hostname, pageHost)) continue

    const pathLower = resolved.pathname.toLowerCase()
    const searchLower = resolved.search.toLowerCase()
    if (
      /(?:subtitles?|downloadsubs|subs\.php|viewnfo|filelist|bookmark|thanks|comment|report|upload)/i.test(
        pathLower,
      )
    ) {
      continue
    }
    if (resolved.searchParams.get('type')?.toLowerCase() === 'zip') continue

    const isDownloadPhp = /(?:^|\/)(?:download|dl)\.php$/i.test(pathLower)
    const isTorrentDownloadPath = /(?:\/torrents?\/download\/|\/download\/\d+)/i.test(pathLower)
    const isActionDownload =
      resolved.searchParams.get('action')?.toLowerCase() === 'download'
    const isDotTorrent = /\.torrent$/i.test(pathLower)

    if (!isDownloadPhp && !isTorrentDownloadPath && !isActionDownload && !isDotTorrent) {
      continue
    }

    const linkId = extractPageTorrentId(resolved.toString())
    // 页面存在目标种子 ID 且候选链接显式指向其他种子 ID 时跳过，避免误选侧栏推荐种子
    if (targetId && linkId && linkId !== targetId) continue

    let score = 50
    if (targetId && linkId === targetId) score += 40
    if (isDownloadPhp || isTorrentDownloadPath || isActionDownload) score += 15
    if (/(?:passkey|downhash|sign|token|authkey)=/i.test(searchLower)) score += 15
    const text = `${anchor.textContent || ''} ${anchor.title || ''}`
    if (/(?:下载种子|種子下載|download\s*torrent|\.torrent)/i.test(text)) score += 10

    if (score > bestScore) {
      bestScore = score
      bestUrl = resolved.toString()
    }
  }

  return bestUrl || undefined
}

function extractPageSubtitleFromDoc(doc: Document): string | undefined {
  const rows = Array.from(doc.querySelectorAll('tr'))
  for (const row of rows) {
    const cells = row.querySelectorAll('td, th')
    if (cells.length < 2) continue
    const label = (cells[0].textContent || '').replace(/\s+/g, ' ').trim()
    if (/^(?:副标题|副標題|small\s*description|subtitle)$/i.test(label)) {
      const value = (cells[1].textContent || '').replace(/\s+/g, ' ').trim()
      if (value) return value.slice(0, 200)
    }
  }
  return undefined
}

export function extractPageTorrentMeta(
  doc: Document = document,
  pageUrl: string = location.href,
): PageTorrentMeta {
  return {
    title: extractPageTitleFromDoc(doc, pageUrl),
    enclosure: extractPageEnclosureFromDoc(doc, pageUrl),
    description: extractPageSubtitleFromDoc(doc),
  }
}

function injectStyle(): void {
  const id = 'mp-ext-pt-float-style'
  if (document.getElementById(id)) return
  const style = document.createElement('style')
  style.id = id
  style.textContent = `
.${CLS.BTN} {
  position: fixed !important;
  top: 40%;
  right: 12px;
  width: 46px !important;
  height: 46px !important;
  padding: 0 !important;
  background: linear-gradient(180deg, rgba(139, 92, 246, 0.75) 0%, rgba(109, 40, 217, 0.85) 100%) !important;
  backdrop-filter: blur(8px) !important;
  -webkit-backdrop-filter: blur(8px) !important;
  color: #fff !important;
  border: none !important;
  border-radius: 50% !important;
  cursor: pointer !important;
  z-index: 10000000 !important;
  opacity: .75 !important;
  box-shadow: 0 4px 12px rgba(109, 40, 217, 0.25) !important;
  display: flex !important;
  align-items: center !important;
  justify-content: center !important;
  transition: opacity .2s ease, border-radius .2s ease, background .2s ease, box-shadow .2s ease !important;
}
.${CLS.BTN} img {
  width: 21px !important;
  height: 21px !important;
  display: block !important;
  filter: brightness(0) invert(1) !important;
}
.${CLS.BTN}.${CLS.READY} {
  transition: top .25s cubic-bezier(0.25, 0.8, 0.25, 1), left .25s cubic-bezier(0.25, 0.8, 0.25, 1), right .25s cubic-bezier(0.25, 0.8, 0.25, 1), opacity .2s ease, border-radius .2s ease, background .2s ease, box-shadow .2s ease !important;
}
.${CLS.BTN}:hover {
  opacity: 1 !important;
  background: linear-gradient(180deg, rgba(139, 92, 246, 0.9) 0%, rgba(109, 40, 217, 0.95) 100%) !important;
  box-shadow: 0 6px 16px rgba(109, 40, 217, 0.35) !important;
}
.${CLS.DRAGGING} {
  transition: none !important;
  opacity: .8 !important;
  background: linear-gradient(180deg, rgba(139, 92, 246, 0.65) 0%, rgba(109, 40, 217, 0.75) 100%) !important;
}
.${CLS.DRAGGING}:hover {
  opacity: .8 !important;
}
.${CLS.EDGE_RIGHT} {
  border-radius: 23px 0 0 23px !important;
}
.${CLS.EDGE_LEFT} {
  border-radius: 0 23px 23px 0 !important;
}
.${CLS.LOADING} {
  height: 18px !important;
  width: 18px !important;
  border-radius: 50% !important;
  border: 2px solid rgba(255, 255, 255, 0.3) !important;
  border-top: 2px solid #ffffff !important;
  animation: mp-ext-pt-float-spin 0.8s linear infinite !important;
  display: none !important;
  box-sizing: border-box !important;
}
.${CLS.LOADING_ACTIVE} .${CLS.LOADING} {
  display: block !important;
}
.${CLS.LOADING_ACTIVE} img {
  display: none !important;
}
@keyframes mp-ext-pt-float-spin {
  0% { transform: rotate(0deg); }
  100% { transform: rotate(360deg); }
}
.${CLS.TIPS} {
  display: none !important;
  position: absolute !important;
  left: -142px !important;
  top: 50% !important;
  transform: translateY(-50%) !important;
  padding: 6px 12px !important;
  font-size: 12px !important;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif !important;
  border-radius: 6px !important;
  color: #fff !important;
  background: rgba(15, 23, 42, 0.95) !important;
  backdrop-filter: blur(4px) !important;
  -webkit-backdrop-filter: blur(4px) !important;
  border: 1px solid rgba(255, 255, 255, 0.1) !important;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15) !important;
  white-space: nowrap !important;
  z-index: 2147483646 !important;
  pointer-events: none !important;
}
.${CLS.TIPS}::after {
  content: '';
  position: absolute;
  right: -5px;
  top: 50%;
  transform: translateY(-50%);
  width: 0;
  height: 0;
  border-top: 5px solid transparent;
  border-bottom: 5px solid transparent;
  border-left: 5px solid rgba(15, 23, 42, 0.95);
}
.${CLS.BTN}:hover .${CLS.TIPS} {
  display: block !important;
}
.${CLS.LOADING_ACTIVE} .${CLS.TIPS} {
  left: -158px !important;
  display: block !important;
}
.${CLS.EDGE_LEFT} .${CLS.TIPS} {
  left: auto !important;
  right: -142px !important;
}
.${CLS.EDGE_LEFT}.${CLS.LOADING_ACTIVE} .${CLS.TIPS} {
  right: -158px !important;
}
.${CLS.EDGE_LEFT} .${CLS.TIPS}::after {
  right: auto;
  left: -5px;
  border-left: none;
  border-right: 5px solid rgba(15, 23, 42, 0.95);
}
`
  document.head.appendChild(style)
}

function savePos(pos: FloatPos): void {
  runPtFloatTask(() => saveFloatPosition(pos))
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n))
}

async function applyStoredPos(btn: HTMLElement): Promise<void> {
  try {
    const stored = await loadFloatPosition()
    if (stored && typeof stored.top === 'number') {
      btn.style.top = stored.top + 'px'
      if (typeof stored.left === 'number') {
        btn.style.left = stored.left + 'px'
        btn.style.right = 'auto'
        if ((stored.left ?? 1) <= 0) btn.classList.add(CLS.EDGE_LEFT)
      }
      if (typeof stored.right === 'number') {
        btn.style.right = stored.right + 'px'
        btn.style.left = 'auto'
        if ((stored.right ?? 1) <= 0) btn.classList.add(CLS.EDGE_RIGHT)
      }
    } else {
      btn.style.right = '0px'
      btn.classList.add(CLS.EDGE_RIGHT)
    }
  } catch {
    btn.style.right = '0px'
    btn.classList.add(CLS.EDGE_RIGHT)
  } finally {
    document.body.appendChild(btn)
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        btn.classList.add(CLS.READY)
      })
    })
  }
}

function createButton(): void {
  if (document.querySelector('.' + CLS.BTN)) return

  const btn = document.createElement('button')
  btn.className = CLS.BTN
  btn.type = 'button'

  const img = document.createElement('img')
  img.width = 24
  img.height = 24
  img.alt = ''
  try {
    // 浮窗资源必须列入 Manifest 的 web_accessible_resources。
    img.src = chrome.runtime.getURL('icons/icon.png')
  } catch {
    try {
      img.src = chrome.runtime.getURL('icons/icon-48.png')
    } catch {
      img.src = ''
    }
  }
  btn.appendChild(img)

  const loading = document.createElement('div')
  loading.className = CLS.LOADING
  btn.appendChild(loading)

  const tips = document.createElement('div')
  tips.className = CLS.TIPS
  tips.textContent = 'MoviePilot推送下载'
  btn.appendChild(tips)

  let moved = false
  let dragging = false
  let startX = 0
  let startY = 0
  let startTop = 0
  let startLeft = 0

  btn.addEventListener('click', () => {
    if (dragging || moved) {
      moved = false
      return
    }
    btn.disabled = true
    btn.classList.add(CLS.LOADING_ACTIVE)
    tips.textContent = '正在打开下载...'

    const meta = extractPageTorrentMeta()
    runPtFloatTask(async () => {
      try {
        const result = await sendMessage<{ success?: boolean; error?: string }>(MSG.PT_OPEN_DOWNLOAD, {
          url: location.href,
          title: meta.title,
          enclosure: meta.enclosure,
          description: meta.description,
        })
        if (result?.success === false) console.warn('[MP] 打开下载面板失败', result.error)
      } finally {
        if (btn.isConnected) {
          btn.disabled = false
          btn.classList.remove(CLS.LOADING_ACTIVE)
          tips.textContent = 'MoviePilot推送下载'
        }
      }
    })
  })

  runPtFloatTask(() => applyStoredPos(btn))

  btn.addEventListener('mousedown', (ev) => {
    dragging = true
    moved = false
    btn.classList.add(CLS.DRAGGING)
    btn.classList.remove(CLS.EDGE_LEFT, CLS.EDGE_RIGHT)
    startX = ev.clientX
    startY = ev.clientY
    const rect = btn.getBoundingClientRect()
    startTop = rect.top
    startLeft = rect.left
    btn.style.left = rect.left + 'px'
    btn.style.top = rect.top + 'px'
    btn.style.right = 'auto'
    ev.preventDefault()
  })

  window.addEventListener('mousemove', (ev) => {
    if (!dragging) return
    const dx = ev.clientX - startX
    const dy = ev.clientY - startY
    if (!moved && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) moved = true
    const vw = window.innerWidth
    const vh = window.innerHeight
    const newLeft = clamp(startLeft + dx, 4, vw - 50)
    const newTop = clamp(startTop + dy, 4, vh - 50)
    btn.style.left = newLeft + 'px'
    btn.style.top = newTop + 'px'
  })

  window.addEventListener('mouseup', () => {
    if (!dragging) return
    dragging = false
    btn.classList.remove(CLS.DRAGGING)
    const rect = btn.getBoundingClientRect()
    const vw = window.innerWidth
    const centerX = rect.left + rect.width / 2
    const snapRight = centerX > vw / 2
    btn.style.top = clamp(rect.top, 4, window.innerHeight - rect.height - 4) + 'px'
    if (snapRight) {
      const right = 0
      btn.style.right = right + 'px'
      btn.style.left = 'auto'
      btn.classList.remove(CLS.EDGE_LEFT)
      btn.classList.add(CLS.EDGE_RIGHT)
      savePos({ top: parseFloat(btn.style.top), right })
    } else {
      const left = 0
      btn.style.left = left + 'px'
      btn.style.right = 'auto'
      btn.classList.remove(CLS.EDGE_RIGHT)
      btn.classList.add(CLS.EDGE_LEFT)
      savePos({ top: parseFloat(btn.style.top), left })
    }
  })
}

async function init(options?: InitPtFloatOptions): Promise<void> {
  if (ptFloatStopped || !isExtensionContextValid()) {
    stopPtFloat()
    return
  }
  if (options?.supported === false) return
  if (!isTorrentDetailPage()) return
  if (options?.initialPosition !== undefined) {
    cachedInitialPos = options.initialPosition
  }
  injectStyle()
  createButton()
}

export function initPtFloat(options?: InitPtFloatOptions): void {
  if (window.self !== window.top) return
  if (document.body) {
    runPtFloatTask(() => init(options))
    return
  }
  const observer = new MutationObserver((_, obs) => {
    if (document.body) {
      obs.disconnect()
      runPtFloatTask(() => init(options))
    }
  })
  observer.observe(document.documentElement, { childList: true, subtree: true })
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      observer.disconnect()
      runPtFloatTask(() => init(options))
    },
    { once: true },
  )
}
