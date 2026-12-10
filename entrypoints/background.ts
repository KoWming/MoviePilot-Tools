import { defineBackground } from 'wxt/sandbox'
import { handleRuntimeMessages, onMessage, forwardToOffscreen, MSG } from '../core/bus'
import { ensureOffscreenDocument } from '../core/offscreen'
import { ALARM, initAlarms, registerAlarmHandler } from '../core/alarms'
import { STORAGE_KEYS, storageSet } from '../core/storage'
import type { FloatPosition } from '../core/storage-contracts'
import {
  acknowledgeBackupJob,
  getBackupJobState,
  markInterruptedBackupJob,
  runBackupJob,
  startBackupJob,
} from '../services/backup-job'
import { runDailyCookieUaIfNeeded, syncCookieUa, type CookieUaSyncResult } from '../services/cookie-sync'
import {
  closeAutoOpenedTabs,
  openAllSites,
  runMonthlySiteAutoOpenIfNeeded,
} from '../services/site-auto-open'
import {
  addOrUpdateCredentialFromLogin,
  getCredentialByHost,
  upsertBlacklistRule,
} from '../services/credential'
import {
  recognizeCaptchaInBackground,
  recognizeOfflineInBackground,
  upsertCorrection,
} from '../services/captcha'
import {
  buildContentBootstrapSnapshot,
  checkPendingCredForSender,
  clearPendingCredForSender,
  confirmPendingCredForSender,
  generateTotpForSender,
  resolveTrustedSender,
  saveFloatPositionForSender,
  stagePendingCredForSender,
} from '../services/content-gateway'
import { savePickedPageFiles, type PickedPageFile } from '../core/page-file-picker'
import { decodePageFileChunks } from '../core/page-file-chunks'
import { fetchSupportingDomains } from '../services/site-domain-alias'
import { checkOriginInConfiguredScope } from '../services/site-scope'
import {
  PAGE_FILE_PICK_REQUEST,
  PAGE_FILE_PICKER_CANCEL,
  PAGE_FILE_PICKER_OPEN,
  PAGE_FILE_PICK_PORT_PREFIX,
  type PageFilePickerOptions,
  type PageFilePickerPortMessage,
} from '../core/page-file-picker-contracts'
import { resetLegacyNamespace } from '../core/store-repository'
import { getOrCreateDeviceStore } from '../core/device-root'
import { maybeFetchDailyWallpaper, syncDailyWallpaperAlarm } from '../core/theme'
import '../services/auth'

const MAX_PICKER_TOTAL_BYTES = 150 * 1024 * 1024
const PICKER_TASK_TIMEOUT_MS = 5 * 60 * 1000

function restrictExtensionStorageAccess(): void {
  try {
    void chrome.storage?.local
      ?.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })
      ?.catch(() => undefined)
    void chrome.storage?.session
      ?.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })
      ?.catch(() => undefined)
  } catch {
    /* 当前浏览器内核不支持 setAccessLevel 时保持默认权限行为 */
  }
}

/** 把同步结果写进控制台，便于排查“显示成功但没更新” */
function logCookieUaResult(reason: string, result: CookieUaSyncResult): void {
  const d = result.skippedDetail
  const summary =
    `[Cookie/UA] ${reason}: 更新 ${result.updated}，跳过 ${result.skipped}` +
    `（禁用 ${d.disabled}、不自动更新 ${d.updateDisabled}、接口站 ${d.api}、` +
    `无登录态 ${d.noCookie}、无差异 ${d.noDiff}），失败 ${result.failed.length}`
  if (result.failed.length) {
    console.warn(summary, result.failed.slice(0, 5))
  } else {
    console.info(summary)
  }
}

