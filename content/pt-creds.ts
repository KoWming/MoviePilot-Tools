// PT 凭据：登录检测、保存/更新提示、自动填充（所有敏感读写均经 Background 托管）
import { MSG, sendMessage } from '../core/bus'
import {
  displayBlacklistDomain,
  type EffectiveBlacklistPolicy,
} from '../core/blacklist'
import { findLoginCredentialFields } from './auto-fill-matcher'

interface CredLite {
  username: string
  password: string
  name?: string
  domain: string
  autoSaveEnabled?: boolean
  autoFillEnabled?: boolean
}

export interface InitPtCredsOptions {
  blacklistPolicy?: Pick<
    EffectiveBlacklistPolicy,
    'blockLoginFill' | 'blockCredentialSavePrompt'
  >
  theme?: string
}

let cachedTheme = 'auto'
let loginDetectionBound = false

export function initPtCreds(options?: InitPtCredsOptions): void {
  if (window.self !== window.top) return
  void bootstrap(options)
}

/** 清理可能残留的宿主页面存储键，防止明文暂存字段滞留 */
function purgeLegacyPageSessionKeys(): void {
  try {
    sessionStorage.removeItem('mp_pending_username')
    sessionStorage.removeItem('mp_pending_password')
    sessionStorage.removeItem('mp_pending_domain')
    sessionStorage.removeItem('mp_pending_time')
  } catch {
    /* 页面存储受限时忽略 */
  }
}

async function bootstrap(options?: InitPtCredsOptions): Promise<void> {
  purgeLegacyPageSessionKeys()
  if (options?.theme) cachedTheme = options.theme

  const origin = location.origin
  const rules = options?.blacklistPolicy || {
    blockLoginFill: false,
    blockCredentialSavePrompt: false,
  }

  if (rules.blockCredentialSavePrompt) {
    void sendMessage(MSG.PT_CLEAR_PENDING_CRED).catch(() => undefined)
  } else {
    // 仅当存在密码框或后续聚焦出密码框时才激活提交监听，避免在普通帖子与编辑页面挂载全局捕获监听
    setupLazyLoginDetection()
    window.setTimeout(() => void checkLoginSuccessAndPrompt(), 800)
  }

  if (!rules.blockLoginFill) {
    void tryAutoFill(origin)
  }
}

async function fetchCred(domain: string): Promise<CredLite | null> {
  try {
    const data = await sendMessage<{ credential: CredLite | null }>(MSG.PT_GET_CRED, {
      domain,
    })
    return data?.credential || null
  } catch {
    return null
  }
}

function findLoginFields(): {
  userInput: HTMLInputElement | null
  pwInput: HTMLInputElement | null
} {
  try {
    return findLoginCredentialFields()
  } catch {
    return { userInput: null, pwInput: null }
  }
}

function hasVisiblePasswordInput(): boolean {
  try {
    return Array.from(document.querySelectorAll('input[type="password"]')).some((el) => {
      const i = el as HTMLInputElement
      return i.offsetWidth > 0 || i.offsetHeight > 0
    })
  } catch {
    return false
  }
}

function hasVisibleOtpInput(): boolean {
  try {
    const selectors = [
      'input[autocomplete="one-time-code"]',
      'input[name="otp" i]',
      'input[name*="totp" i]',
      'input[name*="2fa" i]',
      'input[name*="mfa" i]',
      '.mfa-step__input input',
      'input.mfa-step__input',
    ].join(', ')
    return Array.from(document.querySelectorAll(selectors)).some((el) => {
      const i = el as HTMLInputElement
      return (i.offsetWidth > 0 || i.offsetHeight > 0) && !i.disabled && !i.readOnly
    })
  } catch {
    return false
  }
}

export function setCredentialInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  if (setter) setter.call(input, value)
  else input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

function fillCredentials(username: string, password: string): boolean {
  const { userInput, pwInput } = findLoginFields()
  if (!pwInput) return false
  try {
    if (username && userInput && !userInput.value) setCredentialInputValue(userInput, username)
    if (!pwInput.value) setCredentialInputValue(pwInput, password)
    return !!pwInput.value && (!username || !!userInput?.value)
  } catch {
    return false
  }
}

