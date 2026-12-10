import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  publicStore: { schema: 1 } as Record<string, unknown>,
  getPublicStoreCalls: 0,
}))

vi.mock('../core/http', () => ({
  api: {
    get: vi.fn(),
  },
}))

vi.mock('../core/store-repository', () => ({
  getPublicStore: vi.fn(async () => {
    state.getPublicStoreCalls += 1
    return structuredClone(state.publicStore)
  }),
  updatePublicStore: vi.fn(async () => structuredClone(state.publicStore)),
  storeRepository: {
    getCache: vi.fn(async () => null),
    setCache: vi.fn(async () => undefined),
  },
}))

vi.mock('../core/private-vault', () => ({
  getPrivateStore: vi.fn(async () => ({ schema: 1 })),
  updatePrivateStore: vi.fn(async () => ({ schema: 1 })),
}))

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
  state.publicStore = { schema: 1 }
  state.getPublicStoreCalls = 0
})

describe('withSiteDisableStates', () => {
  it('一次读取公共存储，批量补齐禁用与不自动更新状态', async () => {
    state.publicStore = {
      schema: 1,
      sites: {
        disabledIds: [1, 3],
        autoUpdateDisabledIds: [2],
      },
    }
    const { withSiteDisableStates } = await import('../services/site-manage')

    await expect(
      withSiteDisableStates([
        { id: 1, name: 'A', domain: 'a.example.com' },
        { id: 2, name: 'B', domain: 'b.example.com' },
        { id: 3, name: 'C', domain: 'c.example.com' },
        { id: 4, name: 'D', domain: 'd.example.com' },
      ]),
    ).resolves.toEqual([
      expect.objectContaining({ id: 1, isDisabled: true, isUpdateDisabled: false }),
      expect.objectContaining({ id: 2, isDisabled: false, isUpdateDisabled: true }),
      expect.objectContaining({ id: 3, isDisabled: true, isUpdateDisabled: false }),
      expect.objectContaining({ id: 4, isDisabled: false, isUpdateDisabled: false }),
    ])
    expect(state.getPublicStoreCalls).toBe(1)
  })
})
