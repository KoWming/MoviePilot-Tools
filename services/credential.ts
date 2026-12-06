import {
  b64ToBuf,
  bufToB64,
  deriveAesKey,
  derivePbkdf2Hex,
  randomBytes,
  sha256Hex,
} from '../core/crypto'
import { getPrivateStore, updatePrivateStore } from '../core/private-vault'
import { getPublicStore, updatePublicStore } from '../core/store-repository'
import type { CredentialCategory, CredentialGroup, PtCredential, SiteBlacklistEntry } from '../core/types'
import {
  blacklistScopeKey,
  normalizeBlacklistEntry,
  parseBlacklistInput,
} from '../core/blacklist'
import { isPrivateHost } from '../utils/url'
import {
  buildDomainAliasIndex,
  domainsMatch,
  fetchSupportingDomains,
  findSiteIdsByDomain,
  loadCustomDomainAliases,
} from './site-domain-alias'
import { clearPinSessionUnlocked, isPinSessionUnlocked, markPinSessionUnlocked } from '../core/pin-session'

let pinKey: CryptoKey | null = null
let runtimeCredentials: PtCredential[] | null = null

function normalizeCredentialCategory(item: PtCredential): CredentialCategory {
  if (item.category === 'pt' || item.category === 'intranet' || item.category === 'custom') {
    return item.category
  }
  if (isPrivateHost(item.domain)) return 'intranet'
  return item.domain ? 'pt' : 'custom'
}

function normalizeCredential(item: PtCredential): PtCredential {
  return {
    ...item,
    id: item.id || crypto.randomUUID(),
    password: item.password || '',
    category: normalizeCredentialCategory(item),
  }
}

function normalizeCredentialGroup(item: CredentialGroup): CredentialGroup | null {
  const id = item.id?.trim()
  const name = item.name?.trim()
  if (!id || !name) return null
  return { ...item, id, name }
}

export const PIN_MAX_FREE_ATTEMPTS = 5
const PIN_BASE_LOCK_SECONDS = 30
const PIN_MAX_LOCK_SECONDS = 300
const PIN_KDF_PBKDF2 = 'pbkdf2-sha256-600k' as const

export interface PinLockoutStatus {
  locked: boolean
  remainingSeconds: number
  failedAttempts: number
  remainingFreeAttempts: number
}

export async function getPinLockoutStatus(now = Date.now()): Promise<PinLockoutStatus> {
  const security = (await getPrivateStore()).security
  const failedAttempts = Math.max(0, Number(security?.failedAttempts) || 0)
  const lockUntil = Number(security?.lockUntil) || 0
  if (lockUntil > now) {
    return {
      locked: true,
      remainingSeconds: Math.max(1, Math.ceil((lockUntil - now) / 1000)),
      failedAttempts,
      remainingFreeAttempts: 0,
    }
  }
  return {
    locked: false,
    remainingSeconds: 0,
    failedAttempts,
    remainingFreeAttempts: Math.max(1, PIN_MAX_FREE_ATTEMPTS - failedAttempts),
  }
}

export function calculatePinCooldownMs(failedAttempts: number): number {
  if (failedAttempts < PIN_MAX_FREE_ATTEMPTS) return 0
  const exponent = Math.min(4, failedAttempts - PIN_MAX_FREE_ATTEMPTS)
  const seconds = Math.min(PIN_MAX_LOCK_SECONDS, PIN_BASE_LOCK_SECONDS * 2 ** exponent)
  return seconds * 1000
}

export async function setPin(pin: string, frequency: 'session' | 'always' = 'session'): Promise<void> {
  if (!pin) throw new Error('PIN 不能为空')
  const salt = randomBytes(16)
  const pinSalt = bufToB64(salt)
  const pinHash = await derivePbkdf2Hex(pin, salt)
  await updatePrivateStore((draft) => {
    draft.security = {
      pinSalt,
      pinHash,
      pinKdf: PIN_KDF_PBKDF2,
      pinFrequency: frequency === 'always' ? 'always' : undefined,
    }
  })
  pinKey = await deriveAesKey(pin, salt)
  runtimeCredentials = await loadPtCredentials()
  if (frequency === 'session') await markPinSessionUnlocked()
  else await clearPinSessionUnlocked()
}

