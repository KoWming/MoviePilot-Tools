import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { StorageItemKey } from 'wxt/storage'

const storageValues = vi.hoisted(() => new Map<string, unknown>())
const authMocks = vi.hoisted(() => ({
  getActiveBaseUrl: vi.fn(async () => 'https://mp.local.test'),
  getActiveToken: vi.fn(async () => 'expired-token'),
  clearActiveSession: vi.fn(async () => undefined),
}))

vi.mock('wxt/storage', () => ({
  storage: {
    getItem: vi.fn(async (key: string) => structuredClone(storageValues.get(key) ?? null)),
    setItem: vi.fn(async (key: string, value: unknown) => {
      storageValues.set(key, structuredClone(value))
    }),
    removeItem: vi.fn(async (key: string) => {
      storageValues.delete(key)
    }),
    snapshot: vi.fn(async () => ({})),
    watch: vi.fn(() => () => undefined),
  },
}))

vi.mock('../core/auth-session', () => ({
  getActiveBaseUrl: authMocks.getActiveBaseUrl,
  getActiveToken: authMocks.getActiveToken,
  clearActiveSession: authMocks.clearActiveSession,
  getAuthSessionState: vi.fn(async () => ({ accounts: [] })),
}))

import { onUnauthorized, registerTokenRefreshHandler, request } from '../core/http'
import { StoreRepository, type StoreDriver } from '../core/store-repository'
import {
  checkPendingCredForSender,
  confirmPendingCredForSender,
  resolveTrustedSender,
  stagePendingCredForSender,
} from '../services/content-gateway'
import { loadPtCredentials } from '../services/credential'
import { encodeWebDavBasicAuth } from '../services/webdav'

class SharedMemoryDriver implements StoreDriver {
  readonly data = new Map<StorageItemKey, unknown>()

  async get<T>(key: StorageItemKey): Promise<T | null> {
    return (structuredClone(this.data.get(key)) as T | undefined) ?? null
  }

  async set<T>(key: StorageItemKey, value: T): Promise<void> {
    this.data.set(key, structuredClone(value))
  }

  async remove(key: StorageItemKey): Promise<void> {
    this.data.delete(key)
  }

  async snapshot(): Promise<Record<string, unknown>> {
    return {}
  }
}

describe('安全性与稳定性审计加固回归测试', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    storageValues.clear()
    authMocks.getActiveBaseUrl.mockResolvedValue('https://mp.local.test')
    authMocks.getActiveToken.mockResolvedValue('expired-token')
    authMocks.clearActiveSession.mockClear()
    registerTokenRefreshHandler(null)
    onUnauthorized(null)
  })

  it('跨上下文共享底层存储时，两个独立 StoreRepository 实例并发写入不会丢失彼此变更', async () => {
    const sharedDriver = new SharedMemoryDriver()
    const popupRepo = new StoreRepository(sharedDriver)
    const backgroundRepo = new StoreRepository(sharedDriver)

    await Promise.all([
      popupRepo.updatePublicStore(async (draft) => {
        await new Promise((r) => setTimeout(r, 15))
        draft.ui = { ...(draft.ui || {}), theme: 'dark' }
      }),
      backgroundRepo.updatePublicStore(async (draft) => {
        await new Promise((r) => setTimeout(r, 5))
        draft.automation = { ...(draft.automation || {}), cookieUaLastDaily: '2026-12-06' }
      }),
    ])

    const finalStore = await popupRepo.getPublicStore()
    expect(finalStore.ui?.theme).toBe('dark')
    expect(finalStore.automation?.cookieUaLastDaily).toBe('2026-12-06')
  })

  it('resolveTrustedSender 强制绑定 sender.tab 真实来源，阻断网页脚本跨域名伪造读取', () => {
    const spoofedSender = {
      url: 'https://forum.evil.example/login',
      tab: { id: 42, url: 'https://forum.evil.example/login' },
    } as unknown as chrome.runtime.MessageSender

    const resolved = resolveTrustedSender(spoofedSender, 'https://kp.m-team.cc')
    expect(resolved?.origin).toBe('https://forum.evil.example')
    expect(resolved?.hostname).toBe('forum.evil.example')
    expect(resolved?.tabKey).toBe('42::https://forum.evil.example')

    const chromePageSender = {
      url: 'chrome://extensions/',
      tab: { id: 99, url: 'chrome://extensions/' },
    } as unknown as chrome.runtime.MessageSender
    expect(resolveTrustedSender(chromePageSender, 'https://kp.m-team.cc')).toBeNull()
  })

  it('后台会话级暂存凭据闭环运行且确认后立即销毁内存记录', async () => {
    const sender = {
      url: 'https://pt.example.org/login.php',
      tab: { id: 7, url: 'https://pt.example.org/login.php' },
    } as unknown as chrome.runtime.MessageSender

    expect(
      await stagePendingCredForSender(sender, {
        username: 'alice',
        password: 'S3cretPassword!',
      }),
    ).toBe(true)

    const check = await checkPendingCredForSender(sender)
    expect(check).toMatchObject({
      shouldPrompt: true,
      mode: 'save',
      domain: 'https://pt.example.org',
      username: 'alice',
    })

    const confirmed = await confirmPendingCredForSender(sender, '示例 PT 站')
    expect(confirmed.ok).toBe(true)

    // 确认落盘后暂存记录立即清除，二次检查不再重复提示
    expect((await checkPendingCredForSender(sender)).shouldPrompt).toBe(false)
    const saved = await loadPtCredentials()
    expect(saved).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          domain: 'https://pt.example.org',
          username: 'alice',
          password: 'S3cretPassword!',
        }),
      ]),
    )
  })

  it('HTTP 请求超时自动中断，且并发 401 共享单飞刷新与单次会话清理', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason || new Error('Aborted'))
          })
        }),
    )

    const timeoutRes = await request('/api/v1/site/', { timeoutMs: 25 })
    expect(timeoutRes.ok).toBe(false)
    expect(timeoutRes.error).toContain('超时')

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ detail: 'token expired' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    const refreshSpy = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20))
      return null
    })
    const unauthorizedSpy = vi.fn()
    registerTokenRefreshHandler(refreshSpy)
    onUnauthorized(unauthorizedSpy)

    await Promise.all([
      request('/api/v1/site/'),
      request('/api/v1/download/'),
      request('/api/v1/user/current'),
    ])

    expect(refreshSpy).toHaveBeenCalledTimes(1)
    expect(authMocks.clearActiveSession).toHaveBeenCalledTimes(1)
    expect(unauthorizedSpy).toHaveBeenCalledTimes(1)
  })

  it('WebDAV Basic Auth 支持中文与特殊字符账号密码，不抛 btoa Latin1 异常', () => {
    const header = encodeWebDavBasicAuth('管理员_NAS', 'P@ss密码！2026')
    expect(header.startsWith('Basic ')).toBe(true)
    const decodedBytes = Uint8Array.from(atob(header.slice(6)), (c) => c.charCodeAt(0))
    expect(new TextDecoder().decode(decodedBytes)).toBe('管理员_NAS:P@ss密码！2026')
  })
})
