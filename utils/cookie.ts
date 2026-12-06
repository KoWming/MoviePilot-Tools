// 浏览器 Cookie 读写、RFC 6265 作用域归并与鉴权会话判定
import { hostnameOf } from './url'
import type { BrowserSessionInfo } from '../core/types'

/** 读取指定域下某名称的 Cookie 值 */
export async function getCookie(domain: string, name: string): Promise<string | null> {
  return new Promise((resolve) => {
    chrome.cookies.get({ url: normalizeUrl(domain), name }, (cookie) => {
      resolve(cookie?.value ?? null)
    })
  })
}

/** 设置 Cookie（会话级） */
export async function setCookie(
  domain: string,
  name: string,
  value: string,
): Promise<void> {
  return new Promise((resolve) => {
    chrome.cookies.set({ url: normalizeUrl(domain), name, value }, () => resolve())
  })
}

/** 删除 Cookie */
export async function removeCookie(domain: string, name: string): Promise<void> {
  return new Promise((resolve) => {
    chrome.cookies.remove({ url: normalizeUrl(domain), name }, () => resolve())
  })
}

function normalizeUrl(domain: string): string {
  const trimmed = (domain || '').trim()
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  const d = trimmed.replace(/\/.*$/, '')
  return `https://${d}`
}

function isCookieExpired(cookie: { expirationDate?: number }, nowSec = Date.now() / 1000): boolean {
  return typeof cookie.expirationDate === 'number' && cookie.expirationDate <= nowSec
}

function cookiePathMatchesTarget(cookiePath?: string, targetPathname = '/'): boolean {
  const cp = (cookiePath || '/').trim() || '/'
  const tp = (targetPathname || '/').trim() || '/'
  if (cp === '/') return true
  if (tp === cp) return true
  const prefix = cp.endsWith('/') ? cp : `${cp}/`
  return tp.startsWith(prefix)
}

/**
 * 计算单条 Cookie 的覆盖优先级（值越大越具体，在 Map 归并时后写胜出）：
 * 1) host-only 优先于父域 Domain Cookie；
 * 2) 域名越长（子域越具体）优先级越高；
 * 3) 路径越具体优先级越高。
 */
function cookieSpecificityScore(cookie: {
  domain?: string
  hostOnly?: boolean
  path?: string
  expirationDate?: number
}): number {
  const cleanDomain = (cookie.domain || '').replace(/^\./, '').toLowerCase()
  const hostBonus = cookie.hostOnly ? 10000 : 0
  const domainLenBonus = cleanDomain.length * 100
  const pathLenBonus = ((cookie.path || '/').length || 1)
  return hostBonus + domainLenBonus + pathLenBonus
}

function mergeCookiesBySpecificity(
  cookies: Array<{
    name?: string
    value?: string
    domain?: string
    hostOnly?: boolean
    path?: string
    expirationDate?: number
  }>,
  targetPathname = '/',
): Map<string, string> {
  const nowSec = Date.now() / 1000
  const valid = cookies.filter((c) => {
    const name = (c.name || '').trim()
    if (!name || c.value === undefined) return false
    if (isIgnoredCookieValue(c.value)) return false
    if (isCookieExpired(c, nowSec)) return false
    if (!cookiePathMatchesTarget(c.path, targetPathname)) return false
    return true
  })

  valid.sort((a, b) => {
    const diff = cookieSpecificityScore(a) - cookieSpecificityScore(b)
    if (diff !== 0) return diff
    return (a.expirationDate || 0) - (b.expirationDate || 0)
  })

  const map = new Map<string, string>()
  for (const c of valid) {
    const name = (c.name || '').trim()
    const value = (c.value ?? '').trim()
    if (name && !isIgnoredCookieValue(value)) {
      map.set(name, value)
    }
  }
  return map
}

export function serializeCookieMap(map: Map<string, string>): string {
  return [...map.entries()]
    .filter(([k, v]) => !!k && !isIgnoredCookieValue(v))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
}

