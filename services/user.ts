// 用户信息服务
import { api, request } from '../core/http'
import type { UserInfo } from '../core/types'
import { appState } from '../core/state'
import { storageGet, storageSet, STORAGE_KEYS } from '../core/storage'

export async function fetchCurrentUser(): Promise<UserInfo | null> {
  const res = await api.get<unknown>('/api/v1/user/current')
  if (!res.ok || !res.data) return null
  if (typeof res.data === 'object' && res.data !== null) {
    const obj = res.data as Record<string, unknown>
    if (obj.success === false) return null
    if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
      return obj.data as UserInfo
    }
    return res.data as UserInfo
  }
  return null
}

function readUserMutationError(data: unknown, fallback?: string): string {
  if (data && typeof data === 'object') {
    const obj = data as { message?: unknown; detail?: unknown }
    if (typeof obj.message === 'string' && obj.message.trim()) return obj.message.trim()
    if (typeof obj.detail === 'string' && obj.detail.trim()) return obj.detail.trim()
  }
  return fallback || '保存失败'
}

function isEnvelopeFailure(data: unknown): boolean {
  return !!(data && typeof data === 'object' && (data as { success?: unknown }).success === false)
}

/**
 * 更新当前登录用户资料：
 * - 管理员合并当前用户完整字段后调用 `PUT /api/v1/user/`，防止未传字段被服务端默认值覆盖；
 * - 普通用户未改名时优先调用 MoviePilot V3 自助接口 `PUT /api/v1/user/current`（仅提交允许的 `email`），
 *   若服务端为 MoviePilot V2（返回 404/405）再回退 `PUT /api/v1/user/`。
 */
export async function updateCurrentUserProfile(
  payload: Partial<UserInfo>,
  currentUser?: UserInfo | null,
): Promise<{ ok: boolean; message?: string }> {
  const base = currentUser ?? appState.user ?? (await fetchCurrentUser())
  const nextName = (payload.name ?? base?.name ?? '').trim()
  const nextEmail = payload.email !== undefined ? payload.email : base?.email
  const nameChanged = !!(base?.name && nextName && nextName !== base.name)

  if (base && !base.is_superuser && !nameChanged) {
    const selfRes = await api.put<unknown>('/api/v1/user/current', {
      email: nextEmail || null,
    })
    if (selfRes.ok && !isEnvelopeFailure(selfRes.data)) {
      return { ok: true }
    }
    if (selfRes.status !== 404 && selfRes.status !== 405) {
      return { ok: false, message: readUserMutationError(selfRes.data, selfRes.error) }
    }
  }

  const fullPayload: Record<string, unknown> = {
    ...(base
      ? {
          id: base.id,
          name: base.name,
          email: base.email ?? null,
          is_active: base.is_active ?? true,
          is_superuser: !!base.is_superuser,
          avatar: base.avatar ?? null,
          is_otp: !!base.is_otp,
          permissions: base.permissions ?? {},
          settings: base.settings ?? {},
        }
      : {}),
    ...payload,
    ...(nextName ? { name: nextName } : {}),
  }

  const res = await api.put<unknown>('/api/v1/user/', fullPayload)
  if (!res.ok || isEnvelopeFailure(res.data)) {
    const fallbackMsg =
      res.status === 403 && base && !base.is_superuser && nameChanged
        ? '普通用户无权修改用户名，仅可更新邮箱'
        : res.error
    return { ok: false, message: readUserMutationError(res.data, fallbackMsg) }
  }
  return { ok: true }
}

/** MoviePilot 用户接口支持更新用户名和邮箱。 */
export async function updateUserInfo(payload: Partial<UserInfo>): Promise<boolean> {
  return (await updateCurrentUserProfile(payload)).ok
}

export async function fetchSystemEnv(): Promise<Record<string, unknown> | null> {
  const res = await api.get<Record<string, unknown>>('/api/v1/system/env')
  return res.ok ? res.data : null
}

/** 查询非敏感全局设置（普通登录用户可读取当前后端与前端版本号）。 */
export async function fetchPublicSystemGlobal(): Promise<Record<string, unknown> | null> {
  const res = await api.get<Record<string, unknown>>('/api/v1/system/global', {
    token: 'moviepilot',
  })
  if (!res.ok || !res.data) return null
  return unwrapSystemEnv(res.data)
}

