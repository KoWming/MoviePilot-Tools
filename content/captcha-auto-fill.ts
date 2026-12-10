// 验证码 + TOTP 自动填充（content script）
// 自动检测并填充 TOTP 和图片验证码，支持识别提示与结果纠正。
import { MSG, sendMessage } from '../core/bus'
import type { EffectiveBlacklistPolicy } from '../core/blacklist'
import type { WebEmbedFeaturesConfig } from '../core/web-embed-features'
import {
  detectCaptchaCandidate,
  elementMatchesCaptchaKeywords,
  findTotpTarget,
  getCaptchaImageSrc,
  getInputOwnText,
  isExcludedCaptchaImage,
  isExcludedCaptchaInput,
  isImageCaptchaSemanticText,
  isLikelyCaptchaImage,
  isSearchLikeInput,
  isTotpSemanticText,
  isTotpTargetInput,
  isUnlikelyCaptchaGeometry,
  isVisibleElement,
  SEARCH_LIKE_KEYWORDS_REGEX,
  srcContainsCaptchaKeywords,
  type DetectedCaptchaCandidate,
  type TotpTarget,
} from './auto-fill-matcher'
import {
  CaptchaImagePendingError,
  captureCaptchaImage,
  isCaptchaImageReady,
} from './captcha-image'

export { isImageCaptchaSemanticText, isTotpSemanticText, SEARCH_LIKE_KEYWORDS_REGEX }

const TAG = '[MP TOTP/Captcha]'

// 两步验证自动填充
// 已匹配站点后，等待输入框出现的轮询超时次数
const TOTP_INPUT_MAX_ATTEMPTS = 5
// DOM 变化防抖，避免每次 mutation 全量扫描
const TOTP_DOM_DEBOUNCE_MS = 350
// 等待输入框的备用轮询间隔（主路径靠 mutation / focus）
const TOTP_INPUT_POLL_MS = 1200

type TotpProcessResult = 'filled' | 'wait_input' | 'stop' | 'busy'

let totpFilled = false
let isTotpProcessing = false
// 已匹配站点但尚未找到输入框时的轮询计数
let totpInputWaitCount = 0
let totpFillTimer: ReturnType<typeof setInterval> | null = null
let totpObserver: MutationObserver | null = null
let totpDomDebounce: ReturnType<typeof setTimeout> | null = null
let totpUrlListenerBound = false
let totpFocusListenerBound = false
let totpWakeupListenerBound = false
let totpStopped = false

// 缓存后台下发的站点匹配态与黑名单策略，不在内容脚本持有任何 TOTP 密钥
let cachedMatchedSiteName: string | null | undefined = undefined // undefined = 未判定
let cachedBlacklistPolicy: EffectiveBlacklistPolicy | null = null
let cachedTheme = 'auto'
let loggedNoMatch = false
let loggedWaitInput = false

function log(...args: unknown[]): void {
  console.log(TAG, ...args)
}

export interface InitCaptchaAutoFillOptions {
  config?: WebEmbedFeaturesConfig
  blacklistPolicy?: EffectiveBlacklistPolicy
  theme?: string
  totpMatch?: {
    matched: boolean
    siteName?: string
  }
}

interface RemoteBootstrapLite {
  config: WebEmbedFeaturesConfig
  blacklistPolicy: EffectiveBlacklistPolicy
  theme: string
  totpMatch: {
    matched: boolean
    siteName?: string
  }
}

export function initCaptchaAutoFill(options?: InitCaptchaAutoFillOptions): void {
  void bootstrap(options)
}

async function fetchBootstrapFromBackground(): Promise<RemoteBootstrapLite | null> {
  try {
    return await sendMessage<RemoteBootstrapLite>(MSG.CONTENT_BOOTSTRAP, { url: location.href })
  } catch {
    return null
  }
}

async function bootstrap(options?: InitCaptchaAutoFillOptions): Promise<void> {
  let cfg = options?.config
  if (options?.blacklistPolicy) cachedBlacklistPolicy = options.blacklistPolicy
  if (options?.theme) cachedTheme = options.theme
  if (options?.totpMatch) {
    cachedMatchedSiteName = options.totpMatch.matched ? options.totpMatch.siteName || location.hostname : null
  }

  if (!cfg || !cachedBlacklistPolicy) {
    const remote = await fetchBootstrapFromBackground()
    if (!remote) return
    cfg = remote.config
    cachedBlacklistPolicy = remote.blacklistPolicy
    cachedTheme = remote.theme
    cachedMatchedSiteName = remote.totpMatch.matched ? remote.totpMatch.siteName || location.hostname : null
  }

  log('WEB 嵌入配置', {
    siteScopeMode: cfg.siteScopeMode,
    totpAutoFillEnabled: cfg.totpAutoFillEnabled,
    captchaAutoFillEnabled: cfg.captchaAutoFillEnabled,
  })
  if (cfg.totpAutoFillEnabled) {
    if (await isTotpBlockedForHost()) {
      log('当前站点已开启两步验证黑名单拦截，跳过两步验证监听')
    } else {
      await kickoffTotpAutoFill()
    }
  }
  if (cfg.captchaAutoFillEnabled) {
    if (await isCaptchaBlockedForHost()) {
      log('当前站点 captcha 黑名单，跳过图片验证码自动识别')
      return
    }
    startCaptchaAutoFill(cfg.captchaOfflineOcrEnabled)
  }
}

async function getHostBlacklistPolicy(): Promise<EffectiveBlacklistPolicy> {
  if (cachedBlacklistPolicy) return cachedBlacklistPolicy
  const remote = await fetchBootstrapFromBackground()
  if (remote) {
    cachedBlacklistPolicy = remote.blacklistPolicy
    cachedTheme = remote.theme
    if (cachedMatchedSiteName === undefined) {
      cachedMatchedSiteName = remote.totpMatch.matched ? remote.totpMatch.siteName || location.hostname : null
    }
    return cachedBlacklistPolicy
  }
  cachedBlacklistPolicy = {
    matched: false,
    entries: [],
    blockLoginFill: false,
    blockCaptchaFill: false,
    blockTotpFill: false,
    blockCredentialSavePrompt: false,
  }
  return cachedBlacklistPolicy
}