// Service Worker 入口：消息路由 + 定时任务
export default defineBackground(() => {
  restrictExtensionStorageAccess()
  void getOrCreateDeviceStore().then(() => resetLegacyNamespace())
  void markInterruptedBackupJob()

  initPageFilePickerBridge()

  // 仅离线 OCR：background 读导入模型 → offscreen 推理
  onMessage(MSG.OCR_RECOGNIZE, async (payload) => {
    const image = String((payload as { image?: string } | null)?.image || '')
    if (!image) throw new Error('缺少图片数据')
    return recognizeOfflineInBackground(image)
  })
  // 完整验证码识别（离线/服务端/AI）必须在 background，避免页面 Mixed Content
  onMessage(MSG.CAPTCHA_RECOGNIZE, async (payload) => {
    const data = payload as { image?: string; expectedLength?: number } | null
    const image = String(data?.image || '')
    if (!image) throw new Error('缺少验证码图片数据')
    return recognizeCaptchaInBackground(image, { expectedLength: data?.expectedLength })
  })
  onMessage(MSG.CAPTCHA_UPSERT_CORRECTION, async (payload) => {
    const data = (payload || {}) as { wrong?: string; right?: string }
    const status = await upsertCorrection(String(data.wrong || ''), String(data.right || ''))
    return { status }
  })
  // 站点适配数据由后台读取，避免 HTTPS PT 页面直连 HTTP MoviePilot 触发混合内容。
  onMessage(MSG.SITE_SUPPORTING_GET, () => fetchSupportingDomains())
  // 判定当前页面是否命中用户已配置的关联站点范围。
  onMessage(MSG.SITE_SCOPE_CHECK, async (payload, sender) => {
    const fallbackUrl = String((payload as { url?: string } | null)?.url || '')
    const trusted = resolveTrustedSender(sender, fallbackUrl)
    const allowed = trusted ? await checkOriginInConfiguredScope(trusted.url) : false
    return { allowed }
  })
  onMessage(MSG.CONTENT_BOOTSTRAP, async (payload, sender) => {
    const fallbackUrl = String((payload as { url?: string } | null)?.url || '')
    return buildContentBootstrapSnapshot(sender, fallbackUrl)
  })
  onMessage(MSG.PT_FLOAT_SAVE_POS, async (payload, sender) => {
    const data = (payload || {}) as FloatPosition & { url?: string }
    await saveFloatPositionForSender(sender, data, data.url)
    return { ok: true }
  })
  onMessage(MSG.TOTP_GENERATE_FOR_TAB, async (payload, sender) => {
    const fallbackUrl = String((payload as { url?: string } | null)?.url || '')
    return generateTotpForSender(sender, fallbackUrl)
  })
  // 切换/删除模型后清空 offscreen 会话缓存
  onMessage(MSG.OCR_RESET_SESSION, async () => {
    try {
      await ensureOffscreenDocument()
      await forwardToOffscreen(MSG.OFFSCREEN_OCR_RESET_SESSION, null)
    } catch {
      /* Offscreen 尚未创建或上下文已失效时无需重置会话缓存。 */
    }
    return true
  })

  // content：按可信来源域名取凭据（强制绑定 sender.tab 来源，防止跨站伪造拉取）
  onMessage(MSG.PT_GET_CRED, async (payload, sender) => {
    const fallback = String((payload as { domain?: string })?.domain || '')
    const trusted = resolveTrustedSender(sender, fallback)
    if (!trusted) return { credential: null }
    const credential = await getCredentialByHost(trusted.origin)
    return { credential }
  })

  // content：在后台会话内存暂存待确认凭据，不在网页 sessionStorage 落盘明文
  onMessage(MSG.PT_STAGE_PENDING_CRED, async (payload, sender) => {
    const p = (payload || {}) as { username?: string; password?: string; url?: string }
    const ok = await stagePendingCredForSender(sender, p)
    return { ok }
  })
  onMessage(MSG.PT_CHECK_PENDING_CRED, async (payload, sender) => {
    const fallback = String((payload as { url?: string })?.url || '')
    return checkPendingCredForSender(sender, fallback)
  })
  onMessage(MSG.PT_CONFIRM_PENDING_CRED, async (payload, sender) => {
    const p = (payload || {}) as { name?: string; url?: string }
    const res = await confirmPendingCredForSender(sender, p.name, p.url)
    if (!res.ok) throw new Error(res.error || '保存失败')
    return { action: res.action }
  })
  onMessage(MSG.PT_CLEAR_PENDING_CRED, async (payload, sender) => {
    const fallback = String((payload as { url?: string })?.url || '')
    await clearPendingCredForSender(sender, fallback)
    return { ok: true }
  })

  // content / 特权端：登录后保存/更新凭据（来自网页时强制绑定可信来源 Origin）
  onMessage(MSG.PT_SAVE_CRED, async (payload, sender) => {
    const p = (payload || {}) as { domain?: string; username?: string; password?: string; name?: string }
    const trusted = resolveTrustedSender(sender, p.domain)
    if (!trusted) throw new Error('来源域名无效')
    const action = await addOrUpdateCredentialFromLogin({
      domain: trusted.origin,
      username: String(p.username || ''),
      password: String(p.password || ''),
      name: p.name,
    })
    return { action }
  })

  // content：整站加入黑名单（拦截登录填充 + 图片验证码 + 两步验证 + 保存提示）
  onMessage(MSG.PT_BLOCK_SITE, async (payload, sender) => {
    const p = (payload || {}) as { domain?: string; name?: string }
    const trusted = resolveTrustedSender(sender, p.domain)
    if (!trusted) throw new Error('来源域名无效')
    await clearPendingCredForSender(sender, p.domain)
    await upsertBlacklistRule(
      trusted.origin,
      {
        blockLoginFill: true,
        blockCaptchaFill: true,
        blockTotpFill: true,
        blockCredentialSavePrompt: true,
      },
      p.name,
    )
    return { ok: true }
  })

  // content：仅不再提示保存凭据（不影响已启用项的自动填充）
  onMessage(MSG.PT_BLOCK_SAVE_PROMPT, async (payload, sender) => {
    const p = (payload || {}) as { domain?: string; name?: string }
    const trusted = resolveTrustedSender(sender, p.domain)
    if (!trusted) throw new Error('来源域名无效')
    await clearPendingCredForSender(sender, p.domain)
    await upsertBlacklistRule(
      trusted.origin,
      {
        blockCredentialSavePrompt: true,
      },
      p.name,
    )
    return { ok: true }
  })

  // PT 悬浮按钮：记录待跳转路由（含详情页 URL/标题/已提取下载链接）并尝试打开 popup 下载面板
  onMessage(MSG.PT_OPEN_DOWNLOAD, async (payload, sender) => {
    const data = (payload || {}) as {
      url?: string
      title?: string
      enclosure?: string
      description?: string
    }
    const trusted = resolveTrustedSender(sender, data.url)
    const targetUrl = trusted?.url || data.url || ''
    const route = {
      path: 'downloads',
      query: {
        from: 'pt-float',
        url: targetUrl,
        title: data.title || '',
        ...(data.enclosure ? { enclosure: data.enclosure } : {}),
        ...(data.description ? { description: data.description } : {}),
      },
    }
    await storageSet(STORAGE_KEYS.PENDING_ROUTE, route)
    if (data.title) {
      await storageSet(STORAGE_KEYS.PT_DOWNLOAD_TITLE, data.title)
    }
    try {
      await chrome.action.openPopup()
    } catch {
      /* 当前环境禁止脚本打开 popup 时保留待处理路由，供用户手动打开后领取。 */
    }
    return { success: true }
  })

  onMessage(MSG.BACKUP_START, async (payload) => {
    const target = (payload as { target?: unknown } | null)?.target
    if (target !== 'mp' && target !== 'webdav') throw new Error('备份目标无效')
    return startBackupJob(target, 'manual')
  })
  onMessage(MSG.BACKUP_GET_STATE, () => getBackupJobState())
  onMessage(MSG.BACKUP_ACKNOWLEDGE, (payload) => {
    const id = String((payload as { id?: unknown } | null)?.id || '')
    return acknowledgeBackupJob(id)
  })

  // 定时任务处理器（配置由各 service 的 saveConfig 重建对应闹钟）
  registerAlarmHandler(ALARM.WEBDAV_BACKUP, async () => {
    await runBackupJob('webdav', 'scheduled')
  })
  registerAlarmHandler(ALARM.MP_BACKUP, async () => {
    await runBackupJob('mp', 'scheduled')
  })
  registerAlarmHandler(ALARM.COOKIE_UA_UPDATE, async () => {
    logCookieUaResult('定时', await syncCookieUa('interval'))
  })
  registerAlarmHandler(ALARM.SITE_AUTO_OPEN, async () => {
    await openAllSites('interval')
  })
  registerAlarmHandler(ALARM.SITE_AUTO_OPEN_CLOSE, async () => {
    await closeAutoOpenedTabs()
  })
  registerAlarmHandler(ALARM.DAILY_WALLPAPER, async () => {
    await maybeFetchDailyWallpaper(false)
  })

  handleRuntimeMessages()
  initAlarms()

  void syncDailyWallpaperAlarm()
    .then(() => maybeFetchDailyWallpaper(false))
    .catch((e) => console.error('[MoviePilot] daily wallpaper check failed:', e))

  // 扩展启动或 Service Worker 唤醒时执行到期的 Cookie/UA 更新和每月开站任务。
  void runDailyCookieUaIfNeeded()
    .then((result) => {
      if (result) logCookieUaResult('每日', result)
    })
    .catch((e) => console.error('[MoviePilot] daily cookie/ua update failed:', e))
  void runMonthlySiteAutoOpenIfNeeded().catch((e) =>
    console.error('[MoviePilot] monthly site auto-open failed:', e),
  )
})