/** 解析 `/system/env` 响应体；存在 `data` 包裹时读取其内部值。 */
export function unwrapSystemEnv(
  env: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!env) return null
  if (env.data && typeof env.data === 'object') return env.data as Record<string, unknown>
  return env
}

/**
 * 从 MP 系统配置取出 GITHUB_TOKEN（仅内存使用，不落盘）。
 * 仅超级管理员可访问 /system/env；未配置或非超管则为空。
 */
export function extractGithubToken(env: Record<string, unknown> | null): string {
  const data = unwrapSystemEnv(env)
  if (!data) return ''
  const raw = data.GITHUB_TOKEN
  if (typeof raw !== 'string') return ''
  return raw.trim().replace(/^Bearer\s+/i, '')
}

/** 比较两个版本标签的数值部分（如 `v3.1.0` > `v2.9.9`）。 */
export function compareVersionTags(a: string, b: string): number {
  const pa = a.match(/\d+/g)?.map(Number) ?? []
  const pb = b.match(/\d+/g)?.map(Number) ?? []
  const n = Math.max(pa.length, pb.length)
  for (let i = 0; i < n; i++) {
    const da = pa[i] ?? 0
    const db = pb[i] ?? 0
    if (da !== db) return da - db
  }
  return 0
}

function isPreReleaseTag(tag: string, prereleaseFlag?: unknown): boolean {
  if (prereleaseFlag === true) return true
  return /-(?:alpha|beta|rc|dev)\b/i.test(tag)
}

/** 从 GitHub Releases 中过滤草稿与预发布标签，按数值版本返回最高正式版标签。 */
export function pickLatestReleaseTag(list: unknown): string | null {
  if (!Array.isArray(list) || list.length === 0) return null
  const entries = list
    .map((it) => {
      if (!it || typeof it !== 'object') return null
      const record = it as { tag_name?: unknown; draft?: unknown; prerelease?: unknown }
      if (record.draft === true) return null
      const tag = typeof record.tag_name === 'string' ? record.tag_name.trim() : ''
      if (!tag || !/\d/.test(tag)) return null
      return { tag, prerelease: isPreReleaseTag(tag, record.prerelease) }
    })
    .filter((item): item is { tag: string; prerelease: boolean } => !!item)
  if (!entries.length) return null

  const stable = entries.filter((item) => !item.prerelease).map((item) => item.tag)
  const pool = stable.length ? stable : entries.map((item) => item.tag)
  try {
    return [...pool].sort(compareVersionTags)[pool.length - 1] ?? null
  } catch {
    return pool[0] || null
  }
}

/** 版本检查：缓存 6h + 请求超时，避免 GitHub/代理拖慢整页 */
const VERSION_LATEST_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const VERSION_FETCH_TIMEOUT_MS = 8000

type VersionLatestCache = { version: string; fetchedAt: number }

function createTimeoutSignal(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  }
}

async function readVersionCache(
  key: typeof STORAGE_KEYS.SOFTWARE_LATEST_CACHE | typeof STORAGE_KEYS.FRONTEND_LATEST_CACHE,
  currentVersion?: string | null,
): Promise<string | null> {
  try {
    const cached = await storageGet<VersionLatestCache>(key)
    if (
      cached?.version &&
      typeof cached.fetchedAt === 'number' &&
      Date.now() - cached.fetchedAt < VERSION_LATEST_CACHE_TTL_MS
    ) {
      const cur = String(currentVersion || '').trim()
      if (cur && /\d/.test(cur) && compareVersionTags(cached.version, cur) < 0) {
        return null
      }
      return cached.version
    }
  } catch {
    /* 缓存读取失败时继续请求版本接口。 */
  }
  return null
}

async function writeVersionCache(
  key: typeof STORAGE_KEYS.SOFTWARE_LATEST_CACHE | typeof STORAGE_KEYS.FRONTEND_LATEST_CACHE,
  version: string,
): Promise<void> {
  try {
    await storageSet<VersionLatestCache>(key, { version, fetchedAt: Date.now() })
  } catch {
    /* 缓存写入失败时仍返回已获取的版本结果。 */
  }
}