async function isCaptchaBlockedForHost(): Promise<boolean> {
  return (await getHostBlacklistPolicy()).blockCaptchaFill
}

async function isTotpBlockedForHost(): Promise<boolean> {
  return (await getHostBlacklistPolicy()).blockTotpFill
}

// 首次启动：无站点/无匹配则停；仅「等输入框」时挂轻量监听
async function kickoffTotpAutoFill(): Promise<void> {
  if (await isTotpBlockedForHost()) return
  // SPA 路由变化监听（仅未拉黑站点挂载）
  setupTotpUrlChangeListener()
  const result = await processTotp()
  if (result === 'filled' || result === 'stop') return
  // wait_input：输入框可能后出，再挂轻量监听
  setupTotpFocusListener()
  setupTotpStepWakeupListener()
  setupTotpDomObserver()
  startTotpInputPolling()
}

function startTotpInputPolling(): void {
  if (totpFillTimer || totpFilled || totpStopped) return
  totpFillTimer = setInterval(() => {
    if (totpFilled || totpStopped) {
      stopTotpAutoFill()
      return
    }
    void scheduleTotpAttempt('poll')
  }, TOTP_INPUT_POLL_MS)
}

// 停止重试监听（保留 URL 监听，便于 SPA 换页后再判定）
function stopTotpAutoFill(): void {
  totpStopped = true
  if (totpFillTimer) {
    clearInterval(totpFillTimer)
    totpFillTimer = null
  }
  if (totpDomDebounce) {
    clearTimeout(totpDomDebounce)
    totpDomDebounce = null
  }
  if (totpObserver) {
    totpObserver.disconnect()
    totpObserver = null
  }
}

function clearTotpTimersOnly(): void {
  if (totpFillTimer) {
    clearInterval(totpFillTimer)
    totpFillTimer = null
  }
  if (totpDomDebounce) {
    clearTimeout(totpDomDebounce)
    totpDomDebounce = null
  }
  if (totpObserver) {
    totpObserver.disconnect()
    totpObserver = null
  }
}

function resetTotpAutoFill(): void {
  if (totpFilled && !/login|signin|sign-in|auth|mfa|2fa|totp|verify/i.test(location.href)) return
  // URL 变化：清空匹配缓存与停止态，重新向后台确认当前页面状态
  totpFilled = false
  totpInputWaitCount = 0
  totpStopped = false
  cachedMatchedSiteName = undefined
  cachedBlacklistPolicy = null
  loggedNoMatch = false
  loggedWaitInput = false
  clearTotpTimersOnly()
  void kickoffTotpAutoFill()
}

function scheduleTotpAttempt(reason: 'poll' | 'dom' | 'focus'): void {
  if (totpFilled || totpStopped || isTotpProcessing) return
  void (async () => {
    const result = await processTotp()
    // 仅 poll 计入超时；DOM/focus 不耗尽次数，避免页面抖动提前停
    if (result === 'wait_input' && reason === 'poll') {
      totpInputWaitCount += 1
      if (totpInputWaitCount >= TOTP_INPUT_MAX_ATTEMPTS) {
        log('等待两步验证输入框超时，停止检测')
        stopTotpAutoFill()
      }
    }
  })()
}

async function processTotp(): Promise<TotpProcessResult> {
  if (totpFilled || totpStopped) return 'stop'
  if (isTotpProcessing) return 'busy'

  isTotpProcessing = true
  try {
    if (await isTotpBlockedForHost()) {
      log('当前站点已开启两步验证黑名单拦截，跳过两步验证码自动填充')
      stopTotpAutoFill()
      return 'stop'
    }

    if (cachedMatchedSiteName === undefined) {
      const remote = await fetchBootstrapFromBackground()
      cachedMatchedSiteName = remote?.totpMatch.matched
        ? remote.totpMatch.siteName || location.hostname
        : null
    }
    const siteName = cachedMatchedSiteName
    if (!siteName) {
      if (!loggedNoMatch) {
        loggedNoMatch = true
      }
      stopTotpAutoFill()
      return 'stop'
    }

    const target = findTotpTarget()
    if (!target) {
      if (!loggedWaitInput) {
        log('已匹配站点，等待两步验证输入框出现')
        loggedWaitInput = true
      }
      return 'wait_input'
    }

    if (!Array.isArray(target) && target.value && target.value.trim()) {
      const existing = target.value.trim()
      if (/^\d{6}(\d{2})?$/.test(existing)) {
        log('两步验证输入框已有有效验证码，停止自动填充')
        totpFilled = true
        stopTotpAutoFill()
        return 'stop'
      }
      log('两步验证候选框已有非空内容，跳过自动覆盖')
      return 'wait_input'
    }
    if (Array.isArray(target)) {
      const joined = target.map((i) => (i.value || '').trim()).join('')
      if (/^\d{6}$/.test(joined)) {
        totpFilled = true
        stopTotpAutoFill()
        return 'stop'
      }
      if (joined.length > 0) {
        return 'wait_input'
      }
    }

    const generated = await sendMessage<{ code?: string; siteName?: string } | null>(
      MSG.TOTP_GENERATE_FOR_TAB,
      { url: location.href },
    )
    const code = (generated?.code || '').trim()
    if (!code) {
      stopTotpAutoFill()
      return 'stop'
    }
    fillTotpTarget(target, code)
    totpFilled = true
    stopTotpAutoFill()
    log('两步验证码已自动填充')
    return 'filled'
  } catch (error) {
    log('两步验证码填充失败:', error)
    return 'wait_input'
  } finally {
    isTotpProcessing = false
  }
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  if (setter) setter.call(input, value)
  else input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

function fillTotpTarget(target: TotpTarget, code: string): void {
  if (Array.isArray(target)) {
    target.forEach((input, index) => {
      setInputValue(input, code[index] || '')
      input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: code[index] || '' }))
    })
    target[target.length - 1]?.focus()
    return
  }
  setInputValue(target, code)
  target.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }))
}