interface PickerBridgeTask {
  action: string
  view: string
  expectedTabId?: number
  totalBytes: number
  timeoutId: ReturnType<typeof setTimeout>
  files: Map<number, { name: string; type: string; size: number; chunks: string[] }>
}

function initPageFilePickerBridge(): void {
  const tasks = new Map<string, PickerBridgeTask>()

  const cleanupTask = (requestId: string): void => {
    const existing = tasks.get(requestId)
    if (!existing) return
    clearTimeout(existing.timeoutId)
    tasks.delete(requestId)
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== PAGE_FILE_PICK_REQUEST) return false
    // 仅接受来自扩展自身特权页面的文件选择发起请求
    if (sender.tab) {
      sendResponse({ ok: false, message: '拒绝非特权上下文发起文件选择请求' })
      return false
    }
    const requestId = String(message.requestId || '')
    const options = message.options as Partial<PageFilePickerOptions> | undefined
    if (!requestId || !options?.action || !options.view) {
      sendResponse({ ok: false, message: '文件选择参数不完整' })
      return false
    }

    cleanupTask(requestId)
    const timeoutId = setTimeout(() => cleanupTask(requestId), PICKER_TASK_TIMEOUT_MS)
    const task: PickerBridgeTask = {
      action: options.action,
      view: options.view,
      totalBytes: 0,
      timeoutId,
      files: new Map(),
    }
    tasks.set(requestId, task)

    void openPageFilePicker(requestId, message.options)
      .then((tabId) => {
        const current = tasks.get(requestId)
        if (current) current.expectedTabId = tabId
        sendResponse({ ok: true })
      })
      .catch((error) => {
        cleanupTask(requestId)
        sendResponse({ ok: false, message: String(error) })
      })
    return true
  })

  chrome.runtime.onConnect.addListener((port) => {
    const match = new RegExp(`^${PAGE_FILE_PICK_PORT_PREFIX}(.+)$`).exec(port.name)
    if (!match) return
    const requestId = match[1]
    const task = tasks.get(requestId)
    // 仅允许已登记且与目标标签页匹配的连接传输文件分块
    if (
      !task ||
      (task.expectedTabId != null && port.sender?.tab?.id !== task.expectedTabId)
    ) {
      port.disconnect()
      return
    }
    port.onMessage.addListener((message) => {
      void handlePageFileMessage(requestId, message, tasks, cleanupTask, () => port.disconnect())
    })
    port.onDisconnect.addListener(() => {
      cleanupTask(requestId)
    })
  })

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (message?.type !== PAGE_FILE_PICKER_CANCEL || !message.requestId) return false
    const requestId = String(message.requestId)
    const task = tasks.get(requestId)
    if (task && (!task.expectedTabId || sender.tab?.id === task.expectedTabId)) {
      cleanupTask(requestId)
    }
    return false
  })
}

