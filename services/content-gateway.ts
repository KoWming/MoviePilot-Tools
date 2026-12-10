// 内容脚本安全网关：集中校验 sender.tab 来源，按最小权限提供页面启动快照、TOTP 动态码签发与会话级待存凭据托管
import { storage } from 'wxt/storage'
import { resolveBlacklistPolicy, type EffectiveBlacklistPolicy } from '../core/blacklist'
import type { FloatPosition } from '../core/storage-contracts'
import { getPublicStore, updatePublicStore } from '../core/store-repository'
import type { TotpSite } from '../core/types'
import {
  DEFAULT_WEB_EMBED_FEATURES,
  getWebEmbedFeaturesConfig,
  type WebEmbedFeaturesConfig,
} from '../core/web-embed-features'
import { domainsMatch, normalizeDomain } from '../utils/url'
import {
  addOrUpdateCredentialFromLogin,
  getCredentialByHost,
  loadBlacklist,
} from './credential'
import {
  buildDomainAliasIndex,
  fetchSupportingDomains,
  findSiteIdsByDomain,
  loadCustomDomainAliases,
} from './site-domain-alias'
import { loadStoredSites } from './site-manage'
import { checkOriginInConfiguredScope } from './site-scope'
import { generateTotp, loadSites } from './totp'

const PENDING_CRED_SESSION_KEY = 'session:mpt2.pending-creds' as const
const PENDING_CRED_TTL_MS = 90 * 1000

export interface TrustedSenderContext {
  origin: string
  url: string
  hostname: string
  tabKey: string
}

export interface ContentBootstrapSnapshot {
  allowedInScope: boolean
  config: WebEmbedFeaturesConfig
  blacklistPolicy: EffectiveBlacklistPolicy
  theme: string
  ptFloatSupported: boolean
  floatPosition: FloatPosition | null
  totpMatch: {
    matched: boolean
    siteName?: string
  }
}

interface StagedPendingCred {
  origin: string
  username: string
  password: string
  stagedAt: number
}

const memoryPendingCreds = new Map<string, StagedPendingCred>()

/**
 * 提取可信请求源：
 * - 来自网页标签页（`sender.tab` 存在）时，强制采信浏览器报告的 `sender.url || sender.tab.url`，忽略客户端自报域名；
 * - 来自扩展内部上下文（无 `sender.tab`）时，允许使用显式传入的 HTTP/HTTPS 地址。
 */
export function resolveTrustedSender(
  sender?: chrome.runtime.MessageSender,
  fallbackUrlOrDomain?: string,
): TrustedSenderContext | null {
  const rawUrl = sender?.tab
    ? sender.url || sender.tab.url || ''
    : fallbackUrlOrDomain || ''
  if (!rawUrl) return null
  try {
    const normalized = /^https?:\/\//i.test(rawUrl) ? rawUrl : !sender?.tab ? `https://${rawUrl}` : ''
    if (!normalized) return null
    const parsed = new URL(normalized)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const tabId = sender?.tab?.id != null ? String(sender.tab.id) : 'ext'
    return {
      origin: parsed.origin,
      url: parsed.toString(),
      hostname: parsed.hostname.toLowerCase(),
      tabKey: `${tabId}::${parsed.origin}`,
    }
  } catch {
    return null
  }
}

async function checkPtFloatSupportedForHost(hostname: string): Promise<boolean> {
  const [sites, supporting, aliases] = await Promise.all([
    loadStoredSites().catch(() => []),
    fetchSupportingDomains(false).catch(() => ({})),
    loadCustomDomainAliases().catch(() => []),
  ])
  if (!sites.length) return true

  const allowed = new Set<string>()
  for (const s of sites) {
    const d = (s.domain || '').toLowerCase().replace(/^\./, '')
    if (d) allowed.add(d)
    if (s.url) {
      try {
        const h = new URL(s.url).hostname.toLowerCase()
        if (h) allowed.add(h)
      } catch {
        /* 保留其他有效域名 */
      }
    }
    const identity = Object.values(supporting).find((item) =>
      [s.domain, s.url || ''].some((val) => val && domainsMatch(val, item.domain || item.url || '')),
    )
    if (identity) {
      const idStr = identity.id == null ? '' : String(identity.id)
      const nameStr = identity.name?.trim().toLowerCase() || ''
      for (const item of Object.values(supporting)) {
        const sameId = idStr && item.id != null && String(item.id) === idStr
        const sameName = nameStr && item.name?.trim().toLowerCase() === nameStr
        if (sameId || sameName) {
          const h = (item.domain || '').toLowerCase().replace(/^\./, '')
          if (h) allowed.add(h)
        }
      }
    }
  }
  for (const alias of aliases) {
    if (sites.some((s) => String(s.id) === String(alias.siteId))) {
      allowed.add(alias.domain.toLowerCase())
    }
  }

  const hostLower = hostname.toLowerCase()
  for (const domain of allowed) {
    if (hostLower === domain || hostLower.endsWith(`.${domain}`)) return true
  }
  return false
}