function setupTotpFocusListener(): void {
  if (totpFocusListenerBound) return
  totpFocusListenerBound = true
  document.addEventListener(
    'focus',
    (event) => {
      if (totpFilled || isTotpProcessing) return
      // 未匹配到站点则不再响应 focus
      if (cachedMatchedSiteName === null) return
      const input = event.target as HTMLInputElement | null
      if (!input || input.tagName !== 'INPUT') return
      if (!isTotpTargetInput(input)) return
      if (totpStopped) {
        totpStopped = false
        totpInputWaitCount = 0
      }
      if (input.value && input.value.trim()) {
        scheduleTotpAttempt('focus')
        return
      }
      setTimeout(() => scheduleTotpAttempt('focus'), 80)
    },
    true,
  )
}

/** 分步登录（提交账号密码后同路由动态挂载 OTP 视图）唤醒监听 */
function setupTotpStepWakeupListener(): void {
  if (totpWakeupListenerBound) return
  totpWakeupListenerBound = true
  const wakeUp = () => {
    if (totpFilled || !cachedMatchedSiteName) return
    totpStopped = false
    totpInputWaitCount = 0
    setupTotpDomObserver()
    startTotpInputPolling()
    setTimeout(() => scheduleTotpAttempt('dom'), 350)
  }
  document.addEventListener('submit', wakeUp, true)
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Enter') return
      const target = e.target as HTMLInputElement | null
      if (!target || target.tagName !== 'INPUT') return
      if (isSearchLikeInput(target)) return
      wakeUp()
    },
    true,
  )
  document.addEventListener(
    'click',
    (e) => {
      const el = (e.target as HTMLElement | null)?.closest(
        'button[type="submit"], input[type="submit"], button',
      ) as HTMLElement | null
      if (!el) return
      const text = (el.textContent || (el as HTMLInputElement).value || '').trim()
      if (
        el.matches('button[type="submit"], input[type="submit"]') ||
        /登\s*录|登\s*陆|下一步|继\s*续|login|sign\s*in|continue|next/i.test(text)
      ) {
        wakeUp()
      }
    },
    true,
  )
}

function setupTotpUrlChangeListener(): void {
  if (totpUrlListenerBound) return
  totpUrlListenerBound = true
  let currentUrl = location.href
  const onUrlChange = () => {
    if (totpFilled) return
    setTimeout(() => resetTotpAutoFill(), 600)
  }
  // URL 观察与输入框 DOM 观察分开（URL 变化较少）
  new MutationObserver(() => {
    if (location.href === currentUrl) return
    currentUrl = location.href
    onUrlChange()
  }).observe(document.documentElement, { childList: true, subtree: true })
  window.addEventListener('popstate', onUrlChange)
  window.addEventListener('hashchange', onUrlChange)
}

function setupTotpDomObserver(): void {
  if (totpObserver) return
  totpObserver = new MutationObserver((mutations) => {
    if (totpFilled || totpStopped || isTotpProcessing) return
    // 仅新增节点时触发，忽略属性抖动
    const hasAdded = mutations.some((m) => m.addedNodes && m.addedNodes.length > 0)
    if (!hasAdded) return
    if (totpDomDebounce) clearTimeout(totpDomDebounce)
    totpDomDebounce = setTimeout(() => {
      totpDomDebounce = null
      scheduleTotpAttempt('dom')
    }, TOTP_DOM_DEBOUNCE_MS)
  })
  totpObserver.observe(document.documentElement, { childList: true, subtree: true })
}

// 图片验证码检测、识别与结果交互

// 同一候选连续识别失败上限，防止 observer 死循环刷日志/Toast
const MAX_CAPTCHA_FAILS_PER_KEY = 2

let captchaFilled = false
let captchaProcessing = false
let captchaOfflinePreferred = false
let captchaObserver: MutationObserver | null = null
let captchaDebounce: ReturnType<typeof setTimeout> | null = null
let captchaImageLoadListenerBound = false
let lastCaptchaImageSrc = ''
let lastCaptchaInputSelector = ''
// 扩展重载/卸载后停止，避免 Extension context invalidated 刷屏
let captchaStopped = false
// 候选失败指纹 → 次数（勿用完整 data: URL 当 key）
const captchaFailCounts = new Map<string, number>()

function isExtensionContextValid(): boolean {
  try {
    return typeof chrome !== 'undefined' && !!chrome.runtime?.id
  } catch {
    return false
  }
}

function stopCaptchaAutoFill(reason: string): void {
  captchaStopped = true
  captchaProcessing = false
  if (captchaDebounce) {
    clearTimeout(captchaDebounce)
    captchaDebounce = null
  }
  if (captchaObserver) {
    try {
      captchaObserver.disconnect()
    } catch {
      /* Observer 所属页面上下文已销毁时无需重复断开。 */
    }
    captchaObserver = null
  }
  try {
    log('已停止图片验证码自动识别', reason)
  } catch {
    /* 扩展失效时 console 仍可用 */
  }
}

function isExtensionContextError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error || '')
  return /extension context invalidated|receiving end does not exist|message port closed|context invalidated/i.test(
    msg,
  )
}

// 失败计数 key：优先 DOM 指纹，避免 data: 超长 base64
function captchaCandidateKey(image: HTMLImageElement, imageSrc: string, input?: HTMLInputElement | null): string {
  try {
    const imgSel = getElementSelector(image)
    const inSel = input ? getElementSelector(input) : ''
    return `${imgSel}::${inSel}`
  } catch {
    if (imageSrc.startsWith('data:')) return `data:${imageSrc.slice(0, 48)}`
    return imageSrc.slice(0, 120)
  }
}

