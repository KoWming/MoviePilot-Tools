// 站点黑名单地址解析、单向作用域匹配、多规则聚合与去重合并引擎
import type { SiteBlacklistEntry } from './types'

export interface ParsedBlacklistPattern {
  ok: boolean
  /** 规范化存储值（如 `https://example.com`、`http://192.168.1.10:8080`、`*.example.com`） */
  normalizedDomain: string
  /** 去重作用域唯一键（如 `example.com`、`blog.example.com`、`*.example.com`、`192.168.1.10:8080`） */
  scopeKey: string
  /** 列表展示文本（不含协议头） */
  displayHost: string
  host: string
  port: string
  wildcard: boolean
}

export interface EffectiveBlacklistPolicy {
  matched: boolean
  entries: SiteBlacklistEntry[]
  blockLoginFill: boolean
  blockCaptchaFill: boolean
  blockTotpFill: boolean
  blockCredentialSavePrompt: boolean
}

function isIpOrLocalhost(host: string): boolean {
  const h = host.toLowerCase()
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.lan')) return true
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return true
  if (h.startsWith('[') && h.endsWith(']')) return true
  return false
}

function isPrivateIpHost(host: string): boolean {
  const h = host.toLowerCase()
  if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]') return true
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h)
  if (m172) {
    const second = Number(m172[1])
    if (second >= 16 && second <= 31) return true
  }
  return false
}

function isValidHostLabel(host: string): boolean {
  if (!host || /\s/.test(host)) return false
  if (isIpOrLocalhost(host)) return true
  if (!host.includes('.')) return false
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(host)
}

/**
 * 解析用户输入的黑名单域名或 URL：
 * 支持完整 URL（含协议与端口）、裸域名（自动补全协议）、内网 IP:Port 以及 `*.example.com` 通配子域。
 */
