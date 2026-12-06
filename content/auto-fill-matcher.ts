// 图片验证码与两步验证（TOTP）输入框语义、排除守卫及 DOM 拓扑匹配规则
// 纯 DOM 判定模块，无扩展存储或后台通信副作用

export type TotpTarget = HTMLInputElement | HTMLInputElement[]

export interface DetectedCaptchaCandidate {
  image: HTMLImageElement
  input: HTMLInputElement
  confidence: number
  imageSrc: string
}

const MIN_CAPTCHA_WIDTH = 50
const MIN_CAPTCHA_HEIGHT = 20
const MAX_CAPTCHA_WIDTH = 400
const MAX_CAPTCHA_HEIGHT = 150
export const MIN_CAPTCHA_CONFIDENCE = 50

const TOTP_EXACT_IDS = new Set([
  'otp',
  'otpcode',
  'otp_code',
  'otp-code',
  'totp',
  'totpcode',
  'totp_code',
  'totp-code',
  'twofactorcode',
  'two_factor_code',
  'two-factor-code',
  'authenticator_code',
  'authenticatorcode',
  '2fa',
  '2fa_code',
  '2fa-code',
  'twofa',
  'mfa',
  'mfa_code',
  'mfa-code',
  'ga_code',
  'google_auth',
])

const TOTP_EXACT_NAMES = new Set([
  'otp',
  'otp_code',
  'otp-code',
  'otpcode',
  'totp',
  'totp_code',
  'totp-code',
  'totpcode',
  '2fa',
  '2fa_code',
  '2fa-code',
  '2fa_secret',
  'twofa',
  'two_factor',
  'two_factor_code',
  'two_step_code',
  'twostep_code',
  'twostep',
  'mfa',
  'mfa_code',
  'form_item__2fa',
  'authenticator_code',
  'ga_code',
  'google_auth',
])

// 图片侧与紧贴微容器验证码关键词
const CAPTCHA_IMAGE_KEYWORDS = [
  'captcha',
  'vcode',
  'vfcode',
  'authcode',
  '验证码',
  '驗證碼',
  'checkcode',
  'yzm',
  'capimg',
  'signcaptcha',
  'imgcode',
  'seccode',
  'validcode',
  'yanzhengma',
  'validatecode',
  'piccode',
  'imgverify',
  'codeimg',
  'randcode',
  'kaptcha',
  'regimage',
  'verifycode',
  'captchaimg',
  'vcodeimg',
  'securitycode',
  'security code',
  'imagestring',
  '图形码',
  '圖形碼',
  '图片码',
  '圖片碼',
  '校验码',
  '校驗碼',
  '验证图片',
  '驗證圖片',
  '验证圖',
  '驗證圖',
]

// 输入框明确图形验证码关键词
const CAPTCHA_INPUT_KEYWORDS = [
  'captcha',
  'vcode',
  'vfcode',
  'authcode',
  '验证码',
  '驗證碼',
  'checkcode',
  'yzm',
  'validatecode',
  'validcode',
  'seccode',
  'imgcode',
  'randcode',
  'kaptcha',
  'verifycode',
  'verify_code',
  'verify-code',
  'captchainput',
  'vcodeinput',
  'imagestring',
  'txt_code',
  'security_code',
  '图形码',
  '圖形碼',
  '图片码',
  '圖片碼',
  '校验码',
  '校驗碼',
  'captcha_code',
  'img_code',
  '验证图片',
  '驗證圖片',
]

const EXCLUDED_CAPTCHA_INPUT_TYPES = new Set([
  'password',
  'email',
  'tel',
  'phone',
  'mobile',
  'hidden',
  'submit',
  'button',
  'reset',
  'file',
  'image',
  'checkbox',
  'radio',
  'search',
  'url',
  'color',
  'range',
  'date',
  'time',
  'datetime-local',
  'month',
  'week',
])

const EXCLUDE_IMAGE_PATTERNS = [
  'avatar',
  'logo',
  'icon',
  'banner',
  'sponsor',
  'background',
  'profile',
  'user',
  'photo',
  'emoji',
  'emoticon',
  'sticker',
  'gif',
  'loading',
  'spinner',
  'placeholder',
  'sprite',
  'badge',
  'smiley',
  'favicon',
  'slider',
  'slide',
  'drag',
  'puzzle',
  'jigsaw',
  'qrcode',
  'qr-code',
  'qr_code',
  'barcode',
  'poster',
  'cover',
  'thumb',
  'thumbnail',
  'medal',
]

const EXCLUDE_IMAGE_ANCESTOR_PATTERNS = [
  'item-card',
  'item_card',
  'itemcard',
  'site-card',
  'site_card',
  'site-icon',
  'site_icon',
  'siteicon',
  'mp_site_',
  'mp-site-',
  'sm-icon',
  'sm_icon',
  'sitecard',
  'site-manage',
  'sitemanage',
  'site-list',
  'sitelist',
  'v-card',
]

// 复合组件库非纯文本输入宿主（下拉选择、自动补全、级联、日期、数值步进器）
const COMPOSITE_WIDGET_SELECTOR = [
  '.el-select',
  '.el-cascader',
  '.el-date-editor',
  '.el-input-number',
  '.el-color-picker',
  '.el-time-picker',
  '.v-select',
  '.v-autocomplete',
  '.v-combobox',
  '.v-number-input',
  '.v-date-input',
  '.ant-select',
  '.ant-picker',
  '.ant-cascader-picker',
  '.ant-input-number',
  '.ivu-select',
  '.ivu-date-picker',
  '.ivu-input-number',
  '.n-base-selection',
  '.n-input-number',
  '.n-date-picker',
].join(', ')

export const SEARCH_LIKE_KEYWORDS_REGEX =
  /\b(?:search|keyword|keywords|query|filter|q)\b|搜索|搜素|搜尋|关键字|關鍵字|关键词|關鍵詞|查找|检索|檢索|筛选|篩選|过滤|過濾|转到文件|go to file|fileresults|filereresults|file.?results|file.?tree|command.?palette/i