/** 读取某 URL 或主机名下全部生效 Cookie，按 RFC 6265 具体度去重后拼接为请求头格式字符串 */
export async function getDomainCookies(url: string): Promise<string> {
  const trimmed = (url || '').trim()
  if (!trimmed) return ''
  const host = hostnameOf(trimmed) || trimmed.replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  if (!host) return ''

  const targetUrl =
    trimmed.startsWith('http://') || trimmed.startsWith('https://')
      ? trimmed
      : `https://${host}/`

  let targetPathname = '/'
  try {
    targetPathname = new URL(targetUrl).pathname || '/'
  } catch {
    targetPathname = '/'
  }

  const [fromUrl, fromDomain] = await Promise.all([
    new Promise<chrome.cookies.Cookie[]>((resolve) => {
      try {
        if (!chrome?.cookies?.getAll) return resolve([])
        chrome.cookies.getAll({ url: targetUrl }, (c) => resolve(c ?? []))
      } catch {
        resolve([])
      }
    }),
    new Promise<chrome.cookies.Cookie[]>((resolve) => {
      try {
        if (!chrome?.cookies?.getAll) return resolve([])
        chrome.cookies.getAll({ domain: host }, (c) => resolve(c ?? []))
      } catch {
        resolve([])
      }
    }),
  ])

  // 仅保留能够覆盖当前 host（禁止把其他兄弟子域的 Cookie 混入当前 host）的项，且 fromUrl 后合入保持最高优
  const applicableFromDomain = fromDomain.filter((c) => {
    const cd = (c.domain || '').toLowerCase()
    if (!cd) return false
    if (c.hostOnly) return cd.replace(/^\./, '') === host.toLowerCase()
    return cookieStrictDomainMatchesHost(cd, host)
  })

  const merged = mergeCookiesBySpecificity([...applicableFromDomain, ...fromUrl], targetPathname)
  return serializeCookieMap(merged)
}

/** 写入结果：是否全部成功 + 失败项名称（用于精确反馈） */
export interface SetCookieResult {
  ok: boolean
  failed: string[]
}

export interface SetDomainCookiesOptions {
  /**
   * 覆盖模式下清理作用于目标站点（含 www 对偶域）但不在服务端 Cookie 列表中的残留鉴权 Cookie，
   * 避免覆盖后因残留旧会话键继续触发 CK 差异。
   */
  pruneExtraAuthCookies?: boolean
}

function wwwCounterpartHost(host: string): string | null {
  const h = host.trim().toLowerCase()
  if (!h || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) return null
  if (h.startsWith('www.')) return h.slice(4) || null
  // 仅对裸域（如 pt.org / example.co.uk）生成 www. 对偶，不对已带业务子域（如 kp.m-team.cc）加 www.
  const parts = h.split('.')
  if (parts.length === 2 || (parts.length === 3 && parts[1]!.length <= 3)) {
    return `www.${h}`
  }
  return null
}

/**
 * 将服务端 Cookie 精确覆盖写入浏览器对应 host。
 * 服务端仅提供 Cookie 请求头，不含 Domain/Path 等 Set-Cookie 元数据，因此统一写为 host-only、path=/，
 * 确保站点自身未带 Domain 的退出响应能够正常删除登录 Cookie。
 */