export async function findUniqueTotpSiteForHost(hostname: string): Promise<TotpSite | null> {
  const sites = await loadSites().catch(() => [])
  if (!sites.length) return null

  const normalizedHost = normalizeDomain(hostname)
  if (!normalizedHost) return null

  const directMatches = sites.filter(
    (site) =>
      site?.secret &&
      [site.url, site.domain].some((val) => val && domainsMatch(normalizedHost, val)),
  )
  if (directMatches.length === 1) return directMatches[0]
  if (directMatches.length > 1) return null

  const [supporting, customAliases] = await Promise.all([
    fetchSupportingDomains(false).catch(() => ({})),
    loadCustomDomainAliases().catch(() => []),
  ])
  const index = buildDomainAliasIndex(supporting, customAliases)
  const targetSiteIds = findSiteIdsByDomain(index, normalizedHost)
  if (targetSiteIds.length !== 1) return null

  const aliasMatches = sites.filter((site) => {
    if (!site?.secret) return false
    const siteIds = [site.url, site.domain].flatMap((val) =>
      val ? findSiteIdsByDomain(index, normalizeDomain(val)) : [],
    )
    return new Set(siteIds).size === 1 && siteIds[0] === targetSiteIds[0]
  })
  return aliasMatches.length === 1 ? aliasMatches[0] : null
}

export async function buildContentBootstrapSnapshot(
  sender?: chrome.runtime.MessageSender,
  fallbackUrl?: string,
): Promise<ContentBootstrapSnapshot> {
  const emptyPolicy: EffectiveBlacklistPolicy = {
    matched: false,
    entries: [],
    blockLoginFill: false,
    blockCaptchaFill: false,
    blockTotpFill: false,
    blockCredentialSavePrompt: false,
  }
  const ctx = resolveTrustedSender(sender, fallbackUrl)
  if (!ctx) {
    return {
      allowedInScope: false,
      config: { ...DEFAULT_WEB_EMBED_FEATURES },
      blacklistPolicy: emptyPolicy,
      theme: 'auto',
      ptFloatSupported: false,
      floatPosition: null,
      totpMatch: { matched: false },
    }
  }

  const [config, blacklist, publicStore] = await Promise.all([
    getWebEmbedFeaturesConfig(),
    loadBlacklist().catch(() => []),
    getPublicStore().catch(() => ({ schema: 1 as const, ui: undefined })),
  ])
  const blacklistPolicy = resolveBlacklistPolicy(blacklist, ctx.origin)
  const theme = publicStore.ui?.theme || 'auto'
  const floatPosition = publicStore.ui?.floatPositions?.[ctx.hostname] || null

  const allowedInScope =
    config.siteScopeMode === 'configured'
      ? await checkOriginInConfiguredScope(ctx.url)
      : true
  if (!allowedInScope) {
    return {
      allowedInScope: false,
      config,
      blacklistPolicy,
      theme,
      ptFloatSupported: false,
      floatPosition,
      totpMatch: { matched: false },
    }
  }

  const [ptFloatSupported, matchedTotp] = await Promise.all([
    config.torrentDetailDownloadEnabled
      ? checkPtFloatSupportedForHost(ctx.hostname)
      : Promise.resolve(false),
    config.totpAutoFillEnabled && !blacklistPolicy.blockTotpFill
      ? findUniqueTotpSiteForHost(ctx.hostname)
      : Promise.resolve(null),
  ])

  return {
    allowedInScope: true,
    config,
    blacklistPolicy,
    theme,
    ptFloatSupported,
    floatPosition,
    totpMatch: matchedTotp
      ? { matched: true, siteName: matchedTotp.name }
      : { matched: false },
  }
}

export async function generateTotpForSender(
  sender?: chrome.runtime.MessageSender,
  fallbackUrl?: string,
): Promise<{ code: string; siteName: string } | null> {
  const ctx = resolveTrustedSender(sender, fallbackUrl)
  if (!ctx) return null
  const blacklist = await loadBlacklist().catch(() => [])
  if (resolveBlacklistPolicy(blacklist, ctx.origin).blockTotpFill) return null

  const site = await findUniqueTotpSiteForHost(ctx.hostname)
  if (!site?.secret) return null
  const code = await generateTotp(site.secret)
  return { code, siteName: site.name }
}

export async function saveFloatPositionForSender(
  sender: chrome.runtime.MessageSender | undefined,
  position: FloatPosition,
  fallbackUrl?: string,
): Promise<void> {
  const ctx = resolveTrustedSender(sender, fallbackUrl)
  if (!ctx || !position || typeof position.top !== 'number' || !Number.isFinite(position.top)) {
    return
  }
  const cleanPos: FloatPosition = {
    top: position.top,
    ...(typeof position.left === 'number' && Number.isFinite(position.left) ? { left: position.left } : {}),
    ...(typeof position.right === 'number' && Number.isFinite(position.right) ? { right: position.right } : {}),
  }
  await updatePublicStore((draft) => {
    draft.ui = {
      ...(draft.ui || {}),
      floatPositions: { ...(draft.ui?.floatPositions || {}), [ctx.hostname]: cleanPos },
    }
  })
}