function startCaptchaAutoFill(offlinePreferred: boolean): void {
  captchaOfflinePreferred = offlinePreferred
  captchaStopped = false
  log('启动图片验证码自动识别', { offlinePreferred })
  const run = () => {
    void processCaptcha()
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(run, 400), { once: true })
  } else {
    setTimeout(run, 400)
  }
  setupCaptchaObserver()
  setupCaptchaImageLoadListener()
}

function setupCaptchaImageLoadListener(): void {
  if (captchaImageLoadListenerBound) return
  captchaImageLoadListenerBound = true
  document.addEventListener(
    'load',
    (event) => {
      if (captchaStopped || captchaFilled || captchaProcessing) return
      const image = event.target
      if (!(image instanceof HTMLImageElement)) return
      const parentMatches = Boolean(
        image.parentElement && elementMatchesCaptchaKeywords(image.parentElement),
      )
      if (
        !elementMatchesCaptchaKeywords(image) &&
        !srcContainsCaptchaKeywords(image) &&
        !parentMatches
      ) {
        return
      }
      setTimeout(() => void processCaptcha(), 0)
    },
    true,
  )
}

function setupCaptchaObserver(): void {
  if (captchaObserver || captchaStopped) return
  captchaObserver = new MutationObserver((mutations) => {
    if (captchaStopped || !isExtensionContextValid()) {
      stopCaptchaAutoFill('extension context invalid')
      return
    }
    // 忽略自身 Toast / 纠错弹层引起的 DOM 抖动
    const isSelfUi = (n: Node) =>
      n instanceof HTMLElement &&
      (n.id === 'mp-captcha-toast-host' ||
        n.id === 'mp-captcha-correct-host' ||
        n.id === 'mp-captcha-toast' ||
        n.id === 'mp-captcha-correct' ||
        !!n.closest?.(
          '#mp-captcha-toast-host, #mp-captcha-correct-host, #mp-captcha-toast, #mp-captcha-correct',
        ))
    if (
      mutations.some(
        (m) =>
          Array.from(m.addedNodes).some(isSelfUi) || Array.from(m.removedNodes).some(isSelfUi),
      )
    ) {
      return
    }
    resetCaptchaFilledIfTargetGone()
    if (captchaFilled || captchaProcessing) return
    if (captchaDebounce) clearTimeout(captchaDebounce)
    captchaDebounce = setTimeout(() => {
      captchaDebounce = null
      void processCaptcha()
    }, 300)
  })
  captchaObserver.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['src', 'class', 'style'],
  })
}

function getElementSelector(element: Element): string {
  if (element.id) return `#${CSS.escape(element.id)}`
  const name = element.getAttribute('name')
  if (name) return `${element.tagName.toLowerCase()}[name="${CSS.escape(name)}"]`
  const parent = element.parentElement
  if (!parent) return element.tagName.toLowerCase()
  const sameTag = Array.from(parent.children).filter((child) => child.tagName === element.tagName)
  const index = sameTag.indexOf(element) + 1
  return `${getElementSelector(parent)} > ${element.tagName.toLowerCase()}:nth-of-type(${index})`
}

function detectCaptchaElements(): DetectedCaptchaCandidate | null {
  const best = detectCaptchaCandidate({
    requireEmptyInput: true,
    isBlockedCandidate: (image, imageSrc, input) => {
      const key = captchaCandidateKey(image, imageSrc, input)
      return (captchaFailCounts.get(key) || 0) >= MAX_CAPTCHA_FAILS_PER_KEY
    },
  })
  if (best) {
    log('找到验证码候选', {
      image: getElementSelector(best.image),
      input: getElementSelector(best.input),
      confidence: best.confidence,
    })
  }
  return best
}

function removeCaptchaUi(
  ids: string[] = ['mp-captcha-toast-host', 'mp-captcha-correct-host', 'mp-captcha-toast', 'mp-captcha-correct'],
): void {
  for (const id of ids) document.getElementById(id)?.remove()
}

// 验证码提示与纠错界面
type CaptchaToastAction = { label: string; onClick: () => void }

interface CaptchaToastOptions {
  title: string
  message?: string
  type?: 'success' | 'error'
  code?: string
  raw?: string
  source?: string
  actions?: CaptchaToastAction[]
  durationMs?: number
}

function getBrandLogoUrl(): string {
  try {
    return chrome.runtime.getURL('icons/icon-32.png')
  } catch {
    return ''
  }
}

async function isCaptchaDarkMode(): Promise<boolean> {
  try {
    if (cachedTheme === 'dark') return true
    if (cachedTheme === 'light') return false
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  } catch {
    return false
  }
}

function showCaptchaToast(
  title: string,
  message?: string,
  type: 'success' | 'error' = 'success',
  actions?: CaptchaToastAction[],
): void {
  void showCaptchaToastEx({ title, message, type, actions })
}

