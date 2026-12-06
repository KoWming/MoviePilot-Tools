import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiDel: vi.fn(),
  getActiveBaseUrl: vi.fn(async () => 'https://mp.example.com'),
}))

vi.mock('../core/http', () => ({
  api: {
    get: (...args: unknown[]) => mocks.apiGet(...args),
    post: (...args: unknown[]) => mocks.apiPost(...args),
    del: (...args: unknown[]) => mocks.apiDel(...args),
    put: vi.fn(),
  },
  registerTokenRefreshHandler: vi.fn(),
}))

vi.mock('../core/auth-session', () => ({
  clearActiveSession: vi.fn(),
  getActiveBaseUrl: () => mocks.getActiveBaseUrl(),
  getActiveLoginUsername: vi.fn(async () => 'admin'),
  getActiveToken: vi.fn(async () => 'jwt-token'),
  getActiveUserInfo: vi.fn(async () => null),
}))

vi.mock('../core/private-vault', () => ({
  getPrivateStore: vi.fn(async () => ({})),
  updatePrivateStore: vi.fn(),
}))

import { addDownload, recognizeMedia } from '../services/download'
import { deleteAgentSession, resolveAgentMediaUrl, streamAgentChat, type AgentStreamEvent } from '../services/agent'
import { login, ping } from '../services/auth'
import { fetchConnectionStats } from '../services/site-stat'

describe('MoviePilot V3 接口响应与路径适配', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    mocks.apiGet.mockReset()
    mocks.apiPost.mockReset()
    mocks.apiDel.mockReset()
    mocks.getActiveBaseUrl.mockResolvedValue('https://mp.example.com')
  })

  it('recognizeMedia 解包 V3 Response 信封中的 media_info', async () => {
    mocks.apiGet.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        success: true,
        message: '',
        data: {
          media_info: { title: '盗梦空间', year: '2010' },
        },
      },
    })

    const res = await recognizeMedia('Inception.2010.1080p')
    expect(res.media_info).toEqual({ title: '盗梦空间', year: '2010' })
  })

  it('resolveAgentMediaUrl 为 V3 相对附件路径自动补齐 /api/v1/ 前缀', async () => {
    expect(await resolveAgentMediaUrl('message/agent/file/abc123')).toBe(
      'https://mp.example.com/api/v1/message/agent/file/abc123',
    )
    expect(await resolveAgentMediaUrl('/api/v1/message/agent/file/abc123')).toBe(
      'https://mp.example.com/api/v1/message/agent/file/abc123',
    )
  })

  it('deleteAgentSession 识别 V3 业务失败信封', async () => {
    mocks.apiDel.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { success: false, message: '会话不存在或无权访问', data: null },
    })
    await expect(deleteAgentSession('s1')).rejects.toThrow('会话不存在或无权访问')
  })

  it('login 解析 V3 登录错误 message，ping 使用所有登录用户可用的 /api/v1/user/current', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: false,
          message: '需要二次验证',
          data: { mfa_methods: ['totp'] },
        }),
        { status: 401, headers: { 'Content-Type': 'application/json', 'X-MFA-Required': 'true' } },
      ),
    )

    const loginRes = await login('https://mp.example.com', 'alice', 'secret')
    expect(loginRes).toEqual({ success: false, message: '需要二次验证' })

    mocks.apiGet.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { success: true, message: '', data: { id: 2, name: 'alice' } },
    })
    expect(await ping()).toBe(true)
    expect(mocks.apiGet).toHaveBeenCalledWith('/api/v1/user/current')
  })

  it('fetchConnectionStats 在 V3 返回 success/fail 计数时自动换算 succ_rate', async () => {
    mocks.apiGet.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        success: true,
        message: '',
        data: [
          { domain: 'pt.example.org', success: 18, fail: 2, seconds: 1 },
          { domain: 'zero.example.org', success: 0, fail: 0 },
        ],
      },
    })

    const stats = await fetchConnectionStats()
    expect(stats).toHaveLength(2)
    expect(stats[0]?.succ_rate).toBeCloseTo(0.9)
    expect(stats[1]?.succ_rate).toBeUndefined()
  })

  it('addDownload 支持透传 allow_unrecognized 并识别 V3 响应信封', async () => {
    mocks.apiPost.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { success: true, message: '添加下载成功', data: { hash: 'abc' } },
    })

    const res = await addDownload({
      torrent_in: { enclosure: 'magnet:?xt=urn:btih:123', title: 'Unknown.Video.mkv' },
      downloader: 'qb',
      allow_unrecognized: true,
    })
    expect(res.ok).toBe(true)
    expect(mocks.apiPost).toHaveBeenCalledWith(
      '/api/v1/download/add',
      expect.objectContaining({ allow_unrecognized: true }),
    )
  })

  it('streamAgentChat 携带交互保护头并解析 CRLF 与 interaction-protected 事件', async () => {
    const sseChunks = [
      'data: {"type":"start","session_id":"s-1","assistant_message_id":"msg-9"}\r\n\r\n',
      'data: {"type":"tool","id":"call-1","tool_name":"search_media","message":"检索媒体","status":"running"}\r\n\r\n',
      'data: {"type":"tool","id":"call-1","tool_name":"search_media","message":"检索完成","status":"done"}\r\n\r\n',
      'event: interaction-protected\r\ndata: {"content":"找到如下受保护结果"}\r\n\r\n',
      'data: {"type":"done","session_id":"s-1"}\r\n\r\n',
    ].join('')

    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sseChunks))
        controller.close()
      },
    })

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
      )

    const events: AgentStreamEvent[] = []
    await streamAgentChat(
      { text: '帮我查一下盗梦空间', session_id: 's-1' },
      { onEvent: (ev) => events.push(ev) },
    )

    const [, init] = fetchSpy.mock.calls[0]!
    const headers = init?.headers as Record<string, string>
    expect(headers['X-MoviePilot-Agent-Interaction']).toBe('1')
    expect(events).toEqual([
      { type: 'start', session_id: 's-1', assistant_message_id: 'msg-9' },
      { type: 'tool', id: 'call-1', tool_name: 'search_media', message: '检索媒体', status: 'running' },
      { type: 'tool', id: 'call-1', tool_name: 'search_media', message: '检索完成', status: 'done' },
      { type: 'delta', content: '找到如下受保护结果' },
      { type: 'done', session_id: 's-1' },
    ])
  })
})