export async function setDomainCookies(
  url: string,
  cookies: Record<string, string>,
  options: SetDomainCookiesOptions = {},
): Promise<SetCookieResult> {
  const host = hostnameOf(url)
  const cleanCookies: Record<string, string> = {}
  for (const [rawName, rawVal] of Object.entries(cookies || {})) {
    const name = rawName.trim()
    const val = (rawVal ?? '').trim()
    if (!name || isIgnoredCookieValue(val)) continue
    cleanCookies[name] = val
  }

  if (!host) return { ok: false, failed: Object.keys(cleanCookies) }
  const targetNames = Object.keys(cleanCookies)
  if (!targetNames.length) return { ok: true, failed: [] }

  const isExplicitHttp = /^http:\/\//i.test((url || '').trim())
  const scheme = isExplicitHttp ? 'http' : 'https'
  const setUrl = `${scheme}://${host}/`

  const rootLookupDomain = siteKeyOf(host) || host
  const existing = await new Promise<chrome.cookies.Cookie[]>((resolve) =>
    chrome.cookies.getAll({ domain: rootLookupDomain }, (c) => resolve(c ?? [])),
  )
  const failed = new Set<string>()
  const counterpart = wwwCounterpartHost(host)

  // 删除会作用于目标 host（及 www 对偶域）的全部同名变体；
  // 开启 pruneExtraAuthCookies 时一并移除不在服务端配置中的多余旧鉴权 Cookie（保留主题/语言等偏好项）。
  const toRemove = existing.filter((c) => {
    const affectsHost =
      cookieDomainMatchesHost(c.domain, host) ||
      (counterpart ? cookieDomainMatchesHost(c.domain, counterpart) : false)
    if (!affectsHost) return false
    if (targetNames.includes(c.name)) return true
    if (options.pruneExtraAuthCookies && isAuthCookieName(c.name)) return true
    return false
  })

  for (const c of toRemove) {
    const cookieHost = c.domain.replace(/^\./, '')
    const removeUrl = `${c.secure ? 'https' : 'http'}://${cookieHost}${c.path || '/'}`
    const removed = await new Promise<boolean>((resolve) => {
      chrome.cookies.remove(
        { url: removeUrl, name: c.name, storeId: c.storeId },
        (details) => resolve(!chrome.runtime.lastError && !!details),
      )
    })
    if (!removed && targetNames.includes(c.name)) failed.add(c.name)
  }

  // 默认有效期 15 天（秒），使覆盖的登录态跨浏览器重启保留。
  const now = Math.floor(Date.now() / 1000)
  const defaultExpiry = now + 15 * 24 * 60 * 60
  for (const name of targetNames) {
    const prev = existing.find(
      (c) =>
        c.name === name &&
        c.hostOnly &&
        c.domain.toLowerCase() === host.toLowerCase() &&
        c.path === '/',
    )
    const mustSecure = !isExplicitHttp || /^__(?:Secure|Host)-/i.test(name)
    const opts: chrome.cookies.SetDetails = {
      url: mustSecure ? `https://${host}/` : setUrl,
      name,
      value: cleanCookies[name] ?? '',
      path: '/',
      secure: mustSecure,
      expirationDate:
        prev?.expirationDate && prev.expirationDate > now
          ? prev.expirationDate
          : defaultExpiry,
    }
    if (prev?.sameSite && (!isExplicitHttp || prev.sameSite !== 'no_restriction')) {
      opts.sameSite = prev.sameSite
    }
    if (prev?.storeId) opts.storeId = prev.storeId

    const setOk = await new Promise<boolean>((resolve) =>
      chrome.cookies.set(opts, (cookie) =>
        resolve(
          !chrome.runtime.lastError &&
            !!cookie &&
            cookie.hostOnly &&
            cookie.domain.toLowerCase() === host.toLowerCase() &&
            cookie.path === '/',
        ),
      ),
    )
    if (!setOk) failed.add(name)
  }

  // 直接按 Cookie 元数据回读，确保每个名称仅剩一个可作用于目标 URL 的 host-only 根路径 Cookie。
  const verifyUrl = !isExplicitHttp ? `https://${host}/` : setUrl
  const actual = await new Promise<chrome.cookies.Cookie[]>((resolve) =>
    chrome.cookies.getAll({ url: verifyUrl }, (c) => resolve(c ?? [])),
  )
  for (const name of targetNames) {
    const matched = actual.filter((c) => c.name === name)
    const valid = matched.filter(
      (c) =>
        c.value === cleanCookies[name] &&
        c.hostOnly &&
        c.domain.toLowerCase() === host.toLowerCase() &&
        c.path === '/',
    )
    if (matched.length !== 1 || valid.length !== 1) failed.add(name)
  }
  return { ok: failed.size === 0, failed: [...failed] }
}

/** 删除某 URL 主机名下全部 Cookie，返回删除数量 */
export async function clearDomainCookies(url: string): Promise<number> {
  const host = hostnameOf(url)
  if (!host) return 0
  const rootDomain = siteKeyOf(host) || host
  const existing = await new Promise<chrome.cookies.Cookie[]>((resolve) =>
    chrome.cookies.getAll({ domain: rootDomain }, (c) => resolve(c ?? [])),
  )
  let n = 0
  for (const c of existing) {
    if (!cookieDomainMatchesHost(c.domain, host)) continue
    const d = c.domain.replace(/^\./, '')
    const u = `${c.secure ? 'https' : 'http'}://${d}${c.path || '/'}`
    await new Promise<void>((resolve) =>
      chrome.cookies.remove({ url: u, name: c.name, storeId: c.storeId }, () => resolve()),
    )
    n++
  }
  return n
}

function isIgnoredCookieValue(value?: string): boolean {
  const v = (value ?? '').trim()
  return !v || v.toLowerCase() === 'deleted'
}

/** Cookie 字符串解析为键值对（忽略空值与 deleted 清除占位值） */
export function parseCookies(str: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!str) return out
  for (const part of str.split(/[;\n]/)) {
    const t = part.trim()
    const i = t.indexOf('=')
    if (i > 0) {
      const name = t.slice(0, i).trim()
      const val = t.slice(i + 1).trim()
      if (name && !isIgnoredCookieValue(val)) {
        out[name] = val
      }
    }
  }
  return out
}

