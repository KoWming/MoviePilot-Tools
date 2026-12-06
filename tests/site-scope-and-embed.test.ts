import { describe, expect, it } from 'vitest'
import { resolveEarlyEmbedBgColor } from '../content/mp-bridge'
import { isOriginInConfiguredScope, type ConfiguredScopeSources } from '../services/site-scope'

const sampleSources: ConfiguredScopeSources = {
  serverUrls: ['http://192.168.1.10:3000', 'https://mp.myhome.example.com'],
  sites: [
    {
      id: 1,
      name: 'M-Team',
      domain: 'kp.m-team.cc',
      url: 'https://kp.m-team.cc/',
    },
    {
      id: 2,
      name: '内网测试站',
      domain: '192.168.1.20',
      url: 'http://192.168.1.20:8090/',
    },
  ],
  supporting: {
    'audiences.me': {
      id: 'audiences',
      name: 'Audiences',
      domain: 'audiences.me',
    },
  },
  aliases: [{ siteId: '1', domain: 'xp.m-team.io' }],
  credentialDomains: ['https://vault.corp.example.org', 'http://192.168.1.10:9090'],
  totpTargets: [{ domain: 'auth.id.example.net', url: 'https://login.auth.id.example.net/otp' }],
}

describe('网页增强关联站点范围与内嵌底色策略', () => {
  it('命中已配置的 MoviePilot 服务端，且严格隔离同内网 IP 的其他端口（如 qBittorrent）', () => {
    expect(isOriginInConfiguredScope('http://192.168.1.10:3000/#/login', sampleSources)).toBe(true)
    expect(isOriginInConfiguredScope('https://mp.myhome.example.com/#/plugins', sampleSources)).toBe(true)
    // 同 NAS 上的 qBittorrent 8080 端口不应误命中
    expect(isOriginInConfiguredScope('http://192.168.1.10:8080/', sampleSources)).toBe(false)
  })

  it('命中已配置 PT 站、内置支持 PT 站及自定义备用域名', () => {
    expect(isOriginInConfiguredScope('https://kp.m-team.cc/details.php?id=1', sampleSources)).toBe(true)
    expect(isOriginInConfiguredScope('https://xp.m-team.io/login', sampleSources)).toBe(true)
    expect(isOriginInConfiguredScope('https://audiences.me/login.php', sampleSources)).toBe(true)
    expect(isOriginInConfiguredScope('http://192.168.1.20:8090/details.php?id=2', sampleSources)).toBe(true)
    expect(isOriginInConfiguredScope('http://192.168.1.20:8080/', sampleSources)).toBe(false)
  })

  it('命中已保存凭据与 TOTP 站点，支持单向子域继承且不污染父域名', () => {
    expect(isOriginInConfiguredScope('https://sub.vault.corp.example.org/login', sampleSources)).toBe(true)
    expect(isOriginInConfiguredScope('https://corp.example.org/login', sampleSources)).toBe(false)
    expect(isOriginInConfiguredScope('http://192.168.1.10:9090/login', sampleSources)).toBe(true)
    expect(isOriginInConfiguredScope('https://sub.auth.id.example.net/2fa', sampleSources)).toBe(true)
  })

  it('无关论坛与普通网页在仅关联站点模式下返回 false', () => {
    expect(isOriginInConfiguredScope('https://keylol.com/forum.php', sampleSources)).toBe(false)
    expect(isOriginInConfiguredScope('https://www.ppxclub.com/member.php?mod=logging', sampleSources)).toBe(false)
    expect(isOriginInConfiguredScope('chrome-extension://abcdef/popup.html', sampleSources)).toBe(false)
  })

  it('插件管理内嵌首屏底色跟随嵌入主题参数切换暗色与亮色', () => {
    expect(
      resolveEarlyEmbedBgColor(
        'https://mp.example.com/#/plugins?tab=installed&theme=dark&embed=1&embed_nonce=1234567890abcdef',
      ),
    ).toBe('#121212')
    expect(
      resolveEarlyEmbedBgColor(
        'https://mp.example.com/#/plugins?tab=installed&theme=light&embed=1&embed_nonce=1234567890abcdef',
      ),
    ).toBe('#f4f7fb')
  })
})
