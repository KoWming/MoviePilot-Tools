// Fetch 薄封装：统一注入 Bearer、默认超时中断、401 单飞静默续期重试、统一错误结构
import { clearActiveSession, getActiveBaseUrl, getActiveToken } from './auth-session'

export interface ApiResult<T = unknown> {
  ok: boolean
  status: number
  data: T
  error?: string
}

export interface RequestOpts extends Omit<RequestInit, 'body'> {
  baseUrl?: string
  query?: Record<string, string | number | boolean | undefined>
  body?: unknown
  /** 请求超时毫秒数，默认 20000ms；传 0 表示不额外限制 */
  timeoutMs?: number
  /** 内部：已做过静默刷新重试，防止死循环 */
  __mpRetried?: boolean
}

export const DEFAULT_HTTP_TIMEOUT_MS = 20_000

let tokenRefreshHandler: (() => Promise<string | null>) | null = null
let inflightTokenRecovery: Promise<string | null> | null = null

export function registerTokenRefreshHandler(
  handler: (() => Promise<string | null>) | null,
): void {
  tokenRefreshHandler = handler
  inflightTokenRecovery = null
}

function extractApiErrorMessage(data: unknown): string {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const obj = data as {
      message_i18n?: unknown
      message?: unknown
      detail?: unknown
      data?: unknown
    }
    if (Array.isArray(obj.data) && obj.data.length > 0) {
      const firstIssue = obj.data[0] as { message?: unknown } | null
      if (firstIssue && typeof firstIssue.message === 'string' && firstIssue.message.trim()) {
        const prefix = typeof obj.message === 'string' && obj.message.trim() ? `${obj.message.trim()}：` : ''
        return `${prefix}${firstIssue.message.trim()}`
      }
    }
    for (const candidate of [obj.message_i18n, obj.message, obj.detail]) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
    }
  }
  if (typeof data === 'string') {
    const trimmed = data.trim()
    if (trimmed && !trimmed.startsWith('<')) return trimmed.slice(0, 200)
  }
  return ''
}

/**
 * 识别认证令牌失效响应：
 * HTTP 401 固定视为认证失效；HTTP 403 仅在响应明确提示令牌过期或未登录时触发续期，
 * 普通授权拒绝（如非管理员访问受限接口返回 Forbidden / 用户权限不足）保留当前会话。
 */
function isTokenLikeUnauthorized(status: number, data: unknown): boolean {
  if (status === 401) return true
  if (status !== 403) return false
  const detail = extractApiErrorMessage(data)
  return /token|expired|not authenticated|invalid.*credential|过期|失效|未登录/i.test(detail)
}

function createCombinedTimeoutSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal | null,
): { signal?: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  if (timeoutMs <= 0 && !externalSignal) {
    return { signal: undefined, cleanup: () => undefined, didTimeout: () => false }
  }
  if (timeoutMs <= 0) {
    return { signal: externalSignal ?? undefined, cleanup: () => undefined, didTimeout: () => false }
  }

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new DOMException('Request timeout', 'TimeoutError'))
  }, timeoutMs)

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason)
  }
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer)
      controller.abort(externalSignal.reason)
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }

  const cleanup = () => {
    clearTimeout(timer)
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort)
    }
  }

  return {
    signal: controller.signal,
    cleanup,
    didTimeout: () => timedOut,
  }
}

async function recoverUnauthorizedSingleFlight(): Promise<string | null> {
  if (inflightTokenRecovery) return inflightTokenRecovery

  const task = (async () => {
    try {
      const refreshed = await tokenRefreshHandler?.()
      if (refreshed) return refreshed
    } catch {
      /* Token 刷新失败后继续清理当前会话并通知 UI。 */
    }
    try {
      await clearActiveSession()
    } catch {
      /* 会话清理失败时仍通知 UI，由用户重新登录 */
    }
    sendUnauthorized()
    return null
  })().finally(() => {
    inflightTokenRecovery = null
  })

  inflightTokenRecovery = task
  return task
}

export async function request<T = unknown>(
  path: string,
  options: RequestOpts = {},
): Promise<ApiResult<T>> {
  const {
    baseUrl,
    query,
    body,
    headers,
    timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
    signal: externalSignal,
    __mpRetried,
    ...rest
  } = options
  const base = baseUrl ?? (await getActiveBaseUrl()) ?? ''
  if (!base) return { ok: false, status: 0, data: null as T, error: '未配置服务器地址' }

  let url: URL
  try {
    url = new URL(path, base)
  } catch {
    return { ok: false, status: 0, data: null as T, error: 'URL 无效' }
  }
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) url.searchParams.set(k, String(v))
    }
  }

  const h = new Headers(headers)
  if (body !== undefined && !(body instanceof FormData) && !h.has('Content-Type')) {
    h.set('Content-Type', 'application/json')
  }
  const token = await getActiveToken()
  if (token) h.set('Authorization', `Bearer ${token}`)

  const timeoutGuard = createCombinedTimeoutSignal(timeoutMs, externalSignal)
  try {
    const res = await fetch(url.toString(), {
      ...rest,
      headers: h,
      ...(timeoutGuard.signal ? { signal: timeoutGuard.signal } : {}),
      body:
        body === undefined
          ? undefined
          : body instanceof FormData || typeof body === 'string'
            ? body
            : JSON.stringify(body),
    })

    let data: unknown = null
    const text = await res.text()
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = text
      }
    }

    if (isTokenLikeUnauthorized(res.status, data) && !__mpRetried) {
      const newToken = await recoverUnauthorizedSingleFlight()
      if (newToken) {
        return request<T>(path, { ...options, __mpRetried: true })
      }
    } else if (res.status === 401 && __mpRetried) {
      sendUnauthorized()
    }

    return {
      ok: res.ok,
      status: res.status,
      data: data as T,
      ...(!res.ok ? { error: extractApiErrorMessage(data) || `HTTP ${res.status}` } : {}),
    }
  } catch (e) {
    if (timeoutGuard.didTimeout()) {
      return {
        ok: false,
        status: 0,
        data: null as T,
        error: '请求超时，请检查网络连接或服务器响应状态',
      }
    }
    return { ok: false, status: 0, data: null as T, error: String(e) }
  } finally {
    timeoutGuard.cleanup()
  }
}

export const api = {
  get: <T>(path: string, query?: RequestOpts['query'], opts?: Omit<RequestOpts, 'method' | 'query'>) =>
    request<T>(path, { ...opts, method: 'GET', query }),
  post: <T>(
    path: string,
    body?: unknown,
    query?: RequestOpts['query'],
    opts?: Omit<RequestOpts, 'method' | 'body' | 'query'>,
  ) => request<T>(path, { ...opts, method: 'POST', body, query }),
  put: <T>(path: string, body?: unknown, opts?: Omit<RequestOpts, 'method' | 'body'>) =>
    request<T>(path, { ...opts, method: 'PUT', body }),
  del: <T>(path: string, opts?: Omit<RequestOpts, 'method'>) =>
    request<T>(path, { ...opts, method: 'DELETE' }),
}

let unauthorizedHandler: (() => void) | null = null
export function onUnauthorized(handler: (() => void) | null): void {
  unauthorizedHandler = handler
}
function sendUnauthorized(): void {
  try {
    unauthorizedHandler?.()
  } catch {
    /* UI 未授权处理器失败不改变原请求结果。 */
  }
}