const API_TOKEN_LIKE_REGEX =
  /\b(?:api[-_\s]?token|access[-_\s]?token|refresh[-_\s]?token|auth[-_\s]?token|bearer[-_\s]?token|bot[-_\s]?token|github[-_\s]?token|plugin[-_\s]?token|api[-_\s]?key|secret[-_\s]?key|app[-_\s]?secret|client[-_\s]?secret|client[-_\s]?id|passkey|webhook|cookie|authorization)\b|(?:api|访问|訪問|接口|刷新|个人|個人|插件|机器人|機器人|服务|服務)\s*令牌|(?:api|访问|接口)\s*密钥/i

const NON_AUTH_BUSINESS_FIELD_REGEX =
  /\b(?:invite|invitation|invite[-_\s]?code|promo|coupon|redeem|activation|license|serial|postal|zip[-_\s]?code|postcode|area[-_\s]?code|country[-_\s]?code|port|host|hostname|domain|proxy|path|directory|folder|timeout|interval|cron|ratio|nickname|realname|author|remark|comment|page[-_\s]?num|pagenum)\b|邀请码|邀請碼|注册码|註冊碼|激活码|激活碼|兑换码|兌換碼|优惠码|優惠碼|推荐码|推薦碼|提取码|提取碼|取件码|取件碼|访问码|訪問碼|分享码|邮政编码|邮编|郵編|区号|區號|端口号|端口|服务器地址|代理地址|保存路径|下载目录|超时时间|昵称|暱稱|真实姓名|作者|备注|備註|页码|頁碼|跳转页/i

const TRIGGERED_SMS_EMAIL_TEXT_REGEX =
  /\b(?:sms|sms[-_\s]?code|phone[-_\s]?code|mobile[-_\s]?code|email[-_\s]?code|mail[-_\s]?code)\b|短信验证|短信驗證|手机验证|手機驗證|邮箱验证|郵箱驗證|邮件验证|郵件驗證|短信码|短信碼|手机动态码|邮箱验证码|郵箱驗證碼|短信验证码|短信驗證碼/i

const TRIGGERED_SEND_BUTTON_REGEX =
  /(?:获取|獲取|发送|發送|重发|重發|重新发送|重新發送|收取|寄送)\s*(?:短信|手机|手機|邮箱|郵箱|邮件|郵件|动态|動態|驗證|验证)?\s*(?:码|碼|验证码|驗證碼)|\b(?:send|get|resend)\s*(?:sms|email|mail|verification|verify|otp|security)?\s*code\b|\b\d{1,3}\s*(?:s|秒)\s*(?:后|後)?\s*(?:重发|重發|重试|重試|重新获取|重新发送)/i

const CAPTCHA_REFRESH_HINT_REGEX =
  /看不清|换一张|換一張|换一个|換一個|点击刷新|點擊刷新|刷新验证码|刷新驗證碼|reload.*captcha|refresh.*(?:captcha|code)|change.*captcha/i

/**
 * 将标识符拆分为空格分隔的小写词序列：
 * 处理驼峰命名与下划线/连字符分隔，避免 CSS 随机哈希（如 `css-12fa9k`）或普通单词（如 `hotspot`、`author`）子串误判。
 */