export function parseBlacklistInput(raw?: string): ParsedBlacklistPattern {
  const empty: ParsedBlacklistPattern = {
    ok: false,
    normalizedDomain: '',
    scopeKey: '',
    displayHost: '',
    host: '',
    port: '',
    wildcard: false,
  }
  const trimmed = (raw || '').trim()
  if (!trimmed || /\s/.test(trimmed)) return empty

  // 处理通配符输入：`*.example.com`、`https://*.example.com` 或 `.example.com`
  const strippedProto = trimmed.replace(/^https?:\/\//i, '')
  if (strippedProto.startsWith('*.') || strippedProto.startsWith('.')) {
    const rest = strippedProto.replace(/^\*?\./, '').split(/[/?#]/, 1)[0] || ''
    const hostPart = rest.replace(/:\d+$/, '').toLowerCase().replace(/^www\./, '')
    if (!isValidHostLabel(hostPart) || isIpOrLocalhost(hostPart)) return empty
    return {
      ok: true,
      normalizedDomain: `*.${hostPart}`,
      scopeKey: `*.${hostPart}`,
      displayHost: `*.${hostPart}`,
      host: hostPart,
      port: '',
      wildcard: true,
    }
  }

  const hasExplicitProto = /^https?:\/\//i.test(trimmed)
  let candidateUrl = trimmed
  if (!hasExplicitProto) {
    const hostPreview = trimmed.split(/[/?#]/, 1)[0]?.replace(/:\d+$/, '') || ''
    const defaultProto = isPrivateIpHost(hostPreview) ? 'http://' : 'https://'
    candidateUrl = `${defaultProto}${trimmed}`
  }

  try {
    const parsed = new URL(candidateUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return empty
    const host = parsed.hostname.toLowerCase().replace(/^\.+/, '')
    if (!isValidHostLabel(host)) return empty

    // 提取显式非默认端口（URL 对象在端口等于协议默认端口 80/443 时 parsed.port 为 ''）
    const port = parsed.port || ''
    const effectiveHost = host.startsWith('www.') ? host.slice(4) : host
    const hostWithPort = port ? `${host}:${port}` : host
    const scopeKey = port ? `${effectiveHost}:${port}` : effectiveHost
    const normalizedDomain = `${parsed.protocol}//${hostWithPort}`

    return {
      ok: true,
      normalizedDomain,
      scopeKey,
      displayHost: hostWithPort,
      host,
      port,
      wildcard: false,
    }
  } catch {
    return empty
  }
}

export function blacklistScopeKey(rawDomain?: string): string {
  const parsed = parseBlacklistInput(rawDomain)
  if (parsed.ok) return parsed.scopeKey
  return (rawDomain || '').trim().toLowerCase()
}

export function displayBlacklistDomain(rawDomain?: string): string {
  const parsed = parseBlacklistInput(rawDomain)
  if (parsed.ok) return parsed.displayHost
  return (rawDomain || '').trim().replace(/^https?:\/\//i, '').replace(/\/$/, '')
}

export function hasAnyBlacklistRule(
  entry?: Pick<
    SiteBlacklistEntry,
    'blockLoginFill' | 'blockCaptchaFill' | 'blockTotpFill' | 'blockCredentialSavePrompt'
  > | null,
): boolean {
  if (!entry) return false
  return Boolean(
    entry.blockLoginFill ||
      entry.blockCaptchaFill ||
      entry.blockTotpFill ||
      entry.blockCredentialSavePrompt,
  )
}

export function normalizeBlacklistEntry(entry: SiteBlacklistEntry): SiteBlacklistEntry | null {
  const parsed = parseBlacklistInput(entry?.domain)
  if (!parsed.ok) return null
  const normalized: SiteBlacklistEntry = {
    id: entry.id || crypto.randomUUID(),
    domain: parsed.normalizedDomain,
    name: entry.name?.trim() || parsed.displayHost,
    blockLoginFill: entry.blockLoginFill === true,
    blockCaptchaFill: entry.blockCaptchaFill === true,
    blockTotpFill: entry.blockTotpFill === true,
    blockCredentialSavePrompt: entry.blockCredentialSavePrompt === true,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  }
  if (!hasAnyBlacklistRule(normalized)) return null
  return normalized
}

function parseTargetHostAndPort(targetUrlOrHost: string): { host: string; port: string } | null {
  const raw = (targetUrlOrHost || '').trim()
  if (!raw) return null
  try {
    const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
    const u = new URL(withProto)
    const host = u.hostname.toLowerCase().replace(/^\.+/, '')
    if (!host) return null
    return { host, port: u.port || '' }
  } catch {
    const first = raw.replace(/^https?:\/\//i, '').split(/[/?#]/, 1)[0] || ''
    const colon = first.lastIndexOf(':')
    if (colon > 0 && !first.endsWith(']')) {
      return {
        host: first.slice(0, colon).toLowerCase(),
        port: first.slice(colon + 1),
      }
    }
    return first ? { host: first.toLowerCase(), port: '' } : null
  }
}

/**
 * 单向作用域匹配：
 * 1) 条目指定显式端口（如 `192.168.1.10:8080`）时，仅匹配相同端口的目标，不连坐同 IP 其他端口服务；
 * 2) 条目未指定端口时，匹配该主机所有端口；
 * 3) 父域规则（`example.com` / `www.example.com` / `*.example.com`）向下涵盖子域；
 * 4) 具体业务子域规则（`blog.example.com`）仅匹配自身及下级子域，绝不反向拉黑父域 `example.com` 或兄弟子域。
 */
export function matchesBlacklistDomain(entryDomain: string, targetUrlOrHost: string): boolean {
  const rule = parseBlacklistInput(entryDomain)
  const target = parseTargetHostAndPort(targetUrlOrHost)
  if (!rule.ok || !target) return false

  if (rule.port && rule.port !== target.port) {
    return false
  }

  if (isIpOrLocalhost(rule.host)) {
    return target.host === rule.host
  }

  const ruleEffective = rule.host.startsWith('www.') ? rule.host.slice(4) : rule.host
  const targetEffective = target.host.startsWith('www.') ? target.host.slice(4) : target.host

  if (rule.wildcard) {
    return targetEffective === ruleEffective || targetEffective.endsWith(`.${ruleEffective}`)
  }

  return targetEffective === ruleEffective || targetEffective.endsWith(`.${ruleEffective}`)
}

/**
 * 聚合目标地址命中的全部黑名单条目（多条父子域或端口规则共存时按布尔 OR 叠加生效）。
 */
export function resolveBlacklistPolicy(
  list: SiteBlacklistEntry[],
  targetUrlOrHost: string,
): EffectiveBlacklistPolicy {
  const matchedEntries = (list || []).filter(
    (entry) => hasAnyBlacklistRule(entry) && matchesBlacklistDomain(entry.domain, targetUrlOrHost),
  )
  return {
    matched: matchedEntries.length > 0,
    entries: matchedEntries,
    blockLoginFill: matchedEntries.some((e) => e.blockLoginFill === true),
    blockCaptchaFill: matchedEntries.some((e) => e.blockCaptchaFill === true),
    blockTotpFill: matchedEntries.some((e) => e.blockTotpFill === true),
    blockCredentialSavePrompt: matchedEntries.some((e) => e.blockCredentialSavePrompt === true),
  }
}

/**
 * 增量合并黑名单列表（按规范化 `scopeKey` 去重，相同作用域合并拦截项并保留较新名称与时间戳）。
 */
export function mergeBlacklistEntries(
  existing: SiteBlacklistEntry[],
  incoming: SiteBlacklistEntry[],
): SiteBlacklistEntry[] {
  const map = new Map<string, SiteBlacklistEntry>()

  for (const raw of existing || []) {
    const norm = normalizeBlacklistEntry(raw)
    if (!norm) continue
    map.set(blacklistScopeKey(norm.domain), norm)
  }

  for (const raw of incoming || []) {
    const norm = normalizeBlacklistEntry(raw)
    if (!norm) continue
    const key = blacklistScopeKey(norm.domain)
    const prev = map.get(key)
    if (!prev) {
      map.set(key, norm)
      continue
    }
    map.set(key, {
      ...prev,
      domain: norm.domain || prev.domain,
      name: norm.name && norm.name !== displayBlacklistDomain(norm.domain) ? norm.name : prev.name || norm.name,
      blockLoginFill: Boolean(prev.blockLoginFill || norm.blockLoginFill),
      blockCaptchaFill: Boolean(prev.blockCaptchaFill || norm.blockCaptchaFill),
      blockTotpFill: Boolean(prev.blockTotpFill || norm.blockTotpFill),
      blockCredentialSavePrompt: Boolean(
        prev.blockCredentialSavePrompt || norm.blockCredentialSavePrompt,
      ),
      updatedAt: norm.updatedAt || new Date().toISOString(),
    })
  }

  return [...map.values()]
}