// 识别提示使用 Shadow 卡片，支持右侧滑入、主题颜色和结果操作。
async function showCaptchaToastEx(opts: CaptchaToastOptions): Promise<void> {
  const type = opts.type ?? 'success'
  const isSuccess = type === 'success'
  const code = (opts.code || '').trim()
  const raw = (opts.raw || '').trim()
  const sourceText = (opts.source || '').trim()
  const durationMs = opts.durationMs ?? (opts.actions?.length ? 10000 : 4500)
  const dark = await isCaptchaDarkMode()

  removeCaptchaUi()

  // 按内容自适应宽度，避免固定 320 过宽/过窄
  const hasMeta = !!(code && ((raw && raw !== code) || sourceText))
  const hasAction = !!opts.actions?.length
  const hostWidth = code
    ? hasMeta || hasAction
      ? 300
      : 260
    : 280

  const host = document.createElement('div')
  host.id = 'mp-captcha-toast-host'
  host.style.cssText =
    `position:fixed!important;top:20px!important;right:-${hostWidth + 40}px!important;width:min(${hostWidth}px, calc(100vw - 24px))!important;z-index:99999999!important;transition:right .4s cubic-bezier(.175,.885,.32,1.275)!important;pointer-events:none!important;`
  document.body.appendChild(host)

  const shadow = host.attachShadow({ mode: 'closed' })
  const autoDismissTimer = window.setTimeout(() => dismiss(), durationMs)

  const card = document.createElement('div')
  card.style.cssText = [
    `background:${dark ? 'rgba(30,41,59,.98)' : 'rgba(255,255,255,.98)'}!important`,
    'backdrop-filter:blur(10px)!important',
    '-webkit-backdrop-filter:blur(10px)!important',
    'box-shadow:0 10px 25px rgba(0,0,0,.12)!important',
    `border:1px solid ${dark ? 'rgba(71,85,105,.6)' : 'rgba(226,232,240,.9)'}!important`,
    'border-radius:12px!important',
    'padding:10px 12px!important',
    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif!important',
    'width:100%!important',
    'position:relative!important',
    'box-sizing:border-box!important',
    'pointer-events:auto!important',
  ].join(';')

  const dismiss = () => {
    if (autoDismissTimer) window.clearTimeout(autoDismissTimer)
    host.style.setProperty('right', `-${hostWidth + 40}px`, 'important')
    window.setTimeout(() => host.remove(), 400)
  }

  // 右侧操作列放置关闭和纠正按钮，使用与卡片内容区连续的内边距。
  const rightColW = hasAction ? 40 : 20
  const padX = 12
  const padY = 10
  const rightCol = document.createElement('div')
  rightCol.style.cssText = [
    'position:absolute!important',
    `top:${padY}px!important`,
    `right:${padX}px!important`,
    `width:${rightColW}px!important`,
    `bottom:${padY}px!important`,
    'display:flex!important',
    'flex-direction:column!important',
    'align-items:flex-end!important',
    'justify-content:flex-start!important',
    'z-index:2!important',
    'pointer-events:none!important',
  ].join(';')

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.innerHTML = '&times;'
  closeBtn.style.cssText = [
    'pointer-events:auto!important',
    'flex:0 0 auto!important',
    'width:20px!important',
    'height:20px!important',
    'border:none!important',
    'background:transparent!important',
    'color:#94a3b8!important',
    'font-size:16px!important',
    'cursor:pointer!important',
    'padding:0!important',
    'line-height:20px!important',
    'text-align:right!important',
  ].join(';')
  closeBtn.onclick = () => dismiss()
  rightCol.appendChild(closeBtn)

  // 主体：左 logo | 中文字上下贴边；第二行底边与纠正按钮同高
  const body = document.createElement('div')
  body.style.cssText = [
    'display:flex!important',
    'align-items:stretch!important',
    'gap:10px!important',
    `padding-right:${rightColW + 4}px!important`,
    'min-width:0!important',
  ].join(';')

  const logoBox = document.createElement('div')
  logoBox.style.cssText = [
    'width:40px!important',
    'align-self:stretch!important',
    'min-height:40px!important',
    'border-radius:10px!important',
    'flex:0 0 auto!important',
    'display:flex!important',
    'align-items:center!important',
    'justify-content:center!important',
    `background:${dark ? 'rgba(51,65,85,.9)' : 'rgba(248,250,252,1)'}!important`,
    `border:1px solid ${dark ? 'rgba(71,85,105,.7)' : 'rgba(226,232,240,.95)'}!important`,
    'overflow:hidden!important',
  ].join(';')
  const logoUrl = getBrandLogoUrl()
  if (logoUrl) {
    const img = document.createElement('img')
    img.src = logoUrl
    img.alt = ''
    img.width = 24
    img.height = 24
    img.style.cssText =
      'width:24px!important;height:24px!important;object-fit:contain!important;display:block!important;'
    img.onerror = () => {
      img.remove()
      logoBox.textContent = 'MP'
      logoBox.style.cssText +=
        'font-size:11px!important;font-weight:800!important;color:#1677ff!important;'
    }
    logoBox.appendChild(img)
  } else {
    logoBox.textContent = 'MP'
    logoBox.style.cssText +=
      'font-size:11px!important;font-weight:800!important;color:#1677ff!important;'
  }
  body.appendChild(logoBox)

  const textCol = document.createElement('div')
  textCol.style.cssText =
    'flex:1 1 auto!important;min-width:0!important;display:flex!important;flex-direction:column!important;justify-content:space-between!important;gap:4px!important;align-self:stretch!important;'

  // 第 1 行：品牌 + 状态
  const line1 = document.createElement('div')
  line1.style.cssText =
    'display:flex!important;align-items:center!important;gap:8px!important;min-width:0!important;min-height:20px!important;line-height:1.25!important;'

  const brand = document.createElement('span')
  brand.textContent = 'MoviePilot Tools'
  brand.style.cssText = `font-size:12px!important;font-weight:700!important;color:${dark ? '#f1f5f9' : '#0f172a'}!important;line-height:1.25!important;flex:0 0 auto!important;white-space:nowrap!important;`
  line1.appendChild(brand)

  const status = document.createElement('span')
  status.textContent = code
    ? opts.title || '验证码已填充'
    : opts.title || (isSuccess ? '提示' : '识别失败')
  status.style.cssText = [
    'min-width:0!important',
    'flex:1 1 auto!important',
    'font-size:12px!important',
    'font-weight:600!important',
    'line-height:1.25!important',
    `color:${isSuccess ? (dark ? '#86efac' : '#16a34a') : dark ? '#fca5a5' : '#dc2626'}!important`,
    'white-space:nowrap!important',
    'overflow:hidden!important',
    'text-overflow:ellipsis!important',
  ].join(';')
  line1.appendChild(status)
  textCol.appendChild(line1)

  // 第 2 行：来源/识别码；高度 20 与纠正按钮齐平
  const line2 = document.createElement('div')
  line2.style.cssText =
    'display:flex!important;align-items:center!important;gap:6px!important;width:100%!important;min-width:0!important;height:20px!important;line-height:20px!important;overflow:hidden!important;'

  if (code) {
    if (sourceText) {
      const sourceEl = document.createElement('span')
      sourceEl.textContent = sourceText
      sourceEl.style.cssText = [
        'flex:0 0 auto!important',
        'font-size:12px!important',
        'font-weight:700!important',
        `color:${dark ? '#f1f5f9' : '#0f172a'}!important`,
        'line-height:1.25!important',
        'white-space:nowrap!important',
      ].join(';')
      line2.appendChild(sourceEl)
    }

    const codeTag = document.createElement('span')
    codeTag.textContent = code
    codeTag.style.cssText = [
      'display:inline-flex!important',
      'align-items:center!important',
      'flex:0 1 auto!important',
      'min-width:0!important',
      'max-width:100%!important',
      'box-sizing:border-box!important',
      'height:20px!important',
      'padding:0 6px!important',
      'border-radius:6px!important',
      'font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace!important',
      'font-size:11px!important',
      'font-weight:700!important',
      'letter-spacing:.06em!important',
      'line-height:1!important',
      `color:${isSuccess ? (dark ? '#86efac' : '#14532d') : dark ? '#fca5a5' : '#7f1d1d'}!important`,
      `background:${
        isSuccess
          ? dark
            ? 'rgba(22,163,74,.18)'
            : 'rgba(22,163,74,.1)'
          : dark
            ? 'rgba(220,38,38,.18)'
            : 'rgba(220,38,38,.1)'
      }!important`,
      `box-shadow:inset 0 0 0 1px ${
        isSuccess
          ? dark
            ? 'rgba(74,222,128,.35)'
            : 'rgba(22,163,74,.28)'
          : dark
            ? 'rgba(248,113,113,.35)'
            : 'rgba(220,38,38,.28)'
      }!important`,
      'overflow:hidden!important',
      'text-overflow:ellipsis!important',
      'white-space:nowrap!important',
    ].join(';')
    line2.appendChild(codeTag)

    if (raw && raw !== code) {
      const meta = document.createElement('span')
      meta.textContent = `原文 ${raw}`
      meta.style.cssText = [
        'min-width:0!important',
        'flex:1 1 auto!important',
        'font-size:11px!important',
        'font-weight:500!important',
        'line-height:1.25!important',
        `color:${dark ? '#94a3b8' : '#64748b'}!important`,
        'white-space:nowrap!important',
        'overflow:hidden!important',
        'text-overflow:ellipsis!important',
      ].join(';')
      line2.appendChild(meta)
    }
  } else {
    const msg = document.createElement('span')
    msg.textContent = (opts.message || '').trim() || (isSuccess ? '操作完成' : '请重试')
    msg.style.cssText = [
      'min-width:0!important',
      'flex:1 1 auto!important',
      'font-size:11px!important',
      'line-height:1.25!important',
      `color:${dark ? '#94a3b8' : '#64748b'}!important`,
      'white-space:nowrap!important',
      'overflow:hidden!important',
      'text-overflow:ellipsis!important',
    ].join(';')
    line2.appendChild(msg)
  }

  textCol.appendChild(line2)
  body.appendChild(textCol)

  if (opts.actions?.length) {
    const act = opts.actions[0]
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.textContent = act.label
    btn.style.cssText = [
      'pointer-events:auto!important',
      'flex:0 0 auto!important',
      'width:100%!important',
      'box-sizing:border-box!important',
      'height:20px!important',
      'margin-top:auto!important',
      'margin-bottom:0!important',
      'padding:0!important',
      `border:1px solid ${dark ? 'rgba(148,163,184,.3)' : '#e2e8f0'}!important`,
      'background:transparent!important',
      `color:${dark ? '#cbd5e1' : '#475569'}!important`,
      'border-radius:6px!important',
      'font-size:11px!important',
      'cursor:pointer!important',
      'font-weight:600!important',
      'white-space:nowrap!important',
      'line-height:18px!important',
      'text-align:center!important',
    ].join(';')
    btn.onclick = () => {
      act.onClick()
    }
    rightCol.appendChild(btn)
  }

  card.appendChild(body)
  card.appendChild(rightCol)
  shadow.appendChild(card)
  window.setTimeout(() => {
    host.style.setProperty('right', '20px', 'important')
  }, 50)

}