/** 规范化 Cookie 字符串为 Map（忽略空格/换行/顺序差异及失效空值） */
export function normalizeCookies(str: string): Map<string, string> {
  const m = new Map<string, string>()
  if (!str) return m
  for (const part of str.split(/[;\n]/)) {
    const t = part.trim()
    if (!t) continue
    const i = t.indexOf('=')
    if (i <= 0) continue
    const name = t.slice(0, i).trim()
    const val = t.slice(i + 1).trim()
    if (name && !isIgnoredCookieValue(val)) {
      m.set(name, val)
    }
  }
  return m
}

// 鉴权会话与站点域名匹配

/**
 * CDN / WAF 反爬挑战 / CSRF 滚动防伪令牌 / 统计埋点 / 负载均衡路由 / 界面偏好类 Cookie：
 * 此类键在每次页面访问或请求响应中会自动刷新，不构成持久登录凭证，且不应触发假「CK差异」。
 */
const NOISE_COOKIE_RE =
  /^(?:cf_clearance|__cf_bm|__cflb|__cfduid|__cfruid|_cfuvid|cf_chl_|cf_ob_info|cf_use_ob|acw_tc$|acw_sc__|cdn_sec_tc$|tgw_l7_route$|SERVERID$|SRV_ID$|XSRF-TOKEN$|xsrf[-_]?token$|_xsrf$|csrf[-_]?token$|csrftoken$|_csrf(?:[-_]?token)?$|anti[-_]?csrf$|_ga(?:_|$)|_gid$|_gat|_gcl_|_fbp$|_ym_|_hj|AMP_TOKEN|__utm|utm_|NID$|IDE$|fr$|hm_lvt_|hm_lpvt_|_clck|_clsk|_pk_id|_pk_ses|sajssdk_|sensorsdata|umami|mp_.*_mixpanel|theme$|skin$|lang$|language$|locale$|sidebar_|dark[-_]?mode$|color[-_]?scheme$|tz$|timezone$)/i

/**
 * 鉴权类 Cookie 名（覆盖 NexusPHP、Gazelle、Unit3D、Discuz、Laravel、通用 Session/JWT 等）：
 * 判断前必先通过 `!isNoiseCookieName`，确保 `XSRF-TOKEN` / `csrf_token` 等不会误入。
 */
const AUTH_COOKIE_RE =
  /^(?:c_secure_|nexusphp_|PHPSESS|laravel_session|JSESSIONID|ASP\.NET_SessionId|tp$|keeplogged$)|(?:^|[-_])(?:uid|pass|auth|session|sess|token|jwt|sid|login|passport|remember|user|member|passkey|saltkey)(?:[-_]|$)|^remember_web_/i

/** 主机名规范化：小写、去端口、去前导 www. */
export function siteKeyOf(input?: string): string {
  if (!input) return ''
  let s = input.trim().toLowerCase()
  if (!s) return ''
  if (s.includes('://') || s.includes('/')) {
    s = hostnameOf(s) || s
  }
  s = s.replace(/^\.+/, '').replace(/:\d+$/, '')
  if (s.startsWith('www.')) s = s.slice(4)
  return s
}

/** 提取保留子域（含 www.）的精确小写主机名 */
export function exactHostOf(input?: string): string {
  if (!input) return ''
  let s = input.trim().toLowerCase()
  if (!s) return ''
  if (s.includes('://') || s.includes('/')) {
    s = hostnameOf(s) || s
  }
  return s.replace(/^\.+/, '').replace(/:\d+$/, '')
}

/** 登记 domain / url host / www 变体，用于已配置覆盖集 */
export function expandDomainKeys(input?: string): string[] {
  const base = siteKeyOf(input)
  if (!base) return []
  const keys = new Set<string>([base, `www.${base}`])
  const exact = exactHostOf(input)
  if (exact) keys.add(exact)
  return [...keys]
}

/** 严格按 RFC 6265 判断某个 Domain Cookie 是否会发送给目标精确主机名 targetHost */
function cookieStrictDomainMatchesHost(cookieDomain: string, targetHost: string): boolean {
  const cd = (cookieDomain || '').replace(/^\./, '').toLowerCase()
  const th = targetHost.replace(/^\./, '').toLowerCase()
  if (!cd || !th) return false
  return th === cd || th.endsWith(`.${cd}`)
}