async function tryAutoFill(host: string): Promise<void> {
  const cred = await fetchCred(host)
  if (!cred?.password) return
  if (cred.autoFillEnabled === false) return

  let stableSince = 0
  let stopped = false
  let timer = 0
  const observer = new MutationObserver(() => attempt())
  const stop = () => {
    if (stopped) return
    stopped = true
    observer.disconnect()
    if (timer) window.clearInterval(timer)
  }
  const attempt = () => {
    if (stopped) return
    if (!fillCredentials(cred.username, cred.password)) {
      stableSince = 0
      return
    }
    if (!stableSince) stableSince = Date.now()
    if (Date.now() - stableSince >= 1200) stop()
  }

  observer.observe(document.documentElement || document.body, { childList: true, subtree: true })
  attempt()
  timer = window.setInterval(attempt, 250)
  window.setTimeout(stop, 10000)
}

function setupLazyLoginDetection(): void {
  if (loginDetectionBound) return
  if (document.querySelector('input[type="password"]')) {
    bindLoginSubmissionListeners()
    return
  }

  const onFocusIn = (e: FocusEvent) => {
    if (loginDetectionBound) {
      document.removeEventListener('focusin', onFocusIn, true)
      return
    }
    const target = e.target
    if (!(target instanceof HTMLInputElement)) return
    if (target.type === 'password' || document.querySelector('input[type="password"]')) {
      document.removeEventListener('focusin', onFocusIn, true)
      bindLoginSubmissionListeners()
    }
  }
  document.addEventListener('focusin', onFocusIn, true)
}

function bindLoginSubmissionListeners(): void {
  if (loginDetectionBound) return
  loginDetectionBound = true
  let checkTimeout: number | undefined
  let lastStagedSignature = ''

  const stagePendingFromFields = () => {
    const { userInput, pwInput } = findLoginFields()
    const username = userInput?.value.trim() || ''
    const password = pwInput?.value.trim() || ''
    if (!username || !password) return
    const sig = `${username}\n${password}`
    if (sig === lastStagedSignature) return
    lastStagedSignature = sig
    void sendMessage(MSG.PT_STAGE_PENDING_CRED, { username, password }).catch(() => undefined)
  }

  const triggerDeferredSuccessCheck = () => {
    if (checkTimeout) window.clearTimeout(checkTimeout)
    checkTimeout = window.setTimeout(() => {
      void checkLoginSuccessAndPrompt()
    }, 1500)
  }

  document.addEventListener(
    'blur',
    (e) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') stagePendingFromFields()
    },
    true,
  )
  document.addEventListener(
    'change',
    (e) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') stagePendingFromFields()
    },
    true,
  )
  document.addEventListener(
    'submit',
    () => {
      stagePendingFromFields()
      triggerDeferredSuccessCheck()
    },
    true,
  )
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Enter' && (e.target as HTMLElement)?.tagName === 'INPUT') {
        stagePendingFromFields()
        triggerDeferredSuccessCheck()
      }
    },
    true,
  )
  document.addEventListener(
    'click',
    (e) => {
      let el = e.target as HTMLElement | null
      let isSubmitBtn = false
      for (let i = 0; i < 4 && el; i++) {
        const text = (el.textContent || '').trim()
        const value = el instanceof HTMLInputElement ? el.value : ''
        const clickable =
          el.tagName === 'BUTTON' ||
          el.tagName === 'A' ||
          (el.tagName === 'INPUT' &&
            ['submit', 'button'].includes((el as HTMLInputElement).type)) ||
          el.classList.contains('btn') ||
          el.style.cursor === 'pointer'
        if (
          clickable &&
          (/登\s*录|登\s*陆|提\s*交|login|sign\s*in|submit|确\s*定|进\s*入/i.test(text) ||
            /登\s*录|登\s*陆|提\s*交|login|sign\s*in|submit|确\s*定|进\s*入/i.test(value) ||
            el.matches('button[type="submit"], input[type="submit"]'))
        ) {
          isSubmitBtn = true
          break
        }
        el = el.parentElement
      }
      if (isSubmitBtn) {
        stagePendingFromFields()
        triggerDeferredSuccessCheck()
      }
    },
    true,
  )
}

async function checkLoginSuccessAndPrompt(): Promise<void> {
  try {
    // 仍可见密码框或两步验证输入框代表登录尚未完成，保留后台会话暂存待后续验证通过后再判断
    if (hasVisiblePasswordInput() || hasVisibleOtpInput()) return

    const check = await sendMessage<{
      shouldPrompt?: boolean
      mode?: 'save' | 'update'
      domain?: string
    }>(MSG.PT_CHECK_PENDING_CRED)
    if (!check?.shouldPrompt || !check.mode || !check.domain) return

    injectSaveBanner(check.domain, check.mode)
  } catch {
    /* 凭据状态读取或提示注入失败时不阻断宿主页面的登录流程。 */
  }
}