// 就地纠正弹层使用独立 Shadow 卡片，避免污染宿主页面样式。
async function openCaptchaCorrectDialog(opts: {
  raw: string
  filled: string
  input: HTMLInputElement
  sourceLabel: string
}): Promise<void> {
  removeCaptchaUi()
  const dark = await isCaptchaDarkMode()

  const host = document.createElement('div')
  host.id = 'mp-captcha-correct-host'
  const correctWidth = 300
  host.style.cssText =
    `position:fixed!important;top:20px!important;right:-${correctWidth + 40}px!important;width:min(${correctWidth}px, calc(100vw - 24px))!important;z-index:99999999!important;transition:right .4s cubic-bezier(.175,.885,.32,1.275)!important;pointer-events:none!important;`
  document.body.appendChild(host)
  const shadow = host.attachShadow({ mode: 'closed' })

  const dismiss = () => {
    host.style.setProperty('right', `-${correctWidth + 40}px`, 'important')
    window.setTimeout(() => host.remove(), 400)
  }

  const card = document.createElement('div')
  card.style.cssText = [
    `background:${dark ? 'rgba(30,41,59,.98)' : 'rgba(255,255,255,.98)'}!important`,
    'backdrop-filter:blur(10px)!important',
    'box-shadow:0 10px 25px rgba(0,0,0,.12)!important',
    `border:1px solid ${dark ? 'rgba(71,85,105,.6)' : 'rgba(226,232,240,.9)'}!important`,
    'border-radius:12px!important',
    'padding:10px 12px!important',
    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif!important',
    'width:100%!important',
    'position:relative!important',
    'box-sizing:border-box!important',
    'pointer-events:auto!important',
  ].join(';')

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.innerHTML = '&times;'
  closeBtn.style.cssText =
    'position:absolute!important;top:6px!important;right:8px!important;width:20px!important;height:20px!important;border:none!important;background:transparent!important;color:#94a3b8!important;font-size:16px!important;cursor:pointer!important;padding:0!important;line-height:20px!important;'
  closeBtn.onclick = () => dismiss()
  card.appendChild(closeBtn)

  const title = document.createElement('div')
  title.textContent = 'MoviePilot Tools'
  title.style.cssText = `font-size:12px!important;font-weight:700!important;color:${dark ? '#f1f5f9' : '#0f172a'}!important;padding-right:18px!important;`
  card.appendChild(title)

  const desc = document.createElement('div')
  desc.textContent = `纠正验证码识别（${opts.sourceLabel}），将保存「识别 → 正确」映射`
  desc.style.cssText = `font-size:11px!important;color:${dark ? '#94a3b8' : '#64748b'}!important;margin-top:4px!important;line-height:1.4!important;padding-right:8px!important;`
  card.appendChild(desc)

  const fieldCss = (readonly: boolean) =>
    [
      'width:100%!important',
      'box-sizing:border-box!important',
      `border:1px solid ${dark ? 'rgba(71,85,105,.8)' : '#e2e8f0'}!important`,
      'border-radius:8px!important',
      'padding:7px 9px!important',
      'font-size:12px!important',
      `background:${readonly ? (dark ? 'rgba(15,23,42,.55)' : '#f8fafc') : dark ? 'rgba(15,23,42,.35)' : '#fff'}!important`,
      `color:${dark ? '#e2e8f0' : '#0f172a'}!important`,
      'outline:none!important',
      'font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace!important',
    ].join(';')

  const mkField = (label: string, value: string, readonly: boolean) => {
    const wrap = document.createElement('label')
    wrap.style.cssText = 'display:block!important;margin-top:10px!important;'
    const lab = document.createElement('div')
    lab.textContent = label
    lab.style.cssText = `font-size:11px!important;font-weight:600!important;color:${dark ? '#cbd5e1' : '#475569'}!important;margin-bottom:4px!important;`
    const input = document.createElement('input')
    input.type = 'text'
    input.value = value
    input.readOnly = readonly
    input.style.cssText = fieldCss(readonly)
    wrap.appendChild(lab)
    wrap.appendChild(input)
    card.appendChild(wrap)
    return input
  }

  const rawInput = mkField('识别结果（原文）', opts.raw, true)
  const current = (opts.input.value || '').trim() || opts.filled
  const rightInput = mkField('正确结果', current, false)

  const btnRow = document.createElement('div')
  btnRow.style.cssText =
    'display:flex!important;gap:6px!important;margin-top:12px!important;justify-content:flex-end!important;flex-wrap:wrap!important;'

  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.textContent = '取消'
  cancelBtn.style.cssText = `padding:4px 10px!important;border:1px solid ${dark ? 'rgba(148,163,184,.3)' : '#e2e8f0'}!important;background:transparent!important;color:${dark ? '#cbd5e1' : '#475569'}!important;border-radius:6px!important;font-size:11px!important;cursor:pointer!important;font-weight:600!important;`
  cancelBtn.onclick = () => dismiss()

  const saveBtn = document.createElement('button')
  saveBtn.type = 'button'
  saveBtn.textContent = '保存到词表'
  saveBtn.style.cssText =
    'padding:4px 12px!important;border:none!important;background:#16a34a!important;color:#fff!important;border-radius:6px!important;font-size:11px!important;cursor:pointer!important;font-weight:600!important;'
  saveBtn.onclick = () => {
    void (async () => {
      const wrong = rawInput.value.trim()
      const right = rightInput.value.trim()
      if (!right) {
        rightInput.focus()
        return
      }
      try {
        saveBtn.disabled = true
        const res = await sendMessage<{ status?: 'added' | 'updated' | 'removed' }>(
          MSG.CAPTCHA_UPSERT_CORRECTION,
          { wrong, right },
        )
        const status = res?.status || 'updated'
        if (status !== 'removed' && opts.input.isConnected) {
          fillCaptchaInput(opts.input, right, true)
        }
        dismiss()
        const msg =
          status === 'added'
            ? `已添加：${wrong} → ${right}`
            : status === 'updated'
              ? `已更新：${wrong} → ${right}`
              : '已移除无变化项'
        void showCaptchaToast('纠错词表', msg, 'success')
      } catch (e) {
        saveBtn.disabled = false
        void showCaptchaToast('保存失败', String(e), 'error')
      }
    })()
  }

  btnRow.appendChild(cancelBtn)
  btnRow.appendChild(saveBtn)
  card.appendChild(btnRow)
  shadow.appendChild(card)

  window.setTimeout(() => {
    host.style.setProperty('right', '20px', 'important')
    rightInput.focus()
  }, 50)
}

