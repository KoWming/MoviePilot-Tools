import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildSiteRows,
  evalSiteFlags,
  hasCookieDiff,
  syncSiteToServer,
  type Site,
} from '../services/site-manage'
import { buildBrowserCookieMap, getDomainCookies, isAuthCookieName } from '../utils/cookie'

describe('Cookie 差异比对 (hasCookieDiff)', () => {
  it('当两端 Cookie 完全一致时，返回 false', () => {
    const server = 'c_secure_uid=12345; c_secure_pass=abcdef123456'
    const browser = 'c_secure_uid=12345; c_secure_pass=abcdef123456'
    expect(hasCookieDiff(server, browser)).toBe(false)
  })

  it('键的顺序不同时，应判定为一致 (false)', () => {
    const server = 'c_secure_uid=12345; c_secure_pass=abcdef123456'
    const browser = 'c_secure_pass=abcdef123456; c_secure_uid=12345'
    expect(hasCookieDiff(server, browser)).toBe(false)
  })

  it('浏览器多出统计、CDN 或偏好等无害噪声 Cookie 时，应判定为一致 (false)', () => {
    const server = 'c_secure_uid=12345; c_secure_pass=abcdef123456'
    const browser =
      'c_secure_uid=12345; c_secure_pass=abcdef123456; cf_clearance=noise123; _ga=GA1.2.345; theme=dark; lang=zh_CN; hm_lvt_abc=123456'
    expect(hasCookieDiff(server, browser)).toBe(false)
  })

  it('服务端关键凭证值被修改时，应判定为有差异 (true)', () => {
    const server = 'c_secure_uid=12345; c_secure_pass=old_pass'
    const browser = 'c_secure_uid=12345; c_secure_pass=new_pass'
    expect(hasCookieDiff(server, browser)).toBe(true)
  })

  it('服务端缺少凭证项时，应判定为有差异 (true)', () => {
    const server = 'c_secure_uid=12345'
    const browser = 'c_secure_uid=12345; c_secure_pass=abcdef'
    expect(hasCookieDiff(server, browser)).toBe(true)
  })

  it('浏览器缺少服务端的凭据时，应判定为有差异 (true)', () => {
    const server = 'c_secure_uid=12345; c_secure_pass=abcdef'
    const browser = 'c_secure_uid=12345'
    expect(hasCookieDiff(server, browser)).toBe(true)
  })

  it('XSRF-TOKEN、_cfuvid、acw_tc 等每次请求自动轮换的瞬态 Cookie 变化时不误报差异', () => {
    const server =
      'c_secure_uid=12345; c_secure_pass=abcdef; XSRF-TOKEN=old_sig; _cfuvid=cf1; acw_tc=acw1; SERVERID=s1'
    const browser =
      'c_secure_uid=12345; c_secure_pass=abcdef; XSRF-TOKEN=new_sig; _cfuvid=cf2; acw_tc=acw2; SERVERID=s2'
    expect(hasCookieDiff(server, browser)).toBe(false)
  })

  it('忽略服务端旧配置中值为空串或 deleted 的失效清除项', () => {
    const server = 'c_secure_uid=12345; c_secure_pass=abcdef; c_secure_tracker_ssl=deleted; empty_opt='
    const browser = 'c_secure_uid=12345; c_secure_pass=abcdef'
    expect(hasCookieDiff(server, browser)).toBe(false)
  })

  it('精准识别 Discuz、NexusPHP 变体及 Gazelle 的后缀/特殊鉴权 Cookie 名', () => {
    for (const name of ['cdb_2132_auth', 'cdb_2132_saltkey', 'nexusphp_u2', 'keeplogged', 'tp', 'my_uid']) {
      expect(isAuthCookieName(name)).toBe(true)
    }
    for (const noise of ['XSRF-TOKEN', 'csrf_token', '_cfuvid', 'acw_tc']) {
      expect(isAuthCookieName(noise)).toBe(false)
    }
  })
})