async function handlePageFileMessage(
  requestId: string,
  message: PageFilePickerPortMessage,
  tasks: Map<string, PickerBridgeTask>,
  cleanupTask: (id: string) => void,
  disconnectPort: () => void,
): Promise<void> {
  const task = tasks.get(requestId)
  if (!task) return

  if (message.kind === 'task') {
    // 动作与目标视图固定以扩展特权端发起注册时的记录为准，忽略客户端覆盖
    return
  }

  if (message.kind === 'meta') {
    const index = message.index || 0
    const fileSize = Math.max(0, Number(message.size) || 0)
    if (task.totalBytes + fileSize > MAX_PICKER_TOTAL_BYTES) {
      cleanupTask(requestId)
      disconnectPort()
      return
    }
    task.totalBytes += fileSize
    task.files.set(index, {
      name: message.name || 'file',
      type: message.type || 'application/octet-stream',
      size: fileSize,
      chunks: [],
    })
    return
  }
  if (message.kind === 'chunk') {
    const chunk = message.chunk || ''
    task.files.get(message.index || 0)?.chunks.push(chunk)
    return
  }
  if (message.kind === 'error') {
    cleanupTask(requestId)
    return
  }
  if (message.kind !== 'done') return

  const files: PickedPageFile[] = [...task.files.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, file]) => ({
      name: file.name,
      type: file.type,
      bytes: decodePageFileChunks(file.chunks, file.size),
    }))
  const { action, view } = task
  cleanupTask(requestId)
  await savePickedPageFiles(action, files)
  await storageSet(STORAGE_KEYS.FILE_PICKER_VIEW, view)
  try {
    await chrome.action.openPopup()
  } catch {
    // 移动端浏览器可能不允许后台自动打开扩展；用户手动打开后仍可领取任务。
  }
}

async function openPageFilePicker(requestId: string, options: unknown): Promise<number> {
  const tabs = await chrome.tabs.query({ lastFocusedWindow: true })
  const tab = tabs
    .filter((item) => item.id && /^https?:/i.test(item.url || ''))
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0]
  if (!tab?.id) throw new Error('请先打开一个普通网页，再返回扩展选择文件')

  try {
    await chrome.tabs.sendMessage(tab.id, {
      type: PAGE_FILE_PICKER_OPEN,
      requestId,
      options,
    })
    await chrome.tabs.update(tab.id, { active: true })
    if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true })
    return tab.id
  } catch {
    throw new Error('当前网页尚未加载扩展脚本，请刷新网页后重试')
  }
}