function getExpectedCaptchaLength(input: HTMLInputElement): number | undefined {
  const maxLength = input.maxLength
  if (Number.isInteger(maxLength) && maxLength >= 3 && maxLength <= 8) return maxLength

  const text = `${getInputOwnText(input)} ${input.outerHTML}`
  const match = text.match(/(?:验证码|驗證碼|captcha|verify|verification|code)[^0-9]{0,16}([3-8])\s*(?:位|碼|码|digits?|chars?|characters?)/i)
  return match ? Number(match[1]) : undefined
}

function fillCaptchaInput(
  input: HTMLInputElement,
  captchaCode: string,
  allowOverwrite = false,
): boolean {
  try {
    if (isTotpTargetInput(input) || isExcludedCaptchaInput(input)) {
      log('拒绝填充两步验证/排除输入框', getElementSelector(input))
      return false
    }
    if (!allowOverwrite && input.value.trim() !== '') {
      log('验证码候选输入框已有内容，跳过自动覆盖', getElementSelector(input))
      return false
    }
    setInputValue(input, captchaCode)
    log('验证码已填充', captchaCode, '→', getElementSelector(input))
    return true
  } catch (error) {
    log('填充验证码失败', error)
    return false
  }
}

function resetCaptchaFilledIfTargetGone(): void {
  if (!captchaFilled) return
  const lastInput = lastCaptchaInputSelector
    ? (document.querySelector(lastCaptchaInputSelector) as HTMLInputElement | null)
    : null
  if (!lastInput || !isVisibleElement(lastInput)) {
    captchaFilled = false
    lastCaptchaImageSrc = ''
    lastCaptchaInputSelector = ''
    log('上次验证码输入框已消失，重置识别状态')
    return
  }
  const currentImage = (Array.from(document.querySelectorAll('img')) as HTMLImageElement[]).find(
    (img) => isLikelyCaptchaImage(img, { requireEmptyInput: false }),
  )
  const currentImageSrc = currentImage ? getCaptchaImageSrc(currentImage) : ''
  if (
    currentImageSrc &&
    lastCaptchaImageSrc &&
    currentImageSrc !== lastCaptchaImageSrc &&
    !lastInput.value.trim()
  ) {
    captchaFilled = false
    lastCaptchaImageSrc = ''
    lastCaptchaInputSelector = ''
    log('检测到新的验证码图片，重置识别状态')
  }
}

