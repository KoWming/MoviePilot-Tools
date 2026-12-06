import { beforeEach, describe, expect, it, vi } from 'vitest'

const apiGet = vi.fn()
const apiPut = vi.fn()

vi.mock('../core/http', () => ({
  api: {
    get: (...args: unknown[]) => apiGet(...args),
    put: (...args: unknown[]) => apiPut(...args),
  },
  request: vi.fn(),
}))

import {
  fetchCurrentUser,
  formatVersionWithLatest,
  pickLatestReleaseTag,
  updateCurrentUserProfile,
} from '../services/user'

describe('User 服务数据解析', () => {
  beforeEach(() => {
    apiGet.mockReset()
    apiPut.mockReset()
  })

  it('兼容 V2 原生 UserInfo 对象返回', async () => {
    const rawUser = { id: 1, name: 'admin', is_superuser: true }
    apiGet.mockResolvedValueOnce({ ok: true, data: rawUser })

    const user = await fetchCurrentUser()
    expect(user).toEqual(rawUser)
  })

  it('兼容 V3 响应信封（{ success: true, data: UserInfo }）结构解包', async () => {
    const rawUser = { id: 2, name: 'normal_user', is_superuser: false }
    apiGet.mockResolvedValueOnce({
      ok: true,
      data: {
        success: true,
        message: '',
        data: rawUser,
      },
    })

    const user = await fetchCurrentUser()
    expect(user).toEqual(rawUser)
  })

  it('请求失败或返回 null 时返回 null', async () => {
    apiGet.mockResolvedValueOnce({ ok: false, data: null })
    const user = await fetchCurrentUser()
    expect(user).toBeNull()
  })

  it('版本标签筛选返回最新 V3 正式版并跳过预发布版', () => {
    const tag = pickLatestReleaseTag([
      { tag_name: 'v3.2.0-beta.1', prerelease: true },
      { tag_name: 'v3.1.0', prerelease: false },
      { tag_name: 'v2.9.5', prerelease: false },
    ])
    expect(tag).toBe('v3.1.0')
    expect(formatVersionWithLatest('v3.1.0', 'v2.9.5').outdated).toBe(false)
    expect(formatVersionWithLatest('v3.0.0', 'v3.1.0').outdated).toBe(true)
  })

  it('管理员更新资料保留完整权限字段，普通用户更新邮箱走 /user/current', async () => {
    apiPut.mockResolvedValueOnce({ ok: true, status: 200, data: { success: true, message: '', data: null } })
    const adminRes = await updateCurrentUserProfile(
      { name: 'admin2', email: 'a@test.com' },
      { id: 1, name: 'admin', is_superuser: true, is_otp: true, permissions: { manage: true } },
    )
    expect(adminRes.ok).toBe(true)
    expect(apiPut).toHaveBeenCalledWith(
      '/api/v1/user/',
      expect.objectContaining({
        id: 1,
        name: 'admin2',
        email: 'a@test.com',
        is_superuser: true,
        is_otp: true,
        permissions: { manage: true },
      }),
    )

    apiPut.mockReset()
    apiPut.mockResolvedValueOnce({ ok: true, status: 200, data: { success: true, message: '', data: { id: 2 } } })
    const memberRes = await updateCurrentUserProfile(
      { name: 'alice', email: 'alice@test.com' },
      { id: 2, name: 'alice', is_superuser: false },
    )
    expect(memberRes.ok).toBe(true)
    expect(apiPut).toHaveBeenCalledWith('/api/v1/user/current', { email: 'alice@test.com' })
  })
})