export function tokenizeSemanticText(raw: string): string {
  return String(raw || '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_/\-.:[\]()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function isApiTokenLikeText(text: string): boolean {
  const raw = String(text || '')
  const tokenized = tokenizeSemanticText(raw)
  return API_TOKEN_LIKE_REGEX.test(raw) || API_TOKEN_LIKE_REGEX.test(tokenized)
}

/**
 * 判断文本是否具有明确的两步验证（TOTP / 2FA / Authenticator）语义。
 */
export function isTotpSemanticText(text: string): boolean {
  const raw = String(text || '').toLowerCase()
  if (!raw.trim()) return false
  if (isApiTokenLikeText(raw)) return false

  const tokenized = tokenizeSemanticText(text)
  if (
    /\b(?:otp|totp|2fa|twofa|mfa|tfa|authenticator|one\s+time\s+code|one\s+time\s+password|two\s+factor|two\s+step|google\s+auth|ga\s+code)\b/.test(
      tokenized,
    )
  ) {
    return true
  }

  if (
    /\b(?:otpcode|totpcode|otpinput|totpinput|2facode|twofacode|mfacode|twofactor|twostep)\b/.test(
      raw.replace(/[-_]/g, ''),
    )
  ) {
    return true
  }

  return /两步|兩步|二步|双重验证|雙重驗證|双因素|雙因素|身份验证器|身分驗證器|验证器|驗證器|动态码|動態碼|动态验证码|動態驗證碼|动态口令|動態口令|动态密码|動態密碼|动态验证|動態驗證|安全令牌|动态令牌|動態令牌|一次性密码|一次性密碼|一次性验证码|一次性驗證碼/.test(
    raw,
  )
}

/**
 * 判断文本是否具有图形验证码语义（两步验证、短信/邮箱验证码及业务码优先排除）。
 */
export function isImageCaptchaSemanticText(text: string): boolean {
  const raw = String(text || '').toLowerCase()
  if (!raw.trim()) return false
  if (isTotpSemanticText(raw)) return false
  if (TRIGGERED_SMS_EMAIL_TEXT_REGEX.test(raw)) return false
  if (NON_AUTH_BUSINESS_FIELD_REGEX.test(raw) || isApiTokenLikeText(raw)) return false

  return /captcha|vcode|vfcode|authcode|verify.?code|check.?code|valid.?code|sec.?code|img.?code|rand.?code|kaptcha|imagestring|yzm|验证码|驗證碼|图形码|圖形碼|图片码|圖片碼|校验码|校驗碼|图形验证|圖形驗證|图片验证|圖片驗證|验证图片|驗證圖片/.test(
    raw,
  )
}

function includesAny(text: string, keywords: string[]): boolean {
  const lower = text.toLowerCase()
  return keywords.some((k) => lower.includes(k.toLowerCase()))
}

export function isVisibleElement(element: Element): boolean {
  const style = window.getComputedStyle(element)
  const rect = element.getBoundingClientRect()
  return (
    style.display !== 'none' &&
    style.visibility !== 'hidden' &&
    style.opacity !== '0' &&
    rect.width > 0 &&
    rect.height > 0
  )
}

export function isVisibleInput(input: HTMLInputElement): boolean {
  return isVisibleElement(input) && !input.disabled && !input.readOnly
}

/**
 * 读取输入框关联的标签文本：
 * 支持 `label[for]`、外层 `<label>`、组件库表单项标签以及紧凑表格行的标题单元格（如 NexusPHP `td.rowhead`）。
 */
export function getInputAssociatedLabelText(input: HTMLInputElement): string {
  const parts: string[] = []
  try {
    if (input.id) {
      const label = document.querySelector(`label[for="${CSS.escape(input.id)}"]`)
      if (label?.textContent) parts.push(label.textContent.trim())
    }
    const wrapperLabel = input.closest('label')
    if (wrapperLabel?.textContent) parts.push(wrapperLabel.textContent.trim())

    const formItem = input.closest(
      '.el-form-item, .ant-form-item, .ivu-form-item, .van-field, .form-group, .v-input',
    )
    if (formItem) {
      const itemLabel = formItem.querySelector(
        'label, .el-form-item__label, .ant-form-item-label, .ivu-form-item-label, .van-field__label',
      )
      const txt = itemLabel?.textContent?.trim() || ''
      if (txt && txt.length <= 60) parts.push(txt)
    }

    const row = input.closest('tr')
    if (row) {
      const headerCell = row.querySelector('th, td.rowhead, td:first-child')
      if (headerCell && !headerCell.contains(input)) {
        const txt = headerCell.textContent?.trim() || ''
        if (txt && txt.length <= 60) parts.push(txt)
      }
    }
  } catch {
    /* 宿主选择器异常时仅返回已收集标签。 */
  }
  return parts.join(' ')
}

/**
 * 收集输入框自身语义文本（不含宽泛祖先容器正文，防止整页文本污染）。
 */
export function getInputOwnText(input: HTMLInputElement): string {
  return [
    input.name,
    input.id,
    String(input.className || ''),
    input.placeholder,
    input.getAttribute('aria-label') || '',
    input.getAttribute('data-label') || '',
    input.getAttribute('data-name') || '',
    input.getAttribute('autocomplete') || '',
    getInputAssociatedLabelText(input),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
}

/**
 * 仅提取人类可读的输入框提示文案（placeholder / aria-label / 关联 label），不含随机 class。
 */
function getInputHumanHintText(input: HTMLInputElement): string {
  return [
    input.placeholder,
    input.getAttribute('aria-label') || '',
    input.getAttribute('data-label') || '',
    getInputAssociatedLabelText(input),
  ]
    .filter(Boolean)
    .join(' ')
    .trim()
    .toLowerCase()
}

export function isSearchLikeInput(input: HTMLInputElement): boolean {
  const type = (input.type || 'text').toLowerCase()
  if (type === 'search') return true
  if (input.getAttribute('role') === 'searchbox') return true
  const text = getInputOwnText(input)
  const tokenized = tokenizeSemanticText(text)
  return SEARCH_LIKE_KEYWORDS_REGEX.test(text) || SEARCH_LIKE_KEYWORDS_REGEX.test(tokenized)
}

export function isAccountLikeInput(input: HTMLInputElement): boolean {
  const type = (input.type || 'text').toLowerCase()
  if (type === 'password' || type === 'email') return true
  const ac = (input.getAttribute('autocomplete') || '').toLowerCase()
  if (/\b(?:username|current-password|new-password|email|tel)\b/.test(ac)) return true
  const text = getInputOwnText(input)
  const tokenized = tokenizeSemanticText(text)
  if (isTotpSemanticText(text) || isImageCaptchaSemanticText(text)) return false
  return /\b(?:user\s*name|username|userid|account|email|mail|phone|mobile|login\s*name|password|passwd|pwd)\b|用户名|用戶名|账号|帳號|账户|賬戶|邮箱|郵箱|手机号|手機號|密码|密碼/.test(
    `${text} ${tokenized}`,
  )
}

/**
 * 收集输入框属性与标签文本（不含 className，避免布局类名如 `input-host` 触发业务字段排除）。
 */
function getInputAttrAndLabelText(input: HTMLInputElement): string {
  return [
    input.name,
    input.id,
    input.placeholder,
    input.getAttribute('aria-label') || '',
    input.getAttribute('data-label') || '',
    input.getAttribute('data-name') || '',
    input.getAttribute('autocomplete') || '',
    getInputAssociatedLabelText(input),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
}

/**
 * 判断输入框是否为组件库非纯文本输入控件（下拉选择框、自动补全、日期、步进器）或明确的业务配置字段。
 */
export function isNonAuthFormControl(input: HTMLInputElement): boolean {
  const role = (input.getAttribute('role') || '').toLowerCase()
  if (['combobox', 'listbox', 'spinbutton', 'slider', 'switch', 'searchbox'].includes(role)) {
    return true
  }
  const ariaAuto = (input.getAttribute('aria-autocomplete') || '').toLowerCase()
  if (ariaAuto === 'list' || ariaAuto === 'both') return true
  const hasPopup = (input.getAttribute('aria-haspopup') || '').toLowerCase()
  if (['listbox', 'tree', 'menu', 'grid', 'dialog'].includes(hasPopup)) return true
  if (input.hasAttribute('list')) return true

  try {
    if (input.closest(COMPOSITE_WIDGET_SELECTOR)) return true
  } catch {
    /* 选择器在极少数非标节点失败时继续后续属性判断。 */
  }

  const attrText = getInputAttrAndLabelText(input)
  const tokenized = tokenizeSemanticText(attrText)
  const combined = `${attrText} ${tokenized}`
  if (isApiTokenLikeText(combined)) return true
  if (NON_AUTH_BUSINESS_FIELD_REGEX.test(combined)) return true
  return false
}

/**
 * 判断输入框是否为需要点击「获取验证码 / 发送验证码」触发的短信或邮箱验证码框。
 * 此类输入框既不应由图形 OCR 填充，也不应由本地 TOTP 密钥填充。
 */
export function isTriggeredVerificationCodeInput(input: HTMLInputElement): boolean {
  const ownText = getInputOwnText(input)
  const tokenized = tokenizeSemanticText(ownText)
  if (
    TRIGGERED_SMS_EMAIL_TEXT_REGEX.test(ownText) ||
    TRIGGERED_SMS_EMAIL_TEXT_REGEX.test(tokenized)
  ) {
    return true
  }

  // 检查输入框所在紧凑表单项内是否紧邻「获取验证码 / 发送验证码 / 60s重发」按钮
  const scopes: Element[] = []
  const item = input.closest(
    '.el-form-item, .ant-form-item, .ivu-form-item, .v-input, .van-field, .input-group, tr',
  )
  if (item) scopes.push(item)
  if (input.parentElement) scopes.push(input.parentElement)
  if (input.parentElement?.parentElement) scopes.push(input.parentElement.parentElement)

  for (const scope of scopes) {
    const scopeText = (scope.textContent || '').trim()
    if (scopeText.length > 160) continue
    const triggers = Array.from(
      scope.querySelectorAll(
        'button, input[type="button"], a, [role="button"], .send-code, .get-code, .sms-btn',
      ),
    )
    for (const btn of triggers) {
      const label = (
        btn instanceof HTMLInputElement ? btn.value : btn.textContent || ''
      )
        .replace(/\s+/g, ' ')
        .trim()
      if (!label || label.length > 32) continue
      if (CAPTCHA_REFRESH_HINT_REGEX.test(label)) continue
      if (TRIGGERED_SEND_BUTTON_REGEX.test(label)) return true
    }
  }
  return false
}

export function isCaptchaLikeInput(input: HTMLInputElement): boolean {
  return isImageCaptchaSemanticText(getInputOwnText(input))
}

function looksLikeStrictSplitOtpCell(input: HTMLInputElement): boolean {
  if (!isVisibleInput(input) || isNonAuthFormControl(input)) return false
  const type = (input.type || 'text').toLowerCase()
  if (!['text', 'tel', 'number', 'password'].includes(type)) return false
  if (input.maxLength === 1 || input.getAttribute('maxlength') === '1') return true
  const ac = (input.getAttribute('autocomplete') || '').toLowerCase()
  const rect = input.getBoundingClientRect()
  if (ac === 'one-time-code' && rect.width > 0 && rect.width <= 64) return true
  const groupAncestor = input.closest(
    '[class*="otp" i], [class*="totp" i], [class*="mfa" i], [class*="2fa" i], [class*="pin-input" i]',
  )
  if (groupAncestor && rect.width > 0 && rect.width <= 64 && rect.height <= 72) return true
  return false
}

/**
 * 检查输入框是否位于专用的独立两步验证面板内：
 * 仅检查向上最多 4 层、总文本不超过 320 字、且内部仅含单个可见文本输入框的认证面板，绝不扫描整页 body。
 */
function isInDedicatedTotpStepContainer(input: HTMLInputElement): boolean {
  const maxLen = input.maxLength
  const name = (input.name || '').toLowerCase()
  const hasOtpShape =
    maxLen === 6 ||
    maxLen === 8 ||
    input.inputMode === 'numeric' ||
    /^\d|\[\d/.test(input.pattern || '') ||
    /^(?:code|verify_code|auth_code|security_code|passcode|pin)$/i.test(name)
  if (!hasOtpShape) return false

  let container: HTMLElement | null = input.parentElement
  let depth = 0
  while (container && container !== document.body && depth < 4) {
    const text = (container.textContent || '').replace(/\s+/g, ' ').trim()
    if (text.length > 0 && text.length <= 320 && isTotpSemanticText(text)) {
      if (TRIGGERED_SMS_EMAIL_TEXT_REGEX.test(text) || TRIGGERED_SEND_BUTTON_REGEX.test(text)) {
        return false
      }
      const visibleInputs = (Array.from(container.querySelectorAll('input')) as HTMLInputElement[]).filter(
        (el) => {
          if (!isVisibleInput(el)) return false
          const t = (el.type || 'text').toLowerCase()
          return !['hidden', 'submit', 'button', 'checkbox', 'radio', 'reset', 'file'].includes(t)
        },
      )
      const hasPassword = visibleInputs.some((el) => (el.type || '').toLowerCase() === 'password')
      if (!hasPassword && visibleInputs.length === 1 && visibleInputs[0] === input) {
        return true
      }
    }
    container = container.parentElement
    depth++
  }
  return false
}

/**
 * 判断单个输入框是否为明确的两步验证输入框。
 */
export function isTotpTargetInput(input: HTMLInputElement): boolean {
  if (!isVisibleInput(input)) return false
  const type = (input.type || 'text').toLowerCase()
  if (!['text', 'tel', 'number', 'password'].includes(type)) return false
  if (type === 'password') {
    // 密码框仅在显式声明为 OTP/2FA 字段时才视为两步验证框
    const id = (input.id || '').trim().toLowerCase()
    const name = (input.name || '').trim().toLowerCase()
    const ac = (input.getAttribute('autocomplete') || '').trim().toLowerCase()
    if (ac !== 'one-time-code' && !TOTP_EXACT_IDS.has(id) && !TOTP_EXACT_NAMES.has(name)) {
      return false
    }
  }
  if (isNonAuthFormControl(input)) return false
  if (isSearchLikeInput(input) || isAccountLikeInput(input)) return false
  if (isTriggeredVerificationCodeInput(input)) return false

  const ac = (input.getAttribute('autocomplete') || '').trim().toLowerCase()
  if (ac === 'one-time-code') return true

  const id = (input.id || '').trim().toLowerCase()
  const name = (input.name || '').trim().toLowerCase()
  if ((id && TOTP_EXACT_IDS.has(id)) || (name && TOTP_EXACT_NAMES.has(name))) {
    return true
  }

  const ownText = getInputOwnText(input)
  if (isTotpSemanticText(ownText)) return true
  if (isCaptchaLikeInput(input)) return false

  if (isInDedicatedTotpStepContainer(input)) return true

  if (looksLikeStrictSplitOtpCell(input)) {
    let parent: HTMLElement | null = input.parentElement
    let depth = 0
    while (parent && parent !== document.body && depth < 4) {
      const text = `${elementIdentityBag(parent)} ${(parent.textContent || '').slice(0, 320)}`
      if (isTotpSemanticText(text) && !TRIGGERED_SMS_EMAIL_TEXT_REGEX.test(text)) return true
      parent = parent.parentElement
      depth++
    }
  }

  return false
}

function findSplitTotpInputs(): HTMLInputElement[] | null {
  const cells = (Array.from(document.querySelectorAll('input')) as HTMLInputElement[]).filter(
    (input) =>
      looksLikeStrictSplitOtpCell(input) &&
      !isCaptchaLikeInput(input) &&
      !isTriggeredVerificationCodeInput(input),
  )
  if (cells.length < 6) return null

  // 按最近的包含 >=6 个单字符框的容器分组，避免把散落全页的窄数字框拼成一组
  const groupMap = new Map<Element, HTMLInputElement[]>()
  for (const cell of cells) {
    let anc: Element | null = cell.parentElement
    let groupRoot: Element | null = null
    let depth = 0
    while (anc && anc !== document.body && depth < 3) {
      const matchedInAnc = cells.filter((c) => anc!.contains(c))
      if (matchedInAnc.length >= 6 && matchedInAnc.length <= 8) {
        groupRoot = anc
        break
      }
      anc = anc.parentElement
      depth++
    }
    if (!groupRoot) continue
    const list = groupMap.get(groupRoot) || []
    if (!list.includes(cell)) list.push(cell)
    groupMap.set(groupRoot, list)
  }

  for (const [groupRoot, group] of groupMap.entries()) {
    if (group.length < 6) continue
    const sorted = [...group]
      .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)
      .slice(0, 6)

    const rects = sorted.map((el) => el.getBoundingClientRect())
    const tops = rects.map((r) => r.top)
    if (Math.max(...tops) - Math.min(...tops) > 12) continue
    const widths = rects.map((r) => r.width)
    if (Math.max(...widths) > 72 || Math.max(...widths) - Math.min(...widths) > 18) continue

    // 校验该分格组具备两步验证局部上下文且非短信/邮箱验证码
    let ctxNode: Element | null = groupRoot
    let hasTotpCtx = sorted.some(
      (el) => (el.getAttribute('autocomplete') || '').toLowerCase() === 'one-time-code',
    )
    let isSmsOrEmail = false
    let depth = 0
    while (ctxNode && ctxNode !== document.body && depth < 4) {
      const txt = `${elementIdentityBag(ctxNode)} ${(ctxNode.textContent || '').slice(0, 360)}`
      if (TRIGGERED_SMS_EMAIL_TEXT_REGEX.test(txt) || TRIGGERED_SEND_BUTTON_REGEX.test(txt)) {
        isSmsOrEmail = true
        break
      }
      if (isTotpSemanticText(txt)) {
        hasTotpCtx = true
      }
      ctxNode = ctxNode.parentElement
      depth++
    }
    if (!isSmsOrEmail && hasTotpCtx) return sorted
  }

  return null
}

/**
 * 在当前文档中定位唯一可信的两步验证输入目标（单框或 6 格分拆框）。
 * 不使用「页面唯一可见文本框」或「密码框下方任意文本框」等盲猜兜底。
 */
export function findTotpTarget(): TotpTarget | null {
  const allInputs = Array.from(document.querySelectorAll('input')) as HTMLInputElement[]

  // 1) 优先匹配 autocomplete="one-time-code" 或精确 ID / Name
  for (const input of allInputs) {
    if (!isTotpTargetInput(input)) continue
    const ac = (input.getAttribute('autocomplete') || '').trim().toLowerCase()
    const id = (input.id || '').trim().toLowerCase()
    const name = (input.name || '').trim().toLowerCase()
    if (ac === 'one-time-code' || TOTP_EXACT_IDS.has(id) || TOTP_EXACT_NAMES.has(name)) {
      if (!looksLikeStrictSplitOtpCell(input)) return input
    }
  }

  // 2) 分格 6 位 OTP 输入框组
  const splitInputs = findSplitTotpInputs()
  if (splitInputs) return splitInputs

  // 3) 具备明确两步验证语义或专用两步验证步骤容器的单个输入框
  for (const input of allInputs) {
    if (isTotpTargetInput(input)) return input
  }

  return null
}

/**
 * 精准查找登录凭据的用户名与密码框（供手动填充与自动填充使用，排除搜索框与验证码框）。
 */
export function findLoginCredentialFields(): {
  userInput: HTMLInputElement | null
  pwInput: HTMLInputElement | null
} {
  const passwords = (
    Array.from(document.querySelectorAll('input[type="password"]')) as HTMLInputElement[]
  ).filter((el) => isVisibleInput(el) && !isTotpTargetInput(el))
  const pwInput = passwords[0] || null
  const scope: ParentNode = pwInput?.closest('form') || document
  const candidates = (Array.from(scope.querySelectorAll('input')) as HTMLInputElement[]).filter(
    (el) => {
      if (el === pwInput || !isVisibleInput(el)) return false
      const type = (el.type || 'text').toLowerCase()
      if (!['text', 'email', 'tel'].includes(type)) return false
      if (isNonAuthFormControl(el) || isSearchLikeInput(el)) return false
      if (isCaptchaLikeInput(el) || isTotpTargetInput(el) || isTriggeredVerificationCodeInput(el)) {
        return false
      }
      return true
    },
  )

  const preferred = candidates.find((el) => isAccountLikeInput(el))
  if (preferred) return { userInput: preferred, pwInput }

  if (pwInput) {
    const pwRect = pwInput.getBoundingClientRect()
    const beforePw = candidates.filter((el) => el.getBoundingClientRect().top <= pwRect.bottom + 8)
    if (beforePw.length) {
      return { userInput: beforePw[beforePw.length - 1]!, pwInput }
    }
  }
  return { userInput: candidates[0] || null, pwInput }
}

// 图片验证码检测与关联规则

function isCaptchaSize(width: number, height: number): boolean {
  return (
    width >= MIN_CAPTCHA_WIDTH &&
    width <= MAX_CAPTCHA_WIDTH &&
    height >= MIN_CAPTCHA_HEIGHT &&
    height <= MAX_CAPTCHA_HEIGHT
  )
}

export function getEffectiveImageSize(image: HTMLImageElement): { width: number; height: number } {
  const rect = image.getBoundingClientRect()
  const width =
    rect.width || image.naturalWidth || parseInt(image.getAttribute('width') || '0', 10) || 0
  const height =
    rect.height || image.naturalHeight || parseInt(image.getAttribute('height') || '0', 10) || 0
  return { width, height }
}

function getImageSrcForCheck(image: HTMLImageElement): string {
  const src = (image.currentSrc || image.src || image.getAttribute('data-src') || '').trim()
  if (!src || src.startsWith('data:image/') || src.startsWith('blob:')) return ''
  try {
    const url = new URL(src, window.location.href)
    return `${url.origin}${url.pathname}${url.search}`.toLowerCase()
  } catch {
    return src.slice(0, 200).toLowerCase()
  }
}

function elementIdentityBag(el: Element): string {
  const he = el as HTMLElement
  const cls =
    typeof he.className === 'string'
      ? he.className
      : ((he.className as { baseVal?: string } | undefined)?.baseVal ??
        he.getAttribute?.('class') ??
        '')
  return `${he.id || ''} ${cls} ${he.getAttribute?.('data-id') || ''} ${he.tagName || ''}`.toLowerCase()
}

function hasShortImageExcludeToken(element: Element): boolean {
  const id = ((element as HTMLElement).id || '').trim().toLowerCase()
  const classNames = (
    typeof (element as HTMLElement).className === 'string'
      ? (element as HTMLElement).className
      : element.getAttribute('class') || ''
  )
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  return (
    ['ad', 'ads', 'bg', 'nav'].includes(id) ||
    classNames.some((name) => ['ad', 'ads', 'bg', 'v-icon', 'el-icon', 'anticon'].includes(name))
  )
}

export function isExcludedCaptchaImage(image: HTMLImageElement): boolean {
  const tag = image.closest('nav, footer')
  if (tag) return true

  const combined = [
    getImageSrcForCheck(image),
    image.alt,
    image.title,
    elementIdentityBag(image),
  ]
    .join(' ')
    .toLowerCase()

  // 若图片自身已明确携带 captcha 专属标识（如 class="captcha-icon"），不因通用 icon 子串误排除
  const explicitSelfCaptcha = /captcha|vcode|vfcode|seccode|checkcode|regimage|imagestring|yzm|验证码|驗證碼/i.test(
    combined,
  )
  if (!explicitSelfCaptcha) {
    if (includesAny(combined, EXCLUDE_IMAGE_PATTERNS) || hasShortImageExcludeToken(image)) {
      return true
    }
  }
  if (includesAny(combined, EXCLUDE_IMAGE_ANCESTOR_PATTERNS)) return true

  let parent: HTMLElement | null = image.parentElement
  let depth = 0
  while (parent && depth < 14) {
    const bag = elementIdentityBag(parent)
    if (includesAny(bag, EXCLUDE_IMAGE_ANCESTOR_PATTERNS)) return true
    if (!explicitSelfCaptcha && (includesAny(bag, EXCLUDE_IMAGE_PATTERNS) || hasShortImageExcludeToken(parent))) {
      return true
    }
    if (/item[-_]?card|mp_site_|mp-site-|site[-_]?card|site[-_]?icon/i.test(bag)) return true
    parent = parent.parentElement
    depth++
  }
  return false
}

export function isUnlikelyCaptchaGeometry(image: HTMLImageElement): boolean {
  const nw = image.naturalWidth || 0
  const nh = image.naturalHeight || 0
  if (nw >= 200 && nh >= 200) {
    const ratio = nw / nh
    if (ratio > 0.75 && ratio < 1.35) return true
  }
  const { width, height } = getEffectiveImageSize(image)
  if (width >= 180 && height >= 180) {
    const ratio = width / height
    if (ratio > 0.8 && ratio < 1.25) return true
  }
  return false
}

export function elementMatchesCaptchaKeywords(element: Element): boolean {
  const text = [
    (element as HTMLElement).id || '',
    (element as HTMLElement).className?.toString?.() || '',
    element.getAttribute('aria-label') || '',
    element.getAttribute('data-name') || '',
    element.getAttribute('data-type') || '',
    element.getAttribute('alt') || '',
    element.getAttribute('title') || '',
    element.getAttribute('onclick') || '',
  ].join(' ')
  return includesAny(text, CAPTCHA_IMAGE_KEYWORDS) || CAPTCHA_REFRESH_HINT_REGEX.test(text)
}

export function srcContainsCaptchaKeywords(image: HTMLImageElement): boolean {
  const parts = [image.currentSrc || '', image.src || '', image.getAttribute('data-src') || '']
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('data:') && !s.startsWith('blob:'))
  if (!parts.length) return false
  return includesAny(parts.join(' '), CAPTCHA_IMAGE_KEYWORDS)
}

/**
 * 仅检查包裹图片的紧贴微容器（最多向上 2 层、容器文本不超过 48 字、内部图片不超过 2 张），
 * 防止大表单某处出现“验证码”文字时把同一表单内的普通装饰图误判为验证码图片。
 */
export function tightWrapperContainsCaptchaKeywords(image: HTMLImageElement): boolean {
  let parent = image.parentElement
  let depth = 0
  while (parent && parent !== document.body && depth < 2) {
    if (elementMatchesCaptchaKeywords(parent)) return true
    const text = (parent.textContent || '').replace(/\s+/g, ' ').trim()
    const imgCount = parent.querySelectorAll('img').length
    if (imgCount <= 2 && text.length > 0 && text.length <= 48) {
      if (CAPTCHA_REFRESH_HINT_REGEX.test(text) || includesAny(text, CAPTCHA_IMAGE_KEYWORDS)) {
        return true
      }
    }
    parent = parent.parentElement
    depth++
  }
  return false
}

export function isCaptchaInputByName(input: HTMLInputElement): boolean {
  if (isTotpTargetInput(input) || isTriggeredVerificationCodeInput(input)) return false
  if (isNonAuthFormControl(input) || isAccountLikeInput(input) || isSearchLikeInput(input)) {
    return false
  }
  const text = getInputOwnText(input)
  if (isImageCaptchaSemanticText(text)) return true
  return CAPTCHA_INPUT_KEYWORDS.some((k) => text.includes(k.toLowerCase()))
}

export function isExcludedCaptchaInput(input: HTMLInputElement): boolean {
  if (isTotpTargetInput(input)) return true
  if (isTriggeredVerificationCodeInput(input)) return true
  if (isNonAuthFormControl(input)) return true
  if (isAccountLikeInput(input) || isSearchLikeInput(input)) return true
  return false
}

export function isValidCaptchaInput(
  input: HTMLInputElement,
  options: { requireEmpty?: boolean } = {},
): boolean {
  const type = (input.type || 'text').toLowerCase()
  if (EXCLUDED_CAPTCHA_INPUT_TYPES.has(type)) return false
  if (!isVisibleInput(input)) return false
  if (options.requireEmpty && input.value.trim() !== '') return false
  if (isExcludedCaptchaInput(input)) return false
  // 无明确验证码语义的 number 输入框（如端口、数量）一律排除
  if (type === 'number' && !isCaptchaInputByName(input)) return false
  const rect = input.getBoundingClientRect()
  if (rect.width > 420) return false
  return true
}

/**
 * 检查无验证码关键词的裸输入框是否拥有与验证码无关的明确人类标签（异义标签一票否决）：
 * 若输入框的 placeholder / label 非空，且不含验证码、校验、code、字符、计算结果等任何提示，则必为其他业务字段。
 */
function hasUnrelatedExplicitFieldHint(input: HTMLInputElement): boolean {
  if (isCaptchaInputByName(input)) return false
  const hint = getInputHumanHintText(input)
  const name = (input.name || '').trim().toLowerCase()
  if (!hint) return false
  const plausibleGenericCaptchaHint =
    /验证|驗證|校验|校驗|图形|圖形|图片|圖片|字符|字母|数字|计算|計算|算术|算術|结果|結果|答案|右图|右圖|下图|下圖|左图|左圖|图中|圖中|\b(?:code|captcha|verify|check|security|auth|char|math|result|answer)\b/i
  if (plausibleGenericCaptchaHint.test(hint)) return false
  if (/^(?:code|vcode|authcode|verify|chk|regcode|door)$/i.test(name) && hint.length <= 6) {
    return false
  }
  return true
}

function shareCompatibleFormScope(a: Element, b: Element): boolean {
  const formA = a.closest('form')
  const formB = b.closest('form')
  if (formA || formB) return formA === formB
  return true
}

function getSharedLocalContainerDepth(a: Element, b: Element, maxDepth = 4): number | null {
  let curr: Element | null = a.parentElement
  let depth = 1
  while (curr && curr !== document.body && curr !== document.documentElement && depth <= maxDepth) {
    if (curr.contains(b)) return depth
    curr = curr.parentElement
    depth++
  }
  return null
}

function getRectEdgeGap(a: DOMRect, b: DOMRect): { dx: number; dy: number; centerDist: number } {
  const dx = a.right < b.left ? b.left - a.right : b.right < a.left ? a.left - b.right : 0
  const dy = a.bottom < b.top ? b.top - a.bottom : b.bottom < a.top ? a.top - b.bottom : 0
  const ax = a.left + a.width / 2
  const ay = a.top + a.height / 2
  const bx = b.left + b.width / 2
  const by = b.top + b.height / 2
  return { dx, dy, centerDist: Math.hypot(ax - bx, ay - by) }
}

function scoreCaptchaInputCandidate(input: HTMLInputElement, captchaRect: DOMRect): number {
  if (isExcludedCaptchaInput(input)) return Number.POSITIVE_INFINITY
  const inputRect = input.getBoundingClientRect()
  const { centerDist } = getRectEdgeGap(captchaRect, inputRect)
  const text = getInputOwnText(input)
  let bonus = 0
  if (isCaptchaInputByName(input)) bonus += 120
  if ((text.includes('验证码') || text.includes('驗證碼')) && !isTotpSemanticText(text)) bonus += 80
  if (
    text.includes('图形') ||
    text.includes('圖形') ||
    text.includes('图片码') ||
    text.includes('圖片碼') ||
    text.includes('校验码') ||
    text.includes('校驗碼') ||
    text.includes('imagestring')
  ) {
    bonus += 60
  }
  return centerDist - bonus
}

/**
 * 为候选验证码图片查找关联的验证码输入框：
 * 1) 强制同 `<form>` 作用域（杜绝顶栏图片与表单内输入框跨区配对）；
 * 2) 明确验证码语义输入框也必须在合理近距（共享 4 层局部容器且中心距 <= 300px，或边缘间距极近）；
 * 3) 无明确验证码语义的裸输入框仅在无异义业务标签、图片自身具强验证码特征、且同处 3 层紧凑容器紧挨图片时才允许关联。
 */
export function findRelatedCaptchaInput(
  image: HTMLImageElement,
  options: { requireEmpty?: boolean } = {},
): HTMLInputElement | null {
  const captchaRect = image.getBoundingClientRect()
  const imageHasOwnSemantics =
    elementMatchesCaptchaKeywords(image) ||
    srcContainsCaptchaKeywords(image) ||
    tightWrapperContainsCaptchaKeywords(image)

  const allInputs = (Array.from(document.querySelectorAll('input')) as HTMLInputElement[]).filter(
    (input) =>
      isValidCaptchaInput(input, options) && shareCompatibleFormScope(image, input),
  )

  // 1) 优先匹配近距离内具备明确图形验证码语义的输入框
  let bestNamed: HTMLInputElement | null = null
  let bestNamedScore = Infinity
  for (const input of allInputs) {
    if (!isCaptchaInputByName(input)) continue
    const inputRect = input.getBoundingClientRect()
    const { dx, dy, centerDist } = getRectEdgeGap(captchaRect, inputRect)
    const sharedDepth = getSharedLocalContainerDepth(image, input, 4)
    const spatiallyClose =
      (dx <= 180 && dy <= 70) || (sharedDepth !== null && centerDist <= 300)
    if (!spatiallyClose) continue

    const score = scoreCaptchaInputCandidate(input, captchaRect)
    if (score < bestNamedScore) {
      bestNamedScore = score
      bestNamed = input
    }
  }
  if (bestNamed) return bestNamed

  // 2) 图片自身不具备任何验证码特征时，绝不关联无验证码语义的普通输入框
  if (!imageHasOwnSemantics) return null

  // 3) 图片自身具备明确验证码特征时，仅在紧凑局部容器（<=3 层）内关联紧贴的无异义输入框
  let bestTight: HTMLInputElement | null = null
  let bestTightDist = Infinity
  for (const input of allInputs) {
    if (hasUnrelatedExplicitFieldHint(input)) continue
    const sharedDepth = getSharedLocalContainerDepth(image, input, 3)
    if (sharedDepth === null) continue

    // 校验共享容器不是包含大量普通字段的大表单
    let sharedContainer: Element | null = image.parentElement
    for (let i = 1; i < sharedDepth && sharedContainer; i++) {
      sharedContainer = sharedContainer.parentElement
    }
    if (sharedContainer) {
      const visibleTextInputs = (
        Array.from(sharedContainer.querySelectorAll('input')) as HTMLInputElement[]
      ).filter((el) => isValidCaptchaInput(el))
      if (visibleTextInputs.length > 2) continue
    }

    const inputRect = input.getBoundingClientRect()
    const { dx, dy, centerDist } = getRectEdgeGap(captchaRect, inputRect)
    const adjacent =
      (dx <= 120 && Math.abs(inputRect.top - captchaRect.top) <= 60) ||
      (dy <= 70 && Math.abs(inputRect.left - captchaRect.left) <= 120)
    if (!adjacent) continue

    if (centerDist < bestTightDist) {
      bestTightDist = centerDist
      bestTight = input
    }
  }

  return bestTight
}

export function isLikelyCaptchaImage(
  image: HTMLImageElement,
  options: { requireEmptyInput?: boolean } = {},
): boolean {
  const { width, height } = getEffectiveImageSize(image)
  if (!isCaptchaSize(width, height)) return false
  if (!isVisibleElement(image)) return false
  if (isExcludedCaptchaImage(image)) return false
  if (isUnlikelyCaptchaGeometry(image)) return false

  if (elementMatchesCaptchaKeywords(image)) return true
  if (srcContainsCaptchaKeywords(image)) return true
  if (tightWrapperContainsCaptchaKeywords(image)) return true

  // 无关键词图片（如纯 data:/blob: 验证码）必须是典型横长条比例（>= 1.35），且紧贴明确的图形验证码输入框
  if (height > 0 && width / height < 1.35) return false
  const sharedFormItem = findRelatedCaptchaInput(image, {
    requireEmpty: options.requireEmptyInput,
  })
  if (sharedFormItem && isCaptchaInputByName(sharedFormItem)) {
    const depth = getSharedLocalContainerDepth(image, sharedFormItem, 3)
    const { dx, dy } = getRectEdgeGap(
      image.getBoundingClientRect(),
      sharedFormItem.getBoundingClientRect(),
    )
    return depth !== null && dx <= 120 && dy <= 60
  }
  return false
}

export function calculateCaptchaConfidence(
  image: HTMLImageElement,
  relatedInput?: HTMLInputElement | null,
): number {
  let score = 0
  if (elementMatchesCaptchaKeywords(image)) score += 30
  if (srcContainsCaptchaKeywords(image)) score += 25
  if (tightWrapperContainsCaptchaKeywords(image)) score += 15
  const related = relatedInput ?? findRelatedCaptchaInput(image)
  if (related) score += 25
  if (related && isCaptchaInputByName(related)) score += 20
  const { width, height } = getEffectiveImageSize(image)
  if (isCaptchaSize(width, height)) score += 10
  return Math.min(score, 100)
}

export function getCaptchaImageSrc(image: HTMLImageElement): string {
  return (
    image.currentSrc ||
    image.src ||
    image.getAttribute('data-src') ||
    image.style.backgroundImage?.match(/url\(["']?([^"')]+)["']?\)/)?.[1] ||
    ''
  )
}

export function detectCaptchaCandidate(options: {
  requireEmptyInput?: boolean
  isBlockedCandidate?: (image: HTMLImageElement, imageSrc: string, input: HTMLInputElement) => boolean
} = {}): DetectedCaptchaCandidate | null {
  const requireEmpty = options.requireEmptyInput ?? true
  const candidates = (Array.from(document.querySelectorAll('img')) as HTMLImageElement[])
    .filter((img) => isLikelyCaptchaImage(img, { requireEmptyInput: requireEmpty }))
    .map((image) => {
      const input = findRelatedCaptchaInput(image, { requireEmpty })
      return {
        image,
        input,
        confidence: calculateCaptchaConfidence(image, input),
        imageSrc: getCaptchaImageSrc(image),
      }
    })
    .filter((item): item is DetectedCaptchaCandidate => {
      if (!item.input || !item.imageSrc) return false
      if (!isValidCaptchaInput(item.input, { requireEmpty })) return false
      if (isExcludedCaptchaImage(item.image) || isUnlikelyCaptchaGeometry(item.image)) return false
      if (item.confidence < MIN_CAPTCHA_CONFIDENCE) return false
      const semantic =
        elementMatchesCaptchaKeywords(item.image) ||
        srcContainsCaptchaKeywords(item.image) ||
        tightWrapperContainsCaptchaKeywords(item.image) ||
        isCaptchaInputByName(item.input)
      if (!semantic) return false
      if (options.isBlockedCandidate?.(item.image, item.imageSrc, item.input)) return false
      return true
    })
    .sort((a, b) => b.confidence - a.confidence)

  return candidates[0] || null
}