async function processCaptcha(): Promise<boolean> {
  let failKey = ''
  try {
    if (captchaStopped || captchaFilled || captchaProcessing) return false
    if (!isExtensionContextValid()) {
      stopCaptchaAutoFill('extension context invalid')
      return false
    }
    if (await isCaptchaBlockedForHost()) return false

    captchaProcessing = true
    const detected = detectCaptchaElements()
    if (!detected) {
      captchaProcessing = false
      return false
    }

    const { image, input, imageSrc, confidence } = detected
    if (!isCaptchaImageReady(image)) {
      // 图片网络流尚未加载完成时等待原生 load 事件，不提前调用 decode 或计入识别失败
      if (image.complete === false) {
        image.addEventListener(
          'load',
          () => {
            if (!captchaStopped && !captchaFilled && !captchaProcessing) {
              setTimeout(() => void processCaptcha(), 0)
            }
          },
          { once: true },
        )
      }
      captchaProcessing = false
      return false
    }
    failKey = captchaCandidateKey(image, imageSrc, input)
    if (isExcludedCaptchaImage(image) || isUnlikelyCaptchaGeometry(image)) {
      captchaProcessing = false
      return false
    }
    if (isTotpTargetInput(input) || isExcludedCaptchaInput(input)) {
      log('候选输入框是两步验证/排除项，放弃填充', {
        input: getElementSelector(input),
        confidence,
      })
      captchaProcessing = false
      return false
    }

    log('开始处理验证码', {
      imageSrc: imageSrc.startsWith('data:') ? `data:(${imageSrc.length}b)` : imageSrc.slice(0, 80),
      confidence,
      input: getElementSelector(input),
    })

    // 动态验证码 URL 常在每次请求时刷新服务端 Session；只能读取页面已显示的图片，禁止 fetch 原地址。
    const base64Img = await captureCaptchaImage(image, { upscale: true })
    log('已截取页面验证码图片', { offlinePreferred: captchaOfflinePreferred })

    if (!isExtensionContextValid()) {
      stopCaptchaAutoFill('extension context invalid')
      return false
    }

    const expectedLength = getExpectedCaptchaLength(input)
    const result = await sendMessage<{
      text?: string
      raw?: string
      source?: 'offline' | 'server' | 'ai'
    }>(MSG.CAPTCHA_RECOGNIZE, { image: base64Img, expectedLength })
    const code = (result.text || '').trim()
    const raw = (result.raw || result.text || '').trim()
    if (!code) {
      const n = (captchaFailCounts.get(failKey) || 0) + 1
      captchaFailCounts.set(failKey, n)
      if (n <= MAX_CAPTCHA_FAILS_PER_KEY) {
        showCaptchaToast('识别失败', '结果为空', 'error')
      }
      captchaProcessing = false
      return false
    }

    if (isTotpTargetInput(input) || isExcludedCaptchaInput(input)) {
      log('填充前目标已变为两步验证框，取消写入')
      captchaProcessing = false
      return false
    }

    if (fillCaptchaInput(input, code)) {
      captchaFailCounts.delete(failKey)
      const provider =
        result.source === 'offline' ? '离线 OCR' : result.source === 'ai' ? 'AI' : '服务端 OCR'
      showCaptchaToastEx({
        title: '验证码已填充',
        type: 'success',
        code,
        raw: raw && raw !== code ? raw : undefined,
        source: provider,
        actions: [
          {
            label: '纠正',
            onClick: () => {
              openCaptchaCorrectDialog({
                raw: raw || code,
                filled: code,
                input,
                sourceLabel: provider,
              })
            },
          },
        ],
      })
      captchaFilled = true
      lastCaptchaImageSrc = imageSrc.startsWith('data:') ? failKey : imageSrc
      lastCaptchaInputSelector = getElementSelector(input)
      captchaProcessing = false
      return true
    }

    captchaProcessing = false
    return false
  } catch (error) {
    captchaProcessing = false
    if (error instanceof CaptchaImagePendingError) {
      return false
    }
    if (isExtensionContextError(error) || !isExtensionContextValid()) {
      if (failKey) {
        captchaFailCounts.set(failKey, (captchaFailCounts.get(failKey) || 0) + 1)
      }
      stopCaptchaAutoFill(String(error))
      return false
    }
    if (failKey) {
      captchaFailCounts.set(failKey, (captchaFailCounts.get(failKey) || 0) + 1)
    }
    log('验证码处理失败', error)
    if (!failKey || (captchaFailCounts.get(failKey) || 0) <= MAX_CAPTCHA_FAILS_PER_KEY) {
      try {
        showCaptchaToast('识别失败', String(error), 'error')
      } catch {
        /* 宿主 DOM 或扩展上下文失效时跳过错误提示，识别流程仍按失败返回。 */
      }
    }
    return false
  }
}
