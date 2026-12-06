import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sha256Hex } from '../core/crypto'
import type { PrivateStoreV1 } from '../core/storage-contracts'

let store: PrivateStoreV1 = { schema: 1 }

vi.mock('../core/private-vault', () => ({
  getPrivateStore: vi.fn(async () => structuredClone(store)),
  updatePrivateStore: vi.fn(async (mutator: (draft: PrivateStoreV1) => void) => {
    const draft = structuredClone(store)
    mutator(draft)
    store = draft
    return structuredClone(store)
  }),
}))
vi.mock('../core/pin-session', () => ({
  markPinSessionUnlocked: vi.fn(),
  clearPinSessionUnlocked: vi.fn(),
  isPinSessionUnlocked: vi.fn(async () => false),
}))
vi.mock('../services/webdav', () => ({ scheduleAutoBackupOnChange: vi.fn() }))
vi.mock('../services/mp-backup', () => ({ scheduleMpAutoBackupOnChange: vi.fn() }))

import {
  getPinLockoutStatus,
  hasPin,
  setPin,
  verifyPin,
} from '../services/credential'

describe('PIN 慢哈希升级与防爆破退避验证', () => {
  beforeEach(() => {
    store = { schema: 1 }
  })

  it('未设置 PIN 时验证失败', async () => {
    expect(await hasPin()).toBe(false)
    expect(await verifyPin('123456')).toBe(false)
  })

  it('新设 PIN 使用 PBKDF2 慢哈希，正确 PIN 通过，错误 PIN 拒绝', async () => {
    await setPin('123456')
    expect(store.security?.pinKdf).toBe('pbkdf2-sha256-600k')
    expect(await verifyPin('123456')).toBe(true)
    expect(await verifyPin('654321')).toBe(false)
  })

  it('兼容单轮 SHA-256 存量 PIN 并在验证通过后静默升级为 PBKDF2', async () => {
    const legacySalt = 'bGVnYWN5LXNhbHQtMTIzNA=='
    const legacyHash = await sha256Hex('246810' + legacySalt)
    store = {
      schema: 1,
      security: {
        pinSalt: legacySalt,
        pinHash: legacyHash,
      },
    }

    expect(await verifyPin('000000')).toBe(false)
    expect(store.security?.pinKdf).toBeUndefined()

    expect(await verifyPin('246810')).toBe(true)
    expect(store.security?.pinKdf).toBe('pbkdf2-sha256-600k')
    expect(store.security?.pinSalt).not.toBe(legacySalt)
    expect(store.security?.failedAttempts).toBeUndefined()
    expect(await verifyPin('246810')).toBe(true)
  })

  it('连续输错 5 次触发指数退避锁定，冷却期满后正确输入清零计数', async () => {
    await setPin('888888')
    const baseNow = 1_700_000_000_000

    for (let i = 0; i < 5; i += 1) {
      expect(await verifyPin('000000', baseNow + i * 100)).toBe(false)
    }

    const lockedStatus = await getPinLockoutStatus(baseNow + 1000)
    expect(lockedStatus.locked).toBe(true)
    expect(lockedStatus.remainingSeconds).toBeGreaterThanOrEqual(29)
    // 冷却期内即使输入正确 PIN 也拒绝解锁
    expect(await verifyPin('888888', baseNow + 5000)).toBe(false)

    // 31 秒冷却结束后允许重试，正确输入立即清零错误计数
    expect(await verifyPin('888888', baseNow + 31_000)).toBe(true)
    const unlockedStatus = await getPinLockoutStatus(baseNow + 31_000)
    expect(unlockedStatus.locked).toBe(false)
    expect(unlockedStatus.failedAttempts).toBe(0)
  })
})
