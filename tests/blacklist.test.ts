import { describe, expect, it, vi } from 'vitest'
import {
  blacklistScopeKey,
  matchesBlacklistDomain,
  mergeBlacklistEntries,
  parseBlacklistInput,
  resolveBlacklistPolicy,
} from '../core/blacklist'
import type { SiteBlacklistEntry } from '../core/types'

vi.mock('../core/private-vault', () => ({
  getPrivateStore: vi.fn(async () => ({
    vault: {
      credentials: [
        {
          id: 'mp-cred',
          name: 'MoviePilot',
          domain: 'http://192.168.1.10:3000',
          username: 'admin',
          password: 'mp-password',
          category: 'intranet',
        },
        {
          id: 'qb-cred',
          name: 'qBittorrent',
          domain: 'http://192.168.1.10:8080',
          username: 'admin',
          password: 'qb-password',
          category: 'intranet',
        },
      ],
    },
  })),
  updatePrivateStore: vi.fn(),
}))

import { getCredentialByHost } from '../services/credential'

describe('黑名单地址解析与规范化 (parseBlacklistInput)', () => {
  it('支持裸域名、完整 URL、内网 IP:端口及通配符格式', () => {
    expect(parseBlacklistInput('github.com')).toMatchObject({
      ok: true,
      normalizedDomain: 'https://github.com',
      scopeKey: 'github.com',
      displayHost: 'github.com',
      wildcard: false,
    })

    expect(parseBlacklistInput('192.168.1.10:8123/lovelace')).toMatchObject({
      ok: true,
      normalizedDomain: 'http://192.168.1.10:8123',
      scopeKey: '192.168.1.10:8123',
      displayHost: '192.168.1.10:8123',
      port: '8123',
    })

    expect(parseBlacklistInput('*.example.org')).toMatchObject({
      ok: true,
      normalizedDomain: '*.example.org',
      scopeKey: '*.example.org',
      displayHost: '*.example.org',
      wildcard: true,
    })

    expect(parseBlacklistInput('')).toMatchObject({ ok: false })
    expect(parseBlacklistInput('https://')).toMatchObject({ ok: false })
    expect(parseBlacklistInput('not a domain')).toMatchObject({ ok: false })
  })
})

describe('黑名单单向作用域与端口隔离匹配', () => {
  it('具体业务子域规则仅拦截自身与下级子域，绝不反向污染父域或兄弟子域', () => {
    const rule = 'https://blog.nas.example.com'
    expect(matchesBlacklistDomain(rule, 'https://blog.nas.example.com/login')).toBe(true)
    expect(matchesBlacklistDomain(rule, 'https://sub.blog.nas.example.com')).toBe(true)
    expect(matchesBlacklistDomain(rule, 'https://nas.example.com')).toBe(false)
    expect(matchesBlacklistDomain(rule, 'https://www.nas.example.com')).toBe(false)
    expect(matchesBlacklistDomain(rule, 'https://qb.nas.example.com')).toBe(false)
  })

  it('根域、www 主站与通配符规则向下覆盖全部子域', () => {
    for (const rule of ['example.com', 'https://www.example.com', '*.example.com']) {
      expect(matchesBlacklistDomain(rule, 'https://example.com')).toBe(true)
      expect(matchesBlacklistDomain(rule, 'https://www.example.com')).toBe(true)
      expect(matchesBlacklistDomain(rule, 'https://pt.example.com')).toBe(true)
    }
  })

  it('内网指定端口规则仅拦截同端口服务，不连坐同 IP 其他端口', () => {
    const portRule = 'http://192.168.1.10:8123'
    expect(matchesBlacklistDomain(portRule, 'http://192.168.1.10:8123')).toBe(true)
    expect(matchesBlacklistDomain(portRule, 'http://192.168.1.10:8080')).toBe(false)
    expect(matchesBlacklistDomain(portRule, 'http://192.168.1.10:3000')).toBe(false)

    const hostWideRule = 'http://192.168.1.10'
    expect(matchesBlacklistDomain(hostWideRule, 'http://192.168.1.10:8123')).toBe(true)
    expect(matchesBlacklistDomain(hostWideRule, 'http://192.168.1.10:8080')).toBe(true)
  })

  it('多条规则同时命中时按布尔 OR 叠加四项独立开关（两步验证与图片验证码解耦）', () => {
    const list: SiteBlacklistEntry[] = [
      {
        id: '1',
        domain: 'http://192.168.1.10',
        blockCredentialSavePrompt: true,
      },
      {
        id: '2',
        domain: 'http://192.168.1.10:8080',
        blockCaptchaFill: true,
        blockTotpFill: false,
      },
    ]

    const qbPolicy = resolveBlacklistPolicy(list, 'http://192.168.1.10:8080')
    expect(qbPolicy).toMatchObject({
      matched: true,
      blockLoginFill: false,
      blockCaptchaFill: true,
      blockTotpFill: false,
      blockCredentialSavePrompt: true,
    })

    const mpPolicy = resolveBlacklistPolicy(list, 'http://192.168.1.10:3000')
    expect(mpPolicy).toMatchObject({
      matched: true,
      blockLoginFill: false,
      blockCaptchaFill: false,
      blockTotpFill: false,
      blockCredentialSavePrompt: true,
    })
  })

  it('mergeBlacklistEntries 增量合并保留本地规则并按 scopeKey 去重，过滤无规则空条目', () => {
    const existing: SiteBlacklistEntry[] = [
      {
        id: 'local-1',
        domain: 'https://keep.local.org',
        name: '本地保留站',
        blockLoginFill: true,
      },
      {
        id: 'local-2',
        domain: 'https://shared.example.org',
        name: 'shared.example.org',
        blockCredentialSavePrompt: true,
      },
    ]
    const incoming: SiteBlacklistEntry[] = [
      {
        id: 'imp-1',
        domain: 'shared.example.org',
        name: '共享站点名称',
        blockTotpFill: true,
      },
      {
        id: 'imp-empty',
        domain: 'empty.example.org',
        blockLoginFill: false,
        blockCaptchaFill: false,
        blockTotpFill: false,
        blockCredentialSavePrompt: false,
      },
    ]

    const merged = mergeBlacklistEntries(existing, incoming)
    expect(merged).toHaveLength(2)
    const shared = merged.find((e) => blacklistScopeKey(e.domain) === 'shared.example.org')
    expect(shared).toMatchObject({
      name: '共享站点名称',
      blockCredentialSavePrompt: true,
      blockTotpFill: true,
      blockLoginFill: false,
    })
  })
})

describe('同 IP 不同端口的内网凭据精准隔离匹配', () => {
  it('按完整 origin 端口分别匹配对应内网服务凭据，不再因多条同 IP 记录返回 null', async () => {
    const mp = await getCredentialByHost('http://192.168.1.10:3000')
    const qb = await getCredentialByHost('http://192.168.1.10:8080')
    expect(mp?.password).toBe('mp-password')
    expect(qb?.password).toBe('qb-password')
  })
})