async function recordPinFailure(now = Date.now()): Promise<void> {
  await updatePrivateStore((draft) => {
    if (!draft.security) return
    const nextAttempts = (Number(draft.security.failedAttempts) || 0) + 1
    const cooldownMs = calculatePinCooldownMs(nextAttempts)
    draft.security = {
      ...draft.security,
      failedAttempts: nextAttempts,
      lockUntil: cooldownMs > 0 ? now + cooldownMs : undefined,
    }
  })
}

async function clearFailureAndUpgradeLegacyPin(pin: string): Promise<void> {
  const current = (await getPrivateStore()).security
  if (!current) return
  const needUpgrade = current.pinKdf !== PIN_KDF_PBKDF2
  const hasFailures = Boolean(current.failedAttempts || current.lockUntil)
  if (!needUpgrade && !hasFailures) return

  let nextSalt = current.pinSalt
  let nextHash = current.pinHash
  if (needUpgrade) {
    const freshSalt = randomBytes(16)
    nextSalt = bufToB64(freshSalt)
    nextHash = await derivePbkdf2Hex(pin, freshSalt)
  }

  await updatePrivateStore((draft) => {
    if (!draft.security) return
    draft.security = {
      pinSalt: nextSalt,
      pinHash: nextHash,
      pinKdf: PIN_KDF_PBKDF2,
      pinFrequency: draft.security.pinFrequency,
    }
  })
}

export async function verifyPin(pin: string, now = Date.now()): Promise<boolean> {
  const security = (await getPrivateStore()).security
  if (!security?.pinSalt || !security.pinHash) return false
  if (security.lockUntil && security.lockUntil > now) return false

  try {
    const candidate =
      security.pinKdf === PIN_KDF_PBKDF2
        ? await derivePbkdf2Hex(pin, b64ToBuf(security.pinSalt))
        : await sha256Hex(pin + security.pinSalt)
    const matched = await timingSafeEqual(candidate, security.pinHash)
    if (!matched) {
      await recordPinFailure(now)
      return false
    }
    await clearFailureAndUpgradeLegacyPin(pin)
    return true
  } catch {
    return false
  }
}

export async function unlock(pin: string): Promise<boolean> {
  if (!(await verifyPin(pin))) return false
  const security = (await getPrivateStore()).security
  if (!security?.pinSalt || !security.pinHash) return false
  try {
    const salt = b64ToBuf(security.pinSalt)
    pinKey = await deriveAesKey(pin, salt)
    runtimeCredentials = await loadPtCredentials()
    if ((security.pinFrequency || 'session') === 'session') await markPinSessionUnlocked()
    else await clearPinSessionUnlocked()
    return true
  } catch {
    return false
  }
}

async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const left = new TextEncoder().encode(a)
  const right = new TextEncoder().encode(b)
  if (left.length !== right.length) return false
  let diff = 0
  for (let index = 0; index < left.length; index += 1) diff |= left[index] ^ right[index]
  return diff === 0
}

export function lock(): void {
  pinKey = null
  runtimeCredentials = null
}

export async function lockAndClearSession(): Promise<void> {
  lock()
  await clearPinSessionUnlocked()
}

export async function hasPin(): Promise<boolean> {
  return !!(await getPrivateStore()).security?.pinHash
}

export function isUnlocked(): boolean {
  return pinKey !== null
}

export async function pinFrequency(): Promise<'session' | 'always'> {
  return (await getPrivateStore()).security?.pinFrequency || 'session'
}

