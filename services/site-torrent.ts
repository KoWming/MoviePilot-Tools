import type { AddTorrentIn, Site, SiteDomainAlias, SiteSupportingInfo } from '../core/types'
import { domainsMatch, normalizeDomain } from './site-domain-alias'

function hostOf(value: string): string {
  try {
    return new URL(value).hostname
  } catch {
    return normalizeDomain(value)
  }
}

function supportingIdentity(
  host: string,
  supporting: Record<string, SiteSupportingInfo>,
): SiteSupportingInfo | undefined {
  return Object.values(supporting).find((item) =>
    domainsMatch(host, item.domain || item.url || ''),
  )
}

export function findConfiguredSiteForUrl(
  pageUrl: string,
  sites: Site[],
  supporting: Record<string, SiteSupportingInfo>,
  aliases: SiteDomainAlias[],
): Site | undefined {
  const host = hostOf(pageUrl)
  if (!host) return undefined

  const direct = sites.find((site) =>
    [site.domain, site.url || ''].some((value) => value && domainsMatch(host, value)),
  )
  if (direct) return direct

  const alias = aliases.find((item) => domainsMatch(host, item.domain))
  if (alias) {
    const matched = sites.find((site) => String(site.id) === String(alias.siteId))
    if (matched) return matched
  }

  const target = supportingIdentity(host, supporting)
  if (!target) return undefined
  const targetId = target.id == null ? '' : String(target.id)
  const targetName = target.name?.trim().toLowerCase() || ''
  return sites.find((site) => {
    const identity = supportingIdentity(site.domain || site.url || '', supporting)
    if (!identity) return false
    if (targetId && identity.id != null && String(identity.id) === targetId) return true
    return Boolean(
      targetName && identity.name?.trim().toLowerCase() === targetName,
    )
  })
}

/** 剥离 MoviePilot 动态解析前缀 `[site]...` 并按基准地址解析相对链接 */
function normalizeCandidateUrlString(raw: string, baseUrl?: string): string {
  let text = (raw || '').trim()
  if (!text) return ''
  if (text.startsWith('[')) {
    const closeIdx = text.indexOf(']')
    if (closeIdx > 0) text = text.slice(closeIdx + 1).trim()
  }
  if (!text) return ''
  if (/^(?:https?:|magnet:)/i.test(text)) return text
  if (baseUrl) {
    try {
      return new URL(text, baseUrl).toString()
    } catch {
      return text
    }
  }
  return text
}

function comparableUrl(value: string, baseUrl?: string): string {
  const resolved = normalizeCandidateUrlString(value, baseUrl)
  if (!resolved) return ''
  try {
    const url = new URL(resolved)
    url.hash = ''
    const entries = [...url.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b))
    url.search = ''
    for (const [key, val] of entries) url.searchParams.append(key, val)
    return url.toString().replace(/\/$/, '')
  } catch {
    return resolved.replace(/\/$/, '')
  }
}

