// 网页增强作用范围判定：识别当前页面是否属于 MoviePilot、PT 站点或已存凭据/两步验证关联站点
import { getAuthSessionState } from '../core/auth-session'
import type { Site, SiteDomainAlias, SiteSupportingInfo } from '../core/types'
import { isPrivateHost } from '../utils/url'
import { loadPtCredentials } from './credential'
import { domainsMatch, fetchSupportingDomains, loadCustomDomainAliases } from './site-domain-alias'
import { loadStoredSites } from './site-manage'
import { loadSites } from './totp'

interface ParsedEndpoint {
  host: string
  explicitPort: string
  effectivePort: string
  hasScheme: boolean
}

export interface ConfiguredScopeSources {
  serverUrls?: string[]
  sites?: Site[]
  supporting?: Record<string, SiteSupportingInfo>
  aliases?: SiteDomainAlias[]
  credentialDomains?: string[]
  totpTargets?: Array<{ domain?: string; url?: string }>
}

function normalizeHost(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^www\./, '').replace(/^\.+|\.+$/g, '')
}

function defaultPortForProtocol(protocol: string): string {
  return protocol === 'https:' ? '443' : '80'
}

function parseEndpoint(raw: string): ParsedEndpoint | null {
  const trimmed = (raw || '').trim()
  if (!trimmed) return null
  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)
  try {
    const u = new URL(hasScheme ? trimmed : `https://${trimmed}`)
    if (hasScheme && u.protocol !== 'http:' && u.protocol !== 'https:') return null
    const host = normalizeHost(u.hostname)
    if (!host) return null
    const explicitPort = u.port || ''
    const effectivePort = explicitPort || defaultPortForProtocol(u.protocol)
    return { host, explicitPort, effectivePort, hasScheme }
  } catch {
    return null
  }
}

/**
 * 匹配具体服务端点（MoviePilot 地址、已存凭据域名、两步验证地址）：
 * - 内网地址或含显式端口的地址按端口精确隔离，防止同 IP 不同端口服务（如 NAS 上的 qBittorrent）误命中；
 * - 公网域名采用单向子域继承（`sub.example.com` 命中 `example.com`，反之不污染父域）。
 */
export function matchesConfiguredEndpoint(target: ParsedEndpoint, candidateRaw: string): boolean {
  const cand = parseEndpoint(candidateRaw)
  if (!cand) return false

  if (isPrivateHost(cand.host) || cand.explicitPort) {
    if (target.host !== cand.host) return false
    if (cand.explicitPort) return target.effectivePort === cand.explicitPort
    if (cand.hasScheme) return target.effectivePort === cand.effectivePort
    return true
  }

  return target.host === cand.host || target.host.endsWith(`.${cand.host}`)
}

function collectOrderedCandidates(primaryUrl?: string, secondaryDomain?: string): string[] {
  const urlRaw = (primaryUrl || '').trim()
  const domainRaw = (secondaryDomain || '').trim()
  if (!urlRaw) return domainRaw ? [domainRaw] : []
  if (!domainRaw) return [urlRaw]

  const parsedUrl = parseEndpoint(urlRaw)
  const parsedDomain = parseEndpoint(domainRaw)
  // 当完整 URL 已指定端口或协议，且裸 domain 指向同一主机且未提供独立端口时，不再用裸 domain 放宽端口隔离
  if (
    parsedUrl &&
    parsedDomain &&
    parsedUrl.host === parsedDomain.host &&
    !parsedDomain.explicitPort &&
    (isPrivateHost(parsedUrl.host) || parsedUrl.explicitPort)
  ) {
    return [urlRaw]
  }
  return [urlRaw, domainRaw]
}

function matchesPtCatalog(
  target: ParsedEndpoint,
  sites: Site[],
  supporting: Record<string, SiteSupportingInfo>,
  aliases: SiteDomainAlias[],
): boolean {
  for (const site of sites) {
    const candidates = collectOrderedCandidates(site.url, site.domain)
    for (const raw of candidates) {
      const parsed = parseEndpoint(raw)
      if (!parsed) continue
      if (isPrivateHost(parsed.host) || parsed.explicitPort) {
        if (matchesConfiguredEndpoint(target, raw)) return true
      } else if (domainsMatch(target.host, parsed.host)) {
        return true
      }
    }
  }

  for (const alias of aliases) {
    if (alias.domain && domainsMatch(target.host, alias.domain)) return true
  }

  for (const [key, item] of Object.entries(supporting)) {
    const domains = [key, item?.domain || '', item?.url || ''].filter(Boolean)
    for (const d of domains) {
      const parsed = parseEndpoint(d)
      if (!parsed || isPrivateHost(parsed.host)) continue
      if (domainsMatch(target.host, parsed.host)) return true
    }
  }

  return false
}

/** 纯函数：判断给定网页地址是否属于插件已配置或支持的关联站点范围 */
export function isOriginInConfiguredScope(
  targetUrl: string,
  sources: ConfiguredScopeSources,
): boolean {
  const target = parseEndpoint(targetUrl)
  if (!target || !target.hasScheme) return false

  for (const serverUrl of sources.serverUrls || []) {
    if (matchesConfiguredEndpoint(target, serverUrl)) return true
  }

  if (
    matchesPtCatalog(
      target,
      sources.sites || [],
      sources.supporting || {},
      sources.aliases || [],
    )
  ) {
    return true
  }

  for (const credDomain of sources.credentialDomains || []) {
    if (matchesConfiguredEndpoint(target, credDomain)) return true
  }

  for (const totp of sources.totpTargets || []) {
    for (const candidate of collectOrderedCandidates(totp.url, totp.domain)) {
      if (matchesConfiguredEndpoint(target, candidate)) return true
    }
  }

  return false
}

/** 后台聚合当前用户配置与 PT 站点目录，判定目标页面是否处于关联站点范围 */
export async function checkOriginInConfiguredScope(targetUrl: string): Promise<boolean> {
  const [auth, sites, supporting, aliases, credentials, totpSites] = await Promise.all([
    getAuthSessionState().catch(() => ({ accounts: [] })),
    loadStoredSites().catch(() => []),
    fetchSupportingDomains(false).catch(() => ({})),
    loadCustomDomainAliases().catch(() => []),
    loadPtCredentials().catch(() => []),
    loadSites().catch(() => []),
  ])

  return isOriginInConfiguredScope(targetUrl, {
    serverUrls: auth.accounts.map((a) => a.baseURL).filter(Boolean),
    sites,
    supporting,
    aliases,
    credentialDomains: credentials.map((c) => c.domain).filter(Boolean),
    totpTargets: totpSites.map((s) => ({ domain: s.domain, url: s.url })),
  })
}
