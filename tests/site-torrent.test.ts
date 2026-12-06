// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import type { AddTorrentIn, Site, SiteDomainAlias, SiteSupportingInfo } from '../core/types'
import { extractPageTorrentMeta } from '../content/pt-float'
import {
  buildSiteTorrent,
  buildTorrentSearchKeywords,
  findConfiguredSiteForUrl,
  findTorrentForPage,
  resolveSiteTorrentForPage,
} from '../services/site-torrent'

const sites: Site[] = [
  {
    id: 21,
    name: '测试站点',
    domain: 'tracker.example.net',
    url: 'https://tracker.example.net/',
    cookie: 'uid=1; pass=secret',
    ua: 'Test-UA',
    downloader: 'qBittorrent',
    is_proxy: true,
    pri: 2,
  },
]

const supporting: Record<string, SiteSupportingInfo> = {
  'example.net': {
    id: 900,
    name: '测试站点',
    domain: 'example.net',
  },
  'example.org': {
    id: 900,
    name: '测试站点',
    domain: 'example.org',
  },
}

const aliases: SiteDomainAlias[] = [
  { siteId: '21', domain: 'backup.example.com' },
]

describe('PT 站种子下载匹配与渐进检索', () => {
  it('支持主域名、自定义备用域名和 supporting 同身份域名', () => {
    expect(findConfiguredSiteForUrl('https://tracker.example.net/details.php?id=1', sites, supporting, aliases)?.id).toBe(21)
    expect(findConfiguredSiteForUrl('https://backup.example.com/details.php?id=1', sites, supporting, aliases)?.id).toBe(21)
    expect(findConfiguredSiteForUrl('https://example.org/details.php?id=1', sites, supporting, aliases)?.id).toBe(21)
  })

  it('按完整详情页、相对路径、动态前缀或精确单种 ID 匹配真实资源', () => {
    const resources: AddTorrentIn[] = [
      {
        title: 'Movie.2026.1080p',
        enclosure: '[mteam]download.php?id=876&passkey=x',
        page_url: 'details.php?id=876',
      },
      {
        title: 'Gazelle.Group.1080p',
        enclosure: 'https://tracker.example.net/torrents.php?action=download&id=201',
        page_url: 'https://tracker.example.net/torrents.php?id=100&torrentid=201',
      },
      {
        title: 'Gazelle.Group.2160p',
        enclosure: 'https://tracker.example.net/torrents.php?action=download&id=202',
        page_url: 'https://tracker.example.net/torrents.php?id=100&torrentid=202',
      },
    ]
    expect(
      findTorrentForPage('https://tracker.example.net/details.php?id=876', resources, sites[0].url)
        ?.title,
    ).toBe('Movie.2026.1080p')
    expect(
      findTorrentForPage('https://tracker.example.net/torrents/876', resources, sites[0].url)
        ?.title,
    ).toBe('Movie.2026.1080p')
    // Gazelle 存在组 id=100 与单种 torrentid=202 时，必须精确命中 202 而非同组的 201
    expect(
      findTorrentForPage(
        'https://tracker.example.net/torrents.php?id=100&torrentid=202',
        resources,
        sites[0].url,
      )?.title,
    ).toBe('Gazelle.Group.2160p')
  })

  it('从详情页标题提取干净的搜索关键词并过滤无效词', () => {
    const keywords = buildTorrentSearchKeywords(
      '[Free][置顶] Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.H.265',
      'https://tracker.example.net/details.php?id=999',
    )
    expect(keywords[0]).toBe('Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.H.265')
    expect(keywords[1]).toBe('Dune Part Two 2024 2160p WEB')
    expect(
      buildTorrentSearchKeywords('未知种子', 'https://tracker.example.net/details.php?id=999'),
    ).toEqual([])
  })

  it('老种不在首页时优先通过 keyword 搜索直接命中', async () => {
    const fetchResources = vi.fn(async (_siteId: number, opts: { page?: number; keyword?: string }) => {
      if (opts.keyword?.includes('Interstellar')) {
        return {
          ok: true,
          data: [
            {
              title: 'Interstellar.2014.UHD.BluRay.2160p',
              enclosure: 'download.php?id=54321&passkey=abc',
              page_url: 'details.php?id=54321',
              size: 88_000_000_000,
            },
          ],
        }
      }
      return { ok: true, data: [] }
    })

    const res = await resolveSiteTorrentForPage({
      pageUrl: 'https://tracker.example.net/details.php?id=54321',
      site: sites[0],
      fallbackTitle: 'Interstellar.2014.UHD.BluRay.2160p',
      fetchResources,
    })

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.source).toBe('search')
      expect(res.torrent.enclosure).toBe(
        'https://tracker.example.net/download.php?id=54321&passkey=abc',
      )
      expect(res.torrent.site_cookie).toBe('uid=1; pass=secret')
    }
    expect(fetchResources).toHaveBeenCalledTimes(1)
  })

  it('无关键词或搜索未命中时支持有限翻页，遇到重复页立即停止', async () => {
    const page0: AddTorrentIn[] = [
      { title: 'New.1', enclosure: 'download.php?id=1', page_url: 'details.php?id=1' },
    ]
    const page1: AddTorrentIn[] = [
      { title: 'Target.Old', enclosure: 'download.php?id=777', page_url: 'details.php?id=777' },
    ]
    const fetchResources = vi.fn(async (_siteId: number, opts: { page?: number }) => ({
      ok: true,
      data: opts.page === 1 ? page1 : page0,
    }))

    const hit = await resolveSiteTorrentForPage({
      pageUrl: 'https://tracker.example.net/details.php?id=777',
      site: sites[0],
      fallbackTitle: 'details.php',
      fetchResources,
    })
    expect(hit.ok).toBe(true)
    if (hit.ok) expect(hit.source).toBe('browse')

    // 若站点忽略 page 参数始终返回相同列表，查完 page=1 发现重复后不再请求 page=2
    const staticFetcher = vi.fn(async () => ({ ok: true, data: page0 }))
    const miss = await resolveSiteTorrentForPage({
      pageUrl: 'https://tracker.example.net/details.php?id=999999',
      site: sites[0],
      fallbackTitle: 'details.php',
      fetchResources: staticFetcher,
      maxPages: 3,
    })
    expect(staticFetcher).toHaveBeenCalledTimes(2)
    expect(miss.ok).toBe(false)
    if (!miss.ok) {
      expect(miss.reason).toBe('not_matched')
      expect(miss.message).not.toContain('Cookie')
    }
  })

  it('站点返回全空列表时提示检查 Cookie，详情页带有直链时走兜底构造', async () => {
    const emptyFetcher = vi.fn(async () => ({ ok: true, data: [] }))

    const emptyRes = await resolveSiteTorrentForPage({
      pageUrl: 'https://tracker.example.net/details.php?id=88888',
      site: sites[0],
      fallbackTitle: 'Classic.Movie.1999.1080p',
      fetchResources: emptyFetcher,
    })
    expect(emptyRes.ok).toBe(false)
    if (!emptyRes.ok) {
      expect(emptyRes.reason).toBe('empty_resources')
      expect(emptyRes.message).toContain('Cookie')
    }

    const fallbackRes = await resolveSiteTorrentForPage({
      pageUrl: 'https://tracker.example.net/details.php?id=88888',
      site: sites[0],
      fallbackTitle: '[Free] Classic.Movie.1999.1080p',
      pageEnclosure: 'https://tracker.example.net/download.php?id=88888&downhash=xyz',
      pageDescription: '经典老片 4K 修复中字',
      fetchResources: emptyFetcher,
    })
    expect(fallbackRes.ok).toBe(true)
    if (fallbackRes.ok) {
      expect(fallbackRes.source).toBe('page-enclosure')
      expect(fallbackRes.torrent).toMatchObject({
        title: 'Classic.Movie.1999.1080p',
        description: '经典老片 4K 修复中字',
        enclosure: 'https://tracker.example.net/download.php?id=88888&downhash=xyz',
        site: 21,
        site_cookie: 'uid=1; pass=secret',
      })
    }
  })

  it('从真实 PT 详情页 DOM 提取标题、副标题与匹配当前 ID 的种子直链', () => {
    const doc = new DOMParser().parseFromString(
      `<!doctype html>
      <html>
        <head><title>Blade.Runner.1982.2160p.UHD - 测试站点</title></head>
        <body>
          <h1 id="top">Blade.Runner.1982.2160p.UHD</h1>
          <table>
            <tr><td class="rowhead">副标题</td><td class="rowfollow">银翼杀手 最终剪辑版 国英双语</td></tr>
            <tr>
              <td class="rowhead">行为</td>
              <td class="rowfollow">
                <a href="downloadsubs.php?id=65432">下载字幕</a>
                <a href="download.php?id=11111&passkey=other">侧栏推荐种子</a>
                <a href="download.php?id=65432&passkey=mysecret">下载种子</a>
              </td>
            </tr>
          </table>
        </body>
      </html>`,
      'text/html',
    )

    const meta = extractPageTorrentMeta(
      doc,
      'https://tracker.example.net/details.php?id=65432&hit=1',
    )
    expect(meta).toEqual({
      title: 'Blade.Runner.1982.2160p.UHD',
      enclosure: 'https://tracker.example.net/download.php?id=65432&passkey=mysecret',
      description: '银翼杀手 最终剪辑版 国英双语',
    })
  })

  it('构建下载参数时保留资源字段并补齐站点鉴权', () => {
    const torrent = buildSiteTorrent(
      {
        title: 'Movie.2026.1080p',
        enclosure: 'https://example.org/download.php?id=876',
        page_url: 'https://example.org/details.php?id=876',
        size: 1024,
        seeders: 8,
      },
      sites[0],
      'https://backup.example.com/details.php?id=876',
    )
    expect(torrent).toMatchObject({
      site: 21,
      site_name: '测试站点',
      site_cookie: 'uid=1; pass=secret',
      site_ua: 'Test-UA',
      site_proxy: true,
      site_order: 2,
      site_downloader: 'qBittorrent',
      size: 1024,
      seeders: 8,
    })
  })
})