/** cookie.domain（可带点）是否覆盖目标 host：相等、父域覆盖子域或 www ↔ 裸域对偶 */
export function cookieDomainMatchesHost(cookieDomain: string, host: string): boolean {
  const cd = (cookieDomain || '').replace(/^\./, '').toLowerCase()
  const exactH = exactHostOf(host)
  const h = siteKeyOf(host) || exactH
  if (!cd || !h) return false
  if (exactH && (cd === exactH || exactH.endsWith(`.${cd}`))) return true
  if (cd === h || h.endsWith(`.${cd}`)) return true
  if (cd === `www.${h}` || h === `www.${cd}`) return true
  const nakedCd = cd.startsWith('www.') ? cd.slice(4) : cd
  const nakedH = h.startsWith('www.') ? h.slice(4) : h
  if (nakedCd === nakedH) return true
  if (nakedH.endsWith(`.${nakedCd}`)) return true
  return false
}

export function isNoiseCookieName(name: string): boolean {
  return NOISE_COOKIE_RE.test(name.trim())
}

/** 过滤掉纯噪声/统计/动态防伪令牌类 Cookie */
export function filterMeaningfulCookies(map: Map<string, string>): Map<string, string> {
  const result = new Map<string, string>()
  for (const [k, v] of map) {
    if (!isNoiseCookieName(k) && !isIgnoredCookieValue(v)) {
      result.set(k, v)
    }
  }
  return result
}

export function isAuthCookieName(name: string): boolean {
  const n = name.trim()
  if (!n || isNoiseCookieName(n)) return false
  return AUTH_COOKIE_RE.test(n)
}

/** Cookie 头字符串是否含鉴权类 Cookie */
export function hasValidBrowserSession(cookieHeader?: string): boolean {
  if (!cookieHeader?.trim()) return false
  for (const name of normalizeCookies(cookieHeader).keys()) {
    if (isAuthCookieName(name)) return true
  }
  return false
}

/**
 * 浏览器与 MP 已配置 Cookie 是否存在同名、非噪声项。
 * 部分站点使用自定义或哈希 Cookie 名，无法仅靠通用 AUTH_COOKIE_RE 判断。
 */
export function hasConfiguredCookieNameMatch(
  serverCookie?: string,
  browserCookie?: string,
): boolean {
  const serverNames = new Set(
    [...normalizeCookies(serverCookie || '').keys()].filter((name) => !isNoiseCookieName(name)),
  )
  if (!serverNames.size) return false
  for (const name of normalizeCookies(browserCookie || '').keys()) {
    if (!isNoiseCookieName(name) && serverNames.has(name)) return true
  }
  return false
}

/** 任意非空 Cookie 痕迹（B2）；B1 请用 hasValidBrowserSession */
export function hasBrowserTrace(cookieHeader?: string): boolean {
  return normalizeCookies(cookieHeader || '').size > 0
}

export interface BrowserCookieEntry {
  name: string
  value: string
  domain: string
  hostOnly: boolean
  path: string
  expirationDate?: number
}

export type BrowserSessionMap = Map<string, BrowserSessionInfo> & {
  __rawEntries?: BrowserCookieEntry[]
}

/**
 * 将 chrome.cookies 列表归并为 domainKey → 会话信息，同时保留原始 Cookie 元数据供精确主机名按 RFC 6265 优先级计算。
 */
export function buildBrowserCookieMap(
  cookies: Array<{
    domain?: string
    name?: string
    value?: string
    hostOnly?: boolean
    path?: string
    expirationDate?: number
  }>,
): BrowserSessionMap {
  const nowSec = Date.now() / 1000
  const rawEntries: BrowserCookieEntry[] = []
  const byDomain = new Map<string, BrowserCookieEntry[]>()

  for (const c of cookies) {
    const rawDomain = (c.domain || '').trim().toLowerCase()
    const cleanDomain = rawDomain.replace(/^\./, '')
    if (!cleanDomain || !cleanDomain.includes('.')) continue
    const name = (c.name || '').trim()
    if (!name || c.value === undefined) continue
    if (isIgnoredCookieValue(c.value)) continue
    if (isCookieExpired(c, nowSec)) continue
    const path = (c.path || '/').trim() || '/'
    const hostOnly = typeof c.hostOnly === 'boolean' ? c.hostOnly : !rawDomain.startsWith('.')

    const entry: BrowserCookieEntry = {
      name,
      value: c.value.trim(),
      domain: cleanDomain,
      hostOnly,
      path,
      expirationDate: c.expirationDate,
    }
    rawEntries.push(entry)

    let bucket = byDomain.get(cleanDomain)
    if (!bucket) {
      bucket = []
      byDomain.set(cleanDomain, bucket)
    }
    bucket.push(entry)
  }

  const map: BrowserSessionMap = new Map()
  map.__rawEntries = rawEntries

  for (const [domain, entries] of byDomain) {
    const merged = mergeCookiesBySpecificity(entries, '/')
    const names = [...merged.keys()]
    const cookieHeader = serializeCookieMap(merged)
    const hasAuth = names.some(isAuthCookieName)
    map.set(domain, {
      cookieHeader,
      names,
      hasAuthSession: hasAuth,
      hasTrace: hasAuth,
    })
  }
  return map
}