export async function setPinFrequency(frequency: 'session' | 'always'): Promise<void> {
  await updatePrivateStore((draft) => {
    if (!draft.security) return
    draft.security.pinFrequency = frequency === 'always' ? 'always' : undefined
  })
  if (frequency === 'always') runtimeCredentials = null
}

export async function disablePin(): Promise<void> {
  pinKey = null
  runtimeCredentials = null
  await clearPinSessionUnlocked()
  await updatePrivateStore((draft) => {
    delete draft.security
  })
}

export async function tryRestoreSessionUnlock(): Promise<boolean> {
  if ((await pinFrequency()) !== 'session') return false
  if (!(await isPinSessionUnlocked())) return false
  runtimeCredentials = await loadPtCredentials()
  return true
}

export async function clearSessionUnlock(): Promise<void> {
  runtimeCredentials = null
  await clearPinSessionUnlocked()
}

function scheduleAutoBackup(): void {
  void import('./webdav')
    .then((module) => module.scheduleAutoBackupOnChange())
    .catch(() => undefined)
  void import('./mp-backup')
    .then((module) => module.scheduleMpAutoBackupOnChange())
    .catch(() => undefined)
}

export async function savePtCredentials(list: PtCredential[]): Promise<void> {
  const normalized = list.map(normalizeCredential)
  await updatePrivateStore((draft) => {
    draft.vault = { ...(draft.vault || {}), credentials: normalized }
  })
  runtimeCredentials = normalized
  scheduleAutoBackup()
}

export async function loadPtCredentials(): Promise<PtCredential[]> {
  return ((await getPrivateStore()).vault?.credentials || []).map(normalizeCredential)
}

export async function loadCredentialGroups(): Promise<CredentialGroup[]> {
  return ((await getPrivateStore()).vault?.credentialGroups || [])
    .map(normalizeCredentialGroup)
    .filter((item): item is CredentialGroup => !!item)
}

export async function saveCredentialGroups(groups: CredentialGroup[]): Promise<void> {
  const normalized = groups
    .map(normalizeCredentialGroup)
    .filter((item): item is CredentialGroup => !!item)
  await updatePrivateStore((draft) => {
    draft.vault = { ...(draft.vault || {}), credentialGroups: normalized }
  })
  scheduleAutoBackup()
}

export async function saveRuntimeCredentials(list: PtCredential[]): Promise<void> {
  runtimeCredentials = list.map(normalizeCredential)
  await savePtCredentials(runtimeCredentials)
}

export async function loadRuntimeCredentials(): Promise<PtCredential[]> {
  // Service Worker、popup/sidepanel 分属独立 JS 上下文，模块级缓存不会跨上下文同步。
  // 每次按域名自动填充都从 Device 信封读取最新凭据，避免后台长期持有旧的空数组或旧值。
  runtimeCredentials = await loadPtCredentials()
  return runtimeCredentials.map((item) => ({ ...item }))
}

export async function reconcileCredentialsAfterUnlock(): Promise<void> {
  runtimeCredentials = await loadPtCredentials()
}