/**
 * 查询 MoviePilot 软件最新版本。
 * GET /api/v1/system/versions → 后端带 GITHUB_TOKEN 代理 GitHub MoviePilot releases
 * 失败/超时返回 null；结果缓存 6h
 */
export async function fetchLatestSoftwareVersion(
  currentVersion?: string | null,
): Promise<string | null> {
  const hit = await readVersionCache(STORAGE_KEYS.SOFTWARE_LATEST_CACHE, currentVersion)
  if (hit) return hit

  const { signal, clear } = createTimeoutSignal(VERSION_FETCH_TIMEOUT_MS)
  try {
    const res = await request<unknown>('/api/v1/system/versions', {
      method: 'GET',
      signal,
    })
    if (!res.ok || res.data == null) return null

    // 兼容 { success, data: Release[] } 或直接数组
    const payload = res.data as { success?: boolean; data?: unknown }
    const list: unknown =
      Array.isArray(res.data)
        ? res.data
        : Array.isArray(payload?.data)
          ? payload.data
          : null
    const tag = pickLatestReleaseTag(list)
    if (tag) await writeVersionCache(STORAGE_KEYS.SOFTWARE_LATEST_CACHE, tag)
    return tag
  } catch {
    return null
  } finally {
    clear()
  }
}

/**
 * 前端最新版本：
 * MP Web 无专用 latest API；后端 SystemChain 用 GITHUB_HEADERS 查
 * MoviePilot-Frontend/releases。扩展侧同样直连 GitHub，并尽量带上
 * MP 配置的 GITHUB_TOKEN（来自 /system/env，仅内存使用）。
 * 结果缓存 6 小时，减少 403 rate limit；8s 超时避免整页等待。
 */
export async function fetchLatestFrontendVersion(
  githubToken?: string | null,
  currentVersion?: string | null,
): Promise<string | null> {
  const hit = await readVersionCache(STORAGE_KEYS.FRONTEND_LATEST_CACHE, currentVersion)
  if (hit) return hit

  const { signal, clear } = createTimeoutSignal(VERSION_FETCH_TIMEOUT_MS)
  try {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    }
    const token = String(githubToken || '').trim().replace(/^Bearer\s+/i, '')
    if (token) {
      // GitHub Token 使用 Bearer 认证，支持 `ghp_` 和 `github_pat_` 前缀。
      headers.Authorization = `Bearer ${token}`
    }

    const res = await fetch(
      'https://api.github.com/repos/jxxghp/MoviePilot-Frontend/releases?per_page=30',
      { method: 'GET', headers, signal },
    )
    if (!res.ok) return null
    const list: unknown = await res.json()
    const tag = pickLatestReleaseTag(list)
    if (tag) await writeVersionCache(STORAGE_KEYS.FRONTEND_LATEST_CACHE, tag)
    return tag
  } catch {
    return null
  } finally {
    clear()
  }
}

/** 规范化版本字符串便于比较（去空白，保留 v 前缀语义用全等） */
export function normalizeVersionTag(v: string | null | undefined): string {
  return String(v || '').trim()
}

/**
 * 展示用：当前与最新相同则只显示当前；
 * 不同则拆成 current / latest，由 UI 用箭头连接（缺省任一侧时回退已有值）
 */
export function formatVersionWithLatest(
  current: string | null | undefined,
  latest: string | null | undefined,
): { text: string; current: string; latest: string; outdated: boolean } {
  const cur = normalizeVersionTag(current)
  const lat = normalizeVersionTag(latest)
  if (!cur && !lat) return { text: '-', current: '', latest: '', outdated: false }
  if (!lat) return { text: cur || '-', current: cur, latest: '', outdated: false }
  if (!cur) return { text: lat, current: '', latest: lat, outdated: false }
  if (cur === lat) return { text: cur, current: cur, latest: lat, outdated: false }
  if (/\d/.test(cur) && /\d/.test(lat) && compareVersionTags(lat, cur) <= 0) {
    return { text: cur, current: cur, latest: lat, outdated: false }
  }
  return {
    text: `${cur} → ${lat}`,
    current: cur,
    latest: lat,
    outdated: true,
  }
}

export async function loadUser(): Promise<void> {
  appState.user = await fetchCurrentUser()
}