/**
 * 针对精确目标主机名与路径（如 `https://club.hares.top/`）计算浏览器实际发送的去重会话：
 * 子域 host-only Cookie 自动合并父域 `.hares.top` Cookie，且同名键由更具体的子域胜出，绝不混入其他兄弟子域 Cookie。
 */
export function sessionForExactUrlOrHost(
  map: BrowserSessionMap,
  urlOrHost: string,
): BrowserSessionInfo {
  const trimmed = (urlOrHost || '').trim()
  const exactHost = exactHostOf(trimmed)
  if (!exactHost) {
    return { cookieHeader: '', names: [], hasAuthSession: false, hasTrace: false }
  }

  let targetPathname = '/'
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      targetPathname = new URL(trimmed).pathname || '/'
    } catch {
      targetPathname = '/'
    }
  }

  const rawEntries = map.__rawEntries
  if (Array.isArray(rawEntries)) {
    const applicable = rawEntries.filter((entry) => {
      if (entry.hostOnly) return entry.domain === exactHost
      return cookieStrictDomainMatchesHost(entry.domain, exactHost)
    })
    const merged = mergeCookiesBySpecificity(applicable, targetPathname)
    const names = [...merged.keys()]
    const cookieHeader = serializeCookieMap(merged)
    const hasAuth = names.some(isAuthCookieName)
    return {
      cookieHeader,
      names,
      hasAuthSession: hasAuth,
      hasTrace: hasAuth || names.length > 0,
    }
  }

  return sessionForHost(map, exactHost)
}

/** 按 host 聚合匹配父域及 www 对偶域的去重 Cookie 头与鉴权标记 */
export function sessionForHost(map: BrowserSessionMap, host: string): BrowserSessionInfo {
  const exactH = exactHostOf(host)
  const h = siteKeyOf(host)
  if (!h && !exactH) {
    return { cookieHeader: '', names: [], hasAuthSession: false, hasTrace: false }
  }

  const rawEntries = map.__rawEntries
  if (Array.isArray(rawEntries)) {
    const target = exactH || h
    const counterpart = wwwCounterpartHost(target)
    const applicable = rawEntries.filter((entry) => {
      if (entry.hostOnly) {
        return entry.domain === target || (counterpart ? entry.domain === counterpart : false)
      }
      return (
        cookieStrictDomainMatchesHost(entry.domain, target) ||
        (counterpart ? cookieStrictDomainMatchesHost(entry.domain, counterpart) : false)
      )
    })
    const merged = mergeCookiesBySpecificity(applicable, '/')
    const names = [...merged.keys()]
    const cookieHeader = serializeCookieMap(merged)
    const hasAuth = names.some(isAuthCookieName)
    return {
      cookieHeader,
      names,
      hasAuthSession: hasAuth,
      hasTrace: hasAuth,
    }
  }

  // 无原始元数据时的 Map 归并兜底（按域名长度升序合并，保证具体子域覆盖父域）
  const matchedEntries = [...map.entries()]
    .filter(([domain]) => cookieDomainMatchesHost(domain, exactH || h))
    .sort(([d1], [d2]) => d1.length - d2.length)

  const mergedMap = new Map<string, string>()
  let hasAuth = false
  for (const [, info] of matchedEntries) {
    for (const [k, v] of normalizeCookies(info.cookieHeader)) {
      mergedMap.set(k, v)
    }
    if (info.hasAuthSession) hasAuth = true
  }
  const names = [...mergedMap.keys()]
  if (!hasAuth) hasAuth = names.some(isAuthCookieName)
  const cookieHeader = serializeCookieMap(mergedMap)
  return {
    cookieHeader,
    names,
    hasAuthSession: hasAuth,
    hasTrace: hasAuth,
  }
}
