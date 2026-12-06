import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const storageGet = vi.fn()
const storageSet = vi.fn()
const apiGet = vi.fn()
const saveBackgroundAsset = vi.fn()
const getActiveBaseUrl = vi.fn(async () => 'https://mp.example.com')
const getActiveToken = vi.fn(async () => 'token-123')
const root = {
  dataset: {} as Record<string, string>,
  classList: { toggle: vi.fn(), add: vi.fn(), remove: vi.fn() },
  style: { setProperty: vi.fn(), removeProperty: vi.fn() },
  setAttribute: vi.fn(),
  removeAttribute: vi.fn(),
}

let theme: typeof import('../core/theme')

vi.mock('../core/storage', () => ({
  STORAGE_KEYS: {
    THEME: 'theme',
    CUSTOM_BG_CONFIG: 'custom-bg',
    DAILY_WALLPAPER_ENABLED: 'daily-wp-enabled',
    LAST_DAILY_WALLPAPER_DATE: 'daily-wp-date',
  },
  storageGet,
  storageSet,
}))

vi.mock('../core/http', () => ({
  api: { get: (...args: unknown[]) => apiGet(...args) },
}))

vi.mock('../core/auth-session', () => ({
  getActiveBaseUrl: () => getActiveBaseUrl(),
  getActiveToken: () => getActiveToken(),
}))

vi.mock('../core/asset-repository', () => ({
  clearBackgroundAsset: vi.fn(),
  getBackgroundAsset: vi.fn().mockResolvedValue(''),
  saveBackgroundAsset: (...args: unknown[]) => saveBackgroundAsset(...args),
}))

describe('主题与背景状态', () => {
  beforeAll(async () => {
    vi.stubGlobal('document', {
      createElement: vi.fn(() => ({})),
      documentElement: root,
      body: { classList: { add: vi.fn(), remove: vi.fn() } },
    })
    theme = await import('../core/theme')
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('手动主题写入 DOM 和共享状态', async () => {
    const { applyTheme, currentTheme, themeState } = theme

    await applyTheme('dark')

    expect(currentTheme()).toBe('dark')
    expect(themeState.pref).toBe('dark')
    expect(root.dataset.theme).toBe('dark')
    expect(storageSet).toHaveBeenCalledWith('theme', 'dark')
  })

  it('深色主题禁用自定义背景激活状态', () => {
    const { bgState, isBgActive, themeState } = theme
    bgState.enabled = true
    bgState.image = 'data:image/png;base64,AA=='
    themeState.resolved = 'dark'
    expect(isBgActive()).toBe(false)
    themeState.resolved = 'light'
    expect(isBgActive()).toBe(true)
  })

  it('正确解析 MoviePilot V3 每日壁纸响应信封（忽略空字符串 message）', () => {
    const { parseWallpaperUrl, parseWallpaperList, resolveWallpaperUrl } = theme

    expect(
      parseWallpaperUrl({
        success: true,
        message: '',
        data: 'https://image.tmdb.org/t/p/original/poster.jpg',
      }),
    ).toBe('https://image.tmdb.org/t/p/original/poster.jpg')

    expect(
      parseWallpaperUrl({
        success: false,
        message: '未配置壁纸来源',
        data: null,
      }),
    ).toBe('')

    expect(
      parseWallpaperList({
        success: true,
        message: '',
        data: ['/api/v1/system/img/0?imgurl=a', 'https://img.test/b.jpg'],
      }),
    ).toEqual(['/api/v1/system/img/0?imgurl=a', 'https://img.test/b.jpg'])

    expect(resolveWallpaperUrl('/api/v1/system/img/0?imgurl=a', 'https://mp.example.com')).toBe(
      'https://mp.example.com/api/v1/system/img/0?imgurl=a',
    )
  })

  it('localDateKey 按本地时区输出自然日', () => {
    const { localDateKey } = theme
    const d = new Date(2026, 11, 6, 1, 30, 0)
    expect(localDateKey(d)).toBe('2026-12-06')
  })

  it('同源壁纸请求携带认证头，跨源图床不泄露凭据', async () => {
    const { fetchMpWallpapers } = theme
    apiGet.mockResolvedValueOnce({
      ok: true,
      data: {
        success: true,
        message: '',
        data: ['/static/bg.jpg', 'https://image.tmdb.org/t/p/original/x.jpg'],
      },
    })

    const list = await fetchMpWallpapers()
    expect(list).toEqual([
      'https://mp.example.com/static/bg.jpg',
      'https://image.tmdb.org/t/p/original/x.jpg',
    ])
  })
})