describe('子域名、父域名与备用域名会话归并及 UA 判定', () => {
  it('二级子域名站点在父域存在鉴权 Cookie 时不截断子域 host-only Cookie，且同名键以子域为准', () => {
    const map = buildBrowserCookieMap([
      { domain: '.hares.top', hostOnly: false, path: '/', name: 'remember_web_abc', value: 'parent_tok' },
      { domain: '.hares.top', hostOnly: false, path: '/', name: 'c_secure_pass', value: 'stale_parent_pass' },
      { domain: 'club.hares.top', hostOnly: true, path: '/', name: 'c_secure_uid', value: '888' },
      { domain: 'club.hares.top', hostOnly: true, path: '/', name: 'c_secure_pass', value: 'fresh_sub_pass' },
      // 无关子路径的残留同名 Cookie 不应污染根路径请求头
      { domain: 'club.hares.top', hostOnly: true, path: '/login', name: 'c_secure_pass', value: 'login_path_old' },
    ])

    const site: Site = {
      id: 10,
      name: '白兔',
      domain: 'hares.top',
      url: 'https://club.hares.top/',
      cookie: 'remember_web_abc=parent_tok; c_secure_uid=888; c_secure_pass=fresh_sub_pass',
      ua: 'Mozilla/5.0 TestUA',
    }

    const rows = buildSiteRows({
      configured: [site],
      supporting: { 'hares.top': { name: '白兔', url: 'https://club.hares.top/' } },
      browserMap: map,
      browserUA: 'Mozilla/5.0 TestUA',
    })

    expect(rows).toHaveLength(1)
    expect(rows[0]!.flags.notLoggedIn).toBe(false)
    expect(rows[0]!.flags.cookieDiff).toBe(false)
    expect(rows[0]!.flags.uaDiff).toBe(false)
  })

  it('主域名未登录但绑定的自定义备用域名已登录时，自动采用备用域名会话', () => {
    const map = buildBrowserCookieMap([
      { domain: 'mirror.pt.test', hostOnly: true, path: '/', name: 'c_secure_uid', value: '77' },
      { domain: 'mirror.pt.test', hostOnly: true, path: '/', name: 'c_secure_pass', value: 'ok77' },
    ])

    const site: Site = {
      id: 22,
      name: '镜像站',
      domain: 'origin.pt.test',
      url: 'https://origin.pt.test/',
      cookie: 'c_secure_uid=77; c_secure_pass=ok77',
      ua: 'Mozilla/5.0 TestUA',
    }

    const rows = buildSiteRows({
      configured: [site],
      supporting: {},
      browserMap: map,
      browserUA: 'Mozilla/5.0 TestUA',
      customAliases: [{ siteId: '22', domain: 'mirror.pt.test', updatedAt: Date.now() }],
    })

    expect(rows[0]!.flags.notLoggedIn).toBe(false)
    expect(rows[0]!.flags.cookieDiff).toBe(false)
  })

  it('纯 API 站点在服务端未填 UA 时不误报 UA 差异，已填旧 UA 时正常提示更新', () => {
    const emptyServerUaFlags = evalSiteFlags({
      inConfigured: true,
      supported: true,
      isApi: true,
      hasAuthSession: false,
      serverCookie: '',
      serverUA: '',
      browserUA: 'Mozilla/5.0 Chrome/132.0',
    })
    expect(emptyServerUaFlags.uaDiff).toBe(false)

    const outdatedServerUaFlags = evalSiteFlags({
      inConfigured: true,
      supported: true,
      isApi: true,
      hasAuthSession: false,
      serverCookie: '',
      serverUA: 'Mozilla/5.0 Chrome/120.0',
      browserUA: 'Mozilla/5.0 Chrome/132.0',
    })
    expect(outdatedServerUaFlags.uaDiff).toBe(true)
  })
})

describe('getDomainCookies 抓取', () => {
  const originalChrome = globalThis.chrome

  afterEach(() => {
    globalThis.chrome = originalChrome
  })

  it('能同时结合 url 与 domain 查询并合并去重父级与子级 Cookie', async () => {
    const mockCookiesByUrl = [
      { name: 'parent_auth', value: 'root123', domain: '.ptsite.test', path: '/' },
      { name: 'sub_session', value: 'sub456', domain: 'sub.ptsite.test', path: '/' },
    ]
    const mockCookiesByDomain = [
      { name: 'sub_session', value: 'sub456', domain: 'sub.ptsite.test', path: '/' },
      { name: 'domain_extra', value: 'ext789', domain: 'sub.ptsite.test', path: '/' },
    ]

    globalThis.chrome = {
      cookies: {
        getAll: vi.fn(
          (
            details: { url?: string; domain?: string },
            cb: (c: typeof mockCookiesByUrl) => void,
          ) => {
            if (details.url) {
              cb(mockCookiesByUrl)
            } else {
              cb(mockCookiesByDomain)
            }
          },
        ),
      },
    } as unknown as typeof chrome

    const result = await getDomainCookies('https://sub.ptsite.test')
    expect(result).toContain('parent_auth=root123')
    expect(result).toContain('sub_session=sub456')
    expect(result).toContain('domain_extra=ext789')
  })
})

import { api } from '../core/http'

describe('syncSiteToServer 写入逻辑', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('V3 环境优先调用 /api/v1/site/cookie/{id}/set 原子保存 Cookie 与 UA', async () => {
    const postSpy = vi
      .spyOn(api, 'post')
      .mockResolvedValueOnce({ ok: true, data: { success: true, message: '' }, status: 200 })
    const putSpy = vi.spyOn(api, 'put')

    const site: Site = {
      id: 5,
      name: 'V3测试站',
      url: 'https://pt.test',
      cookie: 'old_cookie=1',
      browserCookies: 'c_secure_uid=999; c_secure_pass=valid',
    }

    const outcome = await syncSiteToServer(site)
    expect(outcome.ok).toBe(true)
    expect(postSpy).toHaveBeenCalledWith(
      '/api/v1/site/cookie/5/set',
      expect.objectContaining({ cookie: 'c_secure_uid=999; c_secure_pass=valid' }),
    )
    expect(putSpy).not.toHaveBeenCalled()
  })

  it('当服务端返回 404（V2 环境）时回退 PUT /api/v1/site/ 并剥离前端运行态字段', async () => {
    vi.spyOn(api, 'post').mockResolvedValueOnce({ ok: false, data: null, status: 404 })
    let capturedPayload: Record<string, unknown> | null = null
    vi.spyOn(api, 'put').mockImplementation(async (_url, body) => {
      capturedPayload = body as Record<string, unknown>
      return { ok: true, data: { success: true }, status: 200 }
    })

    const site: Site = {
      id: 1,
      name: '测试站',
      url: 'https://pt.test',
      cookie: 'old_cookie=1',
      browserCookies: 'c_secure_uid=999; c_secure_pass=valid',
      cookieDiff: true,
      isDisabled: false,
    }

    const outcome = await syncSiteToServer(site)
    expect(outcome.ok).toBe(true)
    expect(capturedPayload?.cookie).toBe('c_secure_uid=999; c_secure_pass=valid')
    expect(capturedPayload).not.toHaveProperty('browserCookies')
    expect(capturedPayload).not.toHaveProperty('cookieDiff')
    expect(capturedPayload).not.toHaveProperty('isDisabled')
  })
})