async function readPendingMap(now = Date.now()): Promise<Record<string, StagedPendingCred>> {
  const stored = (await storage.getItem<Record<string, StagedPendingCred>>(PENDING_CRED_SESSION_KEY).catch(() => null)) || {}
  const merged: Record<string, StagedPendingCred> = {}
  for (const [k, v] of Object.entries(stored)) {
    if (v && now - v.stagedAt <= PENDING_CRED_TTL_MS) {
      merged[k] = v
      memoryPendingCreds.set(k, v)
    }
  }
  for (const [k, v] of memoryPendingCreds.entries()) {
    if (now - v.stagedAt <= PENDING_CRED_TTL_MS) {
      merged[k] = v
    } else {
      memoryPendingCreds.delete(k)
    }
  }
  return merged
}

async function writePendingMap(map: Record<string, StagedPendingCred>): Promise<void> {
  if (!Object.keys(map).length) {
    await storage.removeItem(PENDING_CRED_SESSION_KEY).catch(() => undefined)
    return
  }
  await storage.setItem(PENDING_CRED_SESSION_KEY, map).catch(() => undefined)
}

export async function stagePendingCredForSender(
  sender: chrome.runtime.MessageSender | undefined,
  payload: { username?: string; password?: string; url?: string },
): Promise<boolean> {
  const ctx = resolveTrustedSender(sender, payload.url)
  const username = (payload.username || '').trim()
  const password = (payload.password || '').trim()
  if (!ctx || !username || !password) return false

  const blacklist = await loadBlacklist().catch(() => [])
  if (resolveBlacklistPolicy(blacklist, ctx.origin).blockCredentialSavePrompt) return false

  const now = Date.now()
  const map = await readPendingMap(now)
  const entry: StagedPendingCred = {
    origin: ctx.origin,
    username,
    password,
    stagedAt: now,
  }
  memoryPendingCreds.set(ctx.tabKey, entry)
  map[ctx.tabKey] = entry
  await writePendingMap(map)
  return true
}

export async function clearPendingCredForSender(
  sender?: chrome.runtime.MessageSender,
  fallbackUrl?: string,
): Promise<void> {
  const ctx = resolveTrustedSender(sender, fallbackUrl)
  if (!ctx) return
  memoryPendingCreds.delete(ctx.tabKey)
  const map = await readPendingMap()
  if (ctx.tabKey in map) {
    delete map[ctx.tabKey]
    await writePendingMap(map)
  }
}

export async function checkPendingCredForSender(
  sender?: chrome.runtime.MessageSender,
  fallbackUrl?: string,
): Promise<{
  shouldPrompt: boolean
  mode?: 'save' | 'update'
  domain?: string
  username?: string
}> {
  const ctx = resolveTrustedSender(sender, fallbackUrl)
  if (!ctx) return { shouldPrompt: false }

  const map = await readPendingMap()
  const staged = map[ctx.tabKey]
  if (!staged || staged.origin !== ctx.origin) return { shouldPrompt: false }

  const blacklist = await loadBlacklist().catch(() => [])
  if (resolveBlacklistPolicy(blacklist, ctx.origin).blockCredentialSavePrompt) {
    await clearPendingCredForSender(sender, fallbackUrl)
    return { shouldPrompt: false }
  }

  const existing = await getCredentialByHost(ctx.origin)
  if (
    existing &&
    existing.username === staged.username &&
    existing.password === staged.password
  ) {
    await clearPendingCredForSender(sender, fallbackUrl)
    return { shouldPrompt: false }
  }
  if (existing && existing.autoSaveEnabled === false) {
    await clearPendingCredForSender(sender, fallbackUrl)
    return { shouldPrompt: false }
  }

  return {
    shouldPrompt: true,
    mode: existing ? 'update' : 'save',
    domain: ctx.origin,
    username: staged.username,
  }
}

export async function confirmPendingCredForSender(
  sender: chrome.runtime.MessageSender | undefined,
  name?: string,
  fallbackUrl?: string,
): Promise<{ ok: boolean; action?: string; error?: string }> {
  const ctx = resolveTrustedSender(sender, fallbackUrl)
  if (!ctx) return { ok: false, error: '来源页面无效' }

  const map = await readPendingMap()
  const staged = map[ctx.tabKey]
  if (!staged || staged.origin !== ctx.origin) {
    return { ok: false, error: '待保存凭据已过期，请重新登录' }
  }

  await clearPendingCredForSender(sender, fallbackUrl)
  const action = await addOrUpdateCredentialFromLogin({
    domain: ctx.origin,
    username: staged.username,
    password: staged.password,
    name,
  })
  return { ok: true, action }
}