function extractBtihFromMagnet(value: string): string {
  if (!/^magnet:\?/i.test(value)) return ''
  const match = value.match(/[?&]xt=urn:btih:([a-zA-Z0-9]{32,40})(?:[&#]|$)/i)
  return match?.[1]?.toLowerCase() || ''
}

function resourceIds(value: string, baseUrl?: string): Set<string> {
  const ids = new Set<string>()
  const resolved = normalizeCandidateUrlString(value, baseUrl)
  if (!resolved) return ids

  const btih = extractBtihFromMagnet(resolved)
  if (btih) ids.add(`btih:${btih}`)

  try {
    const url = new URL(resolved)
    // Gazelle 等站点同时携带组 `id` 与单种 `torrentid` 时，优先锁定具体单种标识
    const specificKeys = ['torrentid', 'torrent_id']
    let hasSpecific = false
    for (const key of specificKeys) {
      const id = url.searchParams.get(key)?.trim()
      if (id) {
        ids.add(id)
        hasSpecific = true
      }
    }
    if (!hasSpecific) {
      for (const key of ['id', 'tid']) {
        const id = url.searchParams.get(key)?.trim()
        if (id) ids.add(id)
      }
    }
    for (const hashKey of ['hash', 'info_hash', 'infohash']) {
      const h = url.searchParams.get(hashKey)?.trim().toLowerCase()
      if (h && h.length >= 16) ids.add(`hash:${h}`)
    }
    const pathMatch = url.pathname.match(/(?:torrents?|details?|view|download)[/-](\d+)(?:[/?#.]|$)/i)
    if (pathMatch?.[1] && !hasSpecific) ids.add(pathMatch[1])
  } catch {
    // 非标准地址仅保留完整文本比较
  }
  return ids
}

export function findTorrentForPage(
  pageUrl: string,
  resources: AddTorrentIn[],
  siteBaseUrl?: string,
): AddTorrentIn | undefined {
  const effectiveBase = siteBaseUrl || pageUrl
  const targetUrl = comparableUrl(pageUrl, effectiveBase)
  const targetIds = resourceIds(pageUrl, effectiveBase)

  return resources.find((torrent) => {
    const candidates = [torrent.page_url || '', torrent.enclosure || ''].filter(Boolean)
    if (
      targetUrl &&
      candidates.some((value) => comparableUrl(value, effectiveBase) === targetUrl)
    ) {
      return true
    }
    if (!targetIds.size) return false
    return candidates.some((value) => {
      const ids = resourceIds(value, effectiveBase)
      return [...targetIds].some((id) => ids.has(id))
    })
  })
}

const GENERIC_NON_TITLE_PATTERNS =
  /^(?:未知种子|种子详情|種子詳情|torrent\s*details?|details?(?:\.php)?|torrents?(?:\.php)?|view|magnet|index(?:\.php)?)$/i

function cleanRawTorrentTitle(raw: string): string {
  return (raw || '')
    .replace(/^(?:\s*(?:\[[^\]]{1,24}\]|【[^】]{1,24}】)\s*)+/u, '')
    .replace(/\s*(?:-\s*powered\s+by\s+nexusphp.*|\|\s*nexusphp.*)$/iu, '')
    .replace(/\s*(?:種子詳情|种子详情|torrent\s*details?)\s*[:：-]?\s*/giu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function isUsableSearchKeyword(keyword: string, pageHost: string): boolean {
  const trimmed = keyword.trim()
  if (trimmed.length < 2) return false
  if (GENERIC_NON_TITLE_PATTERNS.test(trimmed)) return false
  if (pageHost && trimmed.toLowerCase() === pageHost.toLowerCase()) return false
  if (/^\d+$/.test(trimmed)) return false
  return true
}

/**
 * 从详情页标题或 URL 中提取用于站点接口 `keyword` 参数的候选检索词（最多 2 组）。
 */
export function buildTorrentSearchKeywords(rawTitle?: string, pageUrl?: string): string[] {
  const pageHost = pageUrl ? hostOf(pageUrl) : ''
  const result: string[] = []
  const pushUnique = (candidate: string) => {
    const normalized = candidate.replace(/\s+/g, ' ').trim().slice(0, 80).trim()
    if (!isUsableSearchKeyword(normalized, pageHost)) return
    if (!result.some((item) => item.toLowerCase() === normalized.toLowerCase())) {
      result.push(normalized)
    }
  }

  const cleaned = cleanRawTorrentTitle(rawTitle || '')
  if (cleaned && isUsableSearchKeyword(cleaned, pageHost)) {
    pushUnique(cleaned)
    // 部分站点搜索分词器对括号或长串特殊符号敏感，生成一组纯词组简写作为后备检索词
    const simplified = cleaned
      .replace(/\[[^\]]*\]|【[^】]*】|\([^)]*\)|（[^）]*）/g, ' ')
      .replace(/[._\-/:+|~]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (simplified) {
      const tokens = simplified.split(' ').filter(Boolean)
      const coreTokens = tokens.slice(0, Math.min(tokens.length, 6)).join(' ')
      pushUnique(coreTokens)
    }
  }

  if (!result.length && pageUrl) {
    try {
      const u = new URL(pageUrl)
      const paramTitle = u.searchParams.get('title') || u.searchParams.get('name') || ''
      if (paramTitle) pushUnique(cleanRawTorrentTitle(decodeURIComponent(paramTitle)))
    } catch {
      /* URL 解析失败时跳过参数提取 */
    }
  }

  return result.slice(0, 2)
}

function pageSignature(list: AddTorrentIn[]): string {
  if (!list.length) return ''
  const head = list[0]
  const tail = list[list.length - 1]
  return `${list.length}:${head.page_url || head.enclosure || head.title}::${tail.page_url || tail.enclosure || tail.title}`
}

export function isDirectEnclosureUrl(value?: string): boolean {
  const trimmed = (value || '').trim()
  return /^(?:https?:\/\/|magnet:\?)/i.test(trimmed)
}

export interface SiteResourceFetcherResult {
  ok: boolean
  data: AddTorrentIn[]
  message?: string
}

export type SiteResourceFetcher = (
  siteId: number,
  options: { page?: number; keyword?: string },
) => Promise<SiteResourceFetcherResult>

export interface ResolveSiteTorrentInput {
  pageUrl: string
  site: Site
  fallbackTitle?: string
  pageEnclosure?: string
  pageDescription?: string
  fetchResources: SiteResourceFetcher
  maxPages?: number
}

export type ResolveSiteTorrentResult =
  | {
      ok: true
      torrent: AddTorrentIn
      source: 'search' | 'browse' | 'page-enclosure'
    }
  | {
      ok: false
      reason: 'request_failed' | 'empty_resources' | 'not_matched'
      message: string
    }

/**
 * 渐进定位详情页对应的站点种子：
 * 优先按标题关键词精确搜索，未命中时回退分页浏览，最后支持详情页已提取的真实下载链接兜底。
 */
export async function resolveSiteTorrentForPage(
  input: ResolveSiteTorrentInput,
): Promise<ResolveSiteTorrentResult> {
  const {
    pageUrl,
    site,
    fallbackTitle = '',
    pageEnclosure = '',
    pageDescription = '',
    fetchResources,
    maxPages = 3,
  } = input
  const baseUrl = site.url || pageUrl
  const keywords = buildTorrentSearchKeywords(fallbackTitle, pageUrl)

  let sawAnyResources = false
  let firstErrorMessage = ''

  for (const keyword of keywords) {
    const res = await fetchResources(site.id, { page: 0, keyword })
    if (!res.ok) {
      if (!firstErrorMessage && res.message) firstErrorMessage = res.message
      continue
    }
    if (res.data.length > 0) {
      sawAnyResources = true
      const matched = findTorrentForPage(pageUrl, res.data, baseUrl)
      if (matched?.enclosure) {
        return {
          ok: true,
          torrent: buildSiteTorrent(matched, site, pageUrl, fallbackTitle),
          source: 'search',
        }
      }
    }
  }

  let prevSig = ''
  const pagesToScan = Math.max(1, maxPages)
  for (let page = 0; page < pagesToScan; page += 1) {
    const res = await fetchResources(site.id, { page })
    if (!res.ok) {
      if (!firstErrorMessage && res.message) firstErrorMessage = res.message
      break
    }
    if (!res.data.length) break
    sawAnyResources = true

    const matched = findTorrentForPage(pageUrl, res.data, baseUrl)
    if (matched?.enclosure) {
      return {
        ok: true,
        torrent: buildSiteTorrent(matched, site, pageUrl, fallbackTitle),
        source: 'browse',
      }
    }

    const sig = pageSignature(res.data)
    if (sig && sig === prevSig) break
    prevSig = sig
  }

  if (isDirectEnclosureUrl(pageEnclosure)) {
    const resolvedEnclosure = normalizeCandidateUrlString(pageEnclosure, baseUrl)
    return {
      ok: true,
      torrent: buildSiteTorrent(
        {
          title: cleanRawTorrentTitle(fallbackTitle) || fallbackTitle,
          description: pageDescription.trim(),
          enclosure: resolvedEnclosure,
          page_url: pageUrl,
        },
        site,
        pageUrl,
        fallbackTitle,
      ),
      source: 'page-enclosure',
    }
  }

  if (!sawAnyResources && firstErrorMessage) {
    return {
      ok: false,
      reason: 'request_failed',
      message: firstErrorMessage,
    }
  }

  if (!sawAnyResources) {
    return {
      ok: false,
      reason: 'empty_resources',
      message: '站点返回资源为空，请检查 MoviePilot 中该站点的 Cookie 与连通性后重试',
    }
  }

  return {
    ok: false,
    reason: 'not_matched',
    message:
      '未在站点搜索及近期资源中定位到当前种子，请从种子详情页悬浮按钮发起或改用种子链接下载',
  }
}

export function buildSiteTorrent(
  torrent: AddTorrentIn,
  site: Site,
  pageUrl: string,
  fallbackTitle = '',
): AddTorrentIn {
  const resolvedEnclosure = normalizeCandidateUrlString(torrent.enclosure, site.url || pageUrl)
  const resolvedPageUrl = normalizeCandidateUrlString(torrent.page_url || pageUrl, site.url || pageUrl)
  return {
    ...torrent,
    title: torrent.title?.trim() || fallbackTitle.trim() || '未知种子',
    description: torrent.description || '',
    enclosure: resolvedEnclosure || torrent.enclosure,
    page_url: resolvedPageUrl || pageUrl,
    site: torrent.site ?? site.id,
    site_name: torrent.site_name || site.name,
    site_cookie: torrent.site_cookie || site.cookie,
    site_ua: torrent.site_ua || site.ua,
    site_proxy: torrent.site_proxy ?? Boolean(site.is_proxy),
    site_order: torrent.site_order ?? site.pri,
    site_downloader: torrent.site_downloader || site.downloader,
  }
}