function isDarkMode(): boolean {
  try {
    if (cachedTheme === 'dark') return true
    if (cachedTheme === 'light') return false
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  } catch {
    return false
  }
}

function showToast(
  message: string,
  type: 'success' | 'error' | 'info' = 'info',
): void {
  const toastHostId = 'mp-pt-toast-host'
  let host = document.getElementById(toastHostId)
  if (!host) {
    host = document.createElement('div')
    host.id = toastHostId
    host.style.cssText =
      'position:fixed!important;top:20px!important;right:20px!important;z-index:999999999!important;display:flex!important;flex-direction:column!important;gap:8px!important;pointer-events:none!important;'
    document.body.appendChild(host)
  }
  const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' })
  let container = shadow.querySelector('.toast-container') as HTMLElement | null
  if (!container) {
    container = document.createElement('div')
    container.className = 'toast-container'
    container.style.cssText =
      'display:flex!important;flex-direction:column!important;gap:8px!important;align-items:flex-end!important;'
    shadow.appendChild(container)
  }
  const dark = isDarkMode()
  const toast = document.createElement('div')
  const bg =
    type === 'success'
      ? dark
        ? 'rgba(6,78,59,.9)'
        : '#f0fdfa'
      : type === 'error'
        ? dark
          ? 'rgba(127,29,29,.9)'
          : '#fef2f2'
        : dark
          ? 'rgba(30,41,59,.9)'
          : '#f8fafc'
  const color =
    type === 'success'
      ? dark
        ? '#6ee7b7'
        : '#0f766e'
      : type === 'error'
        ? dark
          ? '#fca5a5'
          : '#991b1b'
        : dark
          ? '#cbd5e1'
          : '#334155'
  toast.style.cssText = `display:flex!important;align-items:center!important;gap:8px!important;background:${bg}!important;border-radius:8px!important;padding:8px 12px!important;color:${color}!important;font-size:12px!important;font-weight:500!important;opacity:0!important;transform:translateX(40px)!important;transition:all .3s!important;pointer-events:auto!important;white-space:nowrap!important;`
  toast.textContent = message
  container.appendChild(toast)
  requestAnimationFrame(() => {
    toast.style.opacity = '1'
    toast.style.transform = 'translateX(0)'
  })
  window.setTimeout(() => {
    toast.style.opacity = '0'
    window.setTimeout(() => toast.remove(), 300)
  }, 2800)
}