export function normalizeCredentialHost(raw?: string): string {
  const input = (raw || '').trim().toLowerCase()
  if (!input) return ''
  try {
    const withProtocol = /^https?:\/\//i.test(input) ? input : `https://${input}`
    return new URL(withProtocol).hostname.replace(/^www\./, '').replace(/^\./, '')
  } catch {
    return input
      .replace(/^https?:\/\//i, '')
      .split('/')[0]
      .replace(/^www\./, '')
      .replace(/^\./, '')
  }
}

function hostMatches(a: string, b: string): boolean {
  return domainsMatch(a, b)
}

function extractExplicitPort(raw?: string): string {
  const input = (raw || '').trim()
  if (!input) return ''
  try {
    const withProtocol = /^https?:\/\//i.test(input) ? input : `https://${input}`
    return new URL(withProtocol).port || ''
  } catch {
    const first = input.replace(/^https?:\/\//i, '').split(/[/?#]/, 1)[0] || ''
    const colon = first.lastIndexOf(':')
    return colon > 0 && !first.endsWith(']') ? first.slice(colon + 1) : ''
  }
}

export async function getCredentialByHost(hostOrUrl: string): Promise<PtCredential | null> {
  const target = normalizeCredentialHost(hostOrUrl)
  if (!target) return null
  const targetPort = extractExplicitPort(hostOrUrl)
  const credentials = await loadRuntimeCredentials()
  const direct = credentials.filter((credential) => {
    if (!domainsMatch(credential.domain, target)) return false
    const credPort = extractExplicitPort(credential.domain)
    if (credPort && targetPort && credPort !== targetPort) return false
    return true
  })
  if (direct.length === 1) return direct[0]
  if (direct.length > 1) {
    if (targetPort) {
      const exactPortMatches = direct.filter(
        (credential) => extractExplicitPort(credential.domain) === targetPort,
      )
      if (exactPortMatches.length === 1) return exactPortMatches[0]
    }
    return null
  }

  try {
    const [supporting, customAliases] = await Promise.all([
      fetchSupportingDomains(),
      loadCustomDomainAliases(),
    ])
    const index = buildDomainAliasIndex(supporting, customAliases)
    const targetSiteIds = findSiteIdsByDomain(index, target)
    if (targetSiteIds.length !== 1) return null

    const matched = credentials.filter((credential) => {
      const credentialSiteIds = findSiteIdsByDomain(index, credential.domain)
      return credentialSiteIds.length === 1 && credentialSiteIds[0] === targetSiteIds[0]
    })
    return matched.length === 1 ? matched[0] : null
  } catch {
    return null
  }
}

export async function addOrUpdateCredentialFromLogin(input: {
  domain: string
  username: string
  password: string
  name?: string
}): Promise<'created' | 'updated'> {
  const host = normalizeCredentialHost(input.domain)
  const inputPort = extractExplicitPort(input.domain)
  const username = input.username.trim()
  if (!host) throw new Error('域名无效')
  if (!username || !input.password) throw new Error('账号或密码为空')

  const hostWithPort = inputPort ? `${host}:${inputPort}` : host
  const defaultProto = isPrivateHost(host) ? 'http' : 'https'
  const storeDomain = /^https?:\/\//i.test(input.domain.trim())
    ? input.domain.trim().replace(/\/$/, '')
    : `${defaultProto}://${hostWithPort}`
  let name = input.name?.trim() || hostWithPort
  let category: CredentialCategory = isPrivateHost(storeDomain) ? 'intranet' : 'custom'
  try {
    const fill = await import('./credential-site').then((module) =>
      module.resolveCredentialSiteFill(storeDomain, input.name),
    )
    name = fill.name || name
    category = fill.category
  } catch {
    // 使用页面名称和自定义分类
  }

  const list = await loadPtCredentials()
  const index = list.findIndex((credential) => {
    if (!hostMatches(normalizeCredentialHost(credential.domain), host)) return false
    const credPort = extractExplicitPort(credential.domain)
    if ((credPort || inputPort) && credPort !== inputPort) return false
    return credential.username.trim().toLowerCase() === username.toLowerCase()
  })
  const now = new Date().toISOString()
  let action: 'created' | 'updated' = 'created'
  if (index >= 0) {
    const previous = list[index]
    list[index] = {
      ...previous,
      domain: previous.domain || storeDomain,
      username,
      password: input.password,
      name: previous.name || name,
      category: previous.category || category,
      updatedAt: now,
    }
    action = 'updated'
  } else {
    list.push({
      id: crypto.randomUUID(),
      domain: storeDomain,
      username,
      password: input.password,
      name,
      category,
      autoSaveEnabled: true,
      autoFillEnabled: true,
      createdAt: now,
      updatedAt: now,
    })
  }
  await savePtCredentials(list)
  return action
}

export async function loadBlacklist(): Promise<SiteBlacklistEntry[]> {
  const entries = (await getPublicStore()).sites?.blacklist || []
  return entries
    .map((entry) =>
      normalizeBlacklistEntry({
        id: entry.id,
        domain: entry.domain,
        name: entry.name,
        blockLoginFill: !!entry.blockLoginFill,
        blockCaptchaFill: !!entry.blockCaptchaFill,
        blockTotpFill: !!entry.blockTotpFill,
        blockCredentialSavePrompt: !!entry.blockCredentialSavePrompt,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      }),
    )
    .filter((entry): entry is SiteBlacklistEntry => !!entry)
}

export async function saveBlacklist(list: SiteBlacklistEntry[]): Promise<void> {
  const normalized = list
    .map(normalizeBlacklistEntry)
    .filter((entry): entry is SiteBlacklistEntry => !!entry)
  await updatePublicStore((draft) => {
    draft.sites = {
      ...(draft.sites || {}),
      blacklist: normalized.map((entry) => ({
        id: entry.id,
        domain: entry.domain,
        name: entry.name,
        blockLoginFill: entry.blockLoginFill ? true : undefined,
        blockCaptchaFill: entry.blockCaptchaFill ? true : undefined,
        blockTotpFill: entry.blockTotpFill ? true : undefined,
        blockCredentialSavePrompt: entry.blockCredentialSavePrompt ? true : undefined,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      })),
    }
  })
  scheduleAutoBackup()
}

export async function upsertBlacklistRule(
  domainRaw: string,
  patch: Partial<
    Pick<
      SiteBlacklistEntry,
      'blockLoginFill' | 'blockCaptchaFill' | 'blockTotpFill' | 'blockCredentialSavePrompt'
    >
  >,
  nameHint?: string,
): Promise<SiteBlacklistEntry> {
  const parsed = parseBlacklistInput(domainRaw)
  if (!parsed.ok) throw new Error('域名无效')

  let resolvedName = (nameHint || '').trim() || parsed.displayHost
  if (!parsed.wildcard) {
    try {
      const fill = await import('./credential-site').then((module) =>
        module.resolveCredentialSiteFill(parsed.normalizedDomain, nameHint),
      )
      if (fill.name) resolvedName = fill.name
    } catch {
      /* 站点名称解析失败时使用提示标题或主机名 */
    }
  }

  const list = await loadBlacklist()
  const now = new Date().toISOString()
  const idx = list.findIndex((entry) => blacklistScopeKey(entry.domain) === parsed.scopeKey)

  let saved: SiteBlacklistEntry
  if (idx >= 0) {
    const prev = list[idx]!
    saved = {
      ...prev,
      domain: prev.domain || parsed.normalizedDomain,
      name:
        prev.name && prev.name !== parsed.displayHost && prev.name !== parsed.host
          ? prev.name
          : resolvedName,
      blockLoginFill: patch.blockLoginFill ?? prev.blockLoginFill ?? false,
      blockCaptchaFill: patch.blockCaptchaFill ?? prev.blockCaptchaFill ?? false,
      blockTotpFill: patch.blockTotpFill ?? prev.blockTotpFill ?? false,
      blockCredentialSavePrompt:
        patch.blockCredentialSavePrompt ?? prev.blockCredentialSavePrompt ?? false,
      updatedAt: now,
    }
    list[idx] = saved
  } else {
    saved = {
      id: crypto.randomUUID(),
      domain: parsed.normalizedDomain,
      name: resolvedName,
      blockLoginFill: patch.blockLoginFill ?? false,
      blockCaptchaFill: patch.blockCaptchaFill ?? false,
      blockTotpFill: patch.blockTotpFill ?? false,
      blockCredentialSavePrompt: patch.blockCredentialSavePrompt ?? false,
      createdAt: now,
      updatedAt: now,
    }
    list.push(saved)
  }

  await saveBlacklist(list)
  return saved
}
