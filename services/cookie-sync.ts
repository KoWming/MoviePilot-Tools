// Cookie/UA 自动更新：读取浏览器各站点有效会话 Cookie/UA，同步到 MP 服务器站点配置
// Cookie 和 UA 在每日首次运行及配置的固定间隔到期时更新。
import { STORAGE_KEYS, storageGet, storageSet } from '../core/storage'
import {
  fetchSites,
  hasCookieDiff,
  hasUADiff,
  isApiSite,
  loadDisableState,
  loadUpdateDisableState,
  resolveEffectiveSiteBrowserCookie,
  syncSiteToServer,
} from './site-manage'
import { loadCustomDomainAliases } from './site-domain-alias'
import { ALARM, reconfigureAlarm } from '../core/alarms'
import { hasConfiguredCookieNameMatch, hasValidBrowserSession } from '../utils/cookie'

export interface CookieUaSkipDetail {
  /** 站点被手动禁用 */
  disabled: number
  /** 站点关闭了自动更新 */
  updateDisabled: number
  /** API 站点，没有浏览器 Cookie */
  api: number
  /** 没有读到登录态 */
  noCookie: number
  /** Cookie/UA 与服务端一致 */
  noDiff: number
}

export interface CookieUaFailure {
  name: string
  message: string
}

export interface CookieUaSyncResult {
  updated: number
  skipped: number
  skippedDetail: CookieUaSkipDetail
  failed: CookieUaFailure[]
}

export interface CookieUaConfig {
  /** 每日首次打开/扩展启动时自动更新（推荐） */
  dailyFirstEnabled: boolean
  /** 按间隔定时更新 */
  intervalEnabled: boolean
  /** 定时间隔（分钟） */
  intervalMinutes: number
}

/** Cookie 和 UA 自动更新的可选间隔。 */
export const COOKIE_UA_INTERVAL_PRESETS = [
  { label: '30 分钟', value: 30 },
  { label: '1 小时', value: 60 },
  { label: '3 小时', value: 180 },
  { label: '6 小时', value: 360 },
  { label: '12 小时', value: 720 },
  { label: '1 天', value: 1440 },
  { label: '3 天', value: 4320 },
  { label: '5 天', value: 7200 },
  { label: '10 天', value: 14400 },
  { label: '15 天', value: 21600 },
  { label: '20 天', value: 28800 },
  { label: '30 天', value: 43200 },
] as const

const DEFAULT: CookieUaConfig = {
  dailyFirstEnabled: false,
  intervalEnabled: false,
  intervalMinutes: 360,
}

function normalizeIntervalMinutes(value?: number): number {
  const matched = COOKIE_UA_INTERVAL_PRESETS.find((item) => item.value === value)
  return matched?.value ?? DEFAULT.intervalMinutes
}

function todayKey(date = new Date()): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export async function loadCookieUaConfig(): Promise<CookieUaConfig> {
  const raw = await storageGet<Partial<CookieUaConfig>>(STORAGE_KEYS.COOKIE_UA_CONFIG)
  if (!raw) return { ...DEFAULT }
  return {
    dailyFirstEnabled: !!raw.dailyFirstEnabled,
    intervalEnabled: !!raw.intervalEnabled,
    intervalMinutes: normalizeIntervalMinutes(raw.intervalMinutes),
  }
}

export async function saveCookieUaConfig(cfg: CookieUaConfig): Promise<void> {
  const next: CookieUaConfig = {
    dailyFirstEnabled: !!cfg.dailyFirstEnabled,
    intervalEnabled: !!cfg.intervalEnabled,
    intervalMinutes: normalizeIntervalMinutes(cfg.intervalMinutes),
  }
  await storageSet(STORAGE_KEYS.COOKIE_UA_CONFIG, next)
  // 仅「定时更新」开关控制 alarm
  await reconfigureAlarm(ALARM.COOKIE_UA_UPDATE, next.intervalEnabled, next.intervalMinutes)
}

export async function shouldRunDailyCookieUaUpdate(): Promise<boolean> {
  const last = await storageGet<string>(STORAGE_KEYS.COOKIE_UA_LAST_DAILY)
  return last !== todayKey()
}

export async function markDailyCookieUaUpdated(): Promise<void> {
  await storageSet(STORAGE_KEYS.COOKIE_UA_LAST_DAILY, todayKey())
}

let activeSyncTask: Promise<CookieUaSyncResult> | null = null

/** 立即同步：遍历站点，仅对存在有效浏览器登录会话且确有 CK/UA 差异的站点执行同步 */
export function syncCookieUa(
  _reason: 'daily' | 'interval' | 'manual' = 'manual',
): Promise<CookieUaSyncResult> {
  if (activeSyncTask) return activeSyncTask
  activeSyncTask = runSyncCookieUaOnce().finally(() => {
    activeSyncTask = null
  })
  return activeSyncTask
}

async function runSyncCookieUaOnce(): Promise<CookieUaSyncResult> {
  const [sites, customAliases] = await Promise.all([fetchSites(), loadCustomDomainAliases()])
  const ua = globalThis.navigator?.userAgent ?? ''
  const result: CookieUaSyncResult = {
    updated: 0,
    skipped: 0,
    skippedDetail: { disabled: 0, updateDisabled: 0, api: 0, noCookie: 0, noDiff: 0 },
    failed: [],
  }
  const skip = (reason: keyof CookieUaSkipDetail): void => {
    result.skipped++
    result.skippedDetail[reason]++
  }

  for (const site of sites) {
    if (!site.id || (!site.url && !site.domain)) {
      skip('noCookie')
      continue
    }
    if (isApiSite(site)) {
      skip('api')
      continue
    }

    const [isDisabled, isUpdateDisabled] = await Promise.all([
      loadDisableState(site),
      loadUpdateDisableState(site),
    ])
    if (isDisabled) {
      skip('disabled')
      continue
    }
    if (isUpdateDisabled) {
      skip('updateDisabled')
      continue
    }

    const cookie = await resolveEffectiveSiteBrowserCookie(site, customAliases)
    if (!cookie) {
      skip('noCookie')
      continue
    }
    const hasAuth =
      hasValidBrowserSession(cookie) || hasConfiguredCookieNameMatch(site.cookie, cookie)
    if (!hasAuth) {
      skip('noCookie')
      continue
    }

    const ckChanged = hasCookieDiff(site.cookie, cookie)
    const uaChanged = hasUADiff(site.ua, ua, { isApi: false, serverCookie: site.cookie })
    if (!ckChanged && !uaChanged) {
      skip('noDiff')
      continue
    }

    const outcome = await syncSiteToServer(
      { ...site, browserCookies: cookie },
      { customAliases },
    )
    if (outcome.ok) {
      result.updated++
    } else {
      result.failed.push({
        name: site.name || site.domain || String(site.id ?? ''),
        message: outcome.message || '更新失败',
      })
    }
  }
  return result
}

/** 每日首次：若开启且今日未跑过则同步；有失败时不写当天标记，下次启动可重试 */
export async function runDailyCookieUaIfNeeded(): Promise<CookieUaSyncResult | null> {
  const cfg = await loadCookieUaConfig()
  if (!cfg.dailyFirstEnabled) return null
  if (!(await shouldRunDailyCookieUaUpdate())) return null
  const result = await syncCookieUa('daily')
  if (!result.failed.length) await markDailyCookieUaUpdated()
  return result
}