function injectSaveBanner(domain: string, mode: 'save' | 'update'): void {
  const hostId = 'mp-pt-save-banner-host'
  if (document.getElementById(hostId)) return

  const host = document.createElement('div')
  host.id = hostId
  host.style.cssText =
    'position:fixed!important;top:20px!important;right:-360px!important;width:320px!important;z-index:99999999!important;transition:right .4s cubic-bezier(.175,.885,.32,1.275)!important;'
  document.body.appendChild(host)

  const shadow = host.attachShadow({ mode: 'closed' })
  const dark = isDarkMode()

  const banner = document.createElement('div')
  banner.style.cssText = `background:${dark ? 'rgba(30,41,59,.98)' : 'rgba(255,255,255,.98)'}!important;backdrop-filter:blur(10px)!important;box-shadow:0 10px 25px rgba(0,0,0,.12)!important;border:1px solid ${dark ? 'rgba(71,85,105,.6)' : 'rgba(226,232,240,.9)'}!important;border-radius:12px!important;padding:10px 12px!important;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif!important;width:100%!important;position:relative!important;box-sizing:border-box!important;`

  const closeBtn = document.createElement('button')
  closeBtn.innerHTML = '&times;'
  closeBtn.style.cssText =
    'position:absolute!important;top:6px!important;right:8px!important;width:20px!important;height:20px!important;border:none!important;background:transparent!important;color:#94a3b8!important;font-size:16px!important;cursor:pointer!important;padding:0!important;'
  closeBtn.onclick = () => {
    void sendMessage(MSG.PT_CLEAR_PENDING_CRED).catch(() => undefined)
    dismissBanner()
  }

  const topRow = document.createElement('div')
  topRow.style.cssText = 'display:flex!important;align-items:center!important;gap:10px!important;'

  const logo = document.createElement('img')
  logo.src = chrome.runtime.getURL('/icons/icon.png')
  logo.alt = 'MoviePilot Tools'
  logo.style.cssText = 'width:28px!important;height:28px!important;flex-shrink:0!important;border-radius:6px!important;display:block!important;'

  const textWrap = document.createElement('div')
  textWrap.style.cssText = 'flex:1!important;min-width:0!important;padding-right:18px!important;'

  const title = document.createElement('div')
  title.textContent = 'MoviePilot Tools'
  title.style.cssText = `font-size:12px!important;font-weight:700!important;color:${dark ? '#f1f5f9' : '#0f172a'}!important;text-align:left!important;line-height:1.3!important;`

  const displayHost = displayBlacklistDomain(domain) || domain
  const desc = document.createElement('div')
  desc.textContent =
    mode === 'update'
      ? `检测到 ${displayHost} 登录账号/密码与已存凭据不一致，是否更新？`
      : `检测到 ${displayHost} 登录，是否保存凭据？`
  desc.style.cssText = `font-size:11px!important;color:${dark ? '#94a3b8' : '#64748b'}!important;margin-top:1px!important;text-align:left!important;line-height:1.3!important;white-space:nowrap!important;overflow:hidden!important;text-overflow:ellipsis!important;`

  textWrap.appendChild(title)
  textWrap.appendChild(desc)
  topRow.appendChild(logo)
  topRow.appendChild(textWrap)

  const btnRow = document.createElement('div')
  btnRow.style.cssText =
    'display:flex!important;gap:6px!important;margin-top:10px!important;justify-content:flex-end!important;flex-wrap:wrap!important;'

  const mkBtn = (text: string, primary = false) => {
    const b = document.createElement('button')
    b.textContent = text
    b.style.cssText = primary
      ? `padding:4px 12px!important;border:none!important;background:${dark ? '#16a34a' : '#16a34a'}!important;color:#fff!important;border-radius:6px!important;font-size:11px!important;cursor:pointer!important;font-weight:600!important;`
      : `padding:4px 10px!important;border:1px solid ${dark ? 'rgba(148,163,184,.3)' : '#e2e8f0'}!important;background:transparent!important;color:${dark ? '#cbd5e1' : '#475569'}!important;border-radius:6px!important;font-size:11px!important;cursor:pointer!important;font-weight:600!important;`
    return b
  }

  const pageTitle = (document.title || '').trim() || undefined

  const blacklistBtn = mkBtn('加入黑名单')
  blacklistBtn.onclick = () => {
    void sendMessage(MSG.PT_BLOCK_SITE, { domain, name: pageTitle })
      .then(() => {
        dismissBanner()
        showToast(`${displayHost} 已加入黑名单`, 'success')
      })
      .catch((e) => showToast(`加入黑名单失败：${String(e)}`, 'error'))
  }

  const neverBtn = mkBtn('不再提示')
  neverBtn.onclick = () => {
    void sendMessage(MSG.PT_BLOCK_SAVE_PROMPT, { domain, name: pageTitle })
      .then(() => {
        dismissBanner()
        showToast(`${displayHost} 后续不再提示保存凭据`, 'success')
      })
      .catch((e) => showToast(`设置失败：${String(e)}`, 'error'))
  }

  const saveBtn = mkBtn(mode === 'update' ? '更新凭据' : '保存凭据', true)
  saveBtn.onclick = () => {
    void sendMessage(MSG.PT_CONFIRM_PENDING_CRED, { name: pageTitle })
      .then(() => {
        dismissBanner()
        showToast(mode === 'update' ? '凭据已更新' : '凭据保存成功', 'success')
      })
      .catch((e) => showToast(`保存失败：${String(e)}`, 'error'))
  }

  btnRow.appendChild(blacklistBtn)
  btnRow.appendChild(neverBtn)
  btnRow.appendChild(saveBtn)
  banner.appendChild(closeBtn)
  banner.appendChild(topRow)
  banner.appendChild(btnRow)
  shadow.appendChild(banner)

  window.setTimeout(() => {
    host.style.setProperty('right', '20px', 'important')
  }, 50)

  const autoDismissTimer = window.setTimeout(() => dismissBanner(), 12000)

  function dismissBanner() {
    if (autoDismissTimer) window.clearTimeout(autoDismissTimer)
    host.style.setProperty('right', '-360px', 'important')
    window.setTimeout(() => host.remove(), 400)
  }
}
