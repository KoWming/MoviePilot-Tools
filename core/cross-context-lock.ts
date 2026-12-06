// 跨扩展上下文互斥锁：优先使用浏览器原生 Web Locks API 协调 Popup / Service Worker / Offscreen 并发写入
const fallbackQueues = new Map<string, Promise<void>>()

interface WebLockManagerLike {
  request<T>(
    name: string,
    options: { mode: 'exclusive' | 'shared' },
    callback: () => Promise<T>,
  ): Promise<T>
}

function getWebLocks(): WebLockManagerLike | null {
  try {
    const locks = (globalThis.navigator as { locks?: WebLockManagerLike } | undefined)?.locks
    return locks && typeof locks.request === 'function' ? locks : null
  } catch {
    return null
  }
}

/**
 * 在同一命名锁下串行执行异步任务。
 * 生产浏览器环境通过 Web Locks 实现跨进程互斥；无 Web Locks 环境回退进程内命名队列。
 */
export function withCrossContextLock<T>(lockName: string, task: () => Promise<T>): Promise<T> {
  const webLocks = getWebLocks()
  if (webLocks) {
    return webLocks.request(lockName, { mode: 'exclusive' }, task)
  }

  const previous = fallbackQueues.get(lockName) || Promise.resolve()
  const run = previous.then(task, task)
  const tail = run.then(
    () => undefined,
    () => undefined,
  )
  fallbackQueues.set(lockName, tail)
  void tail.finally(() => {
    if (fallbackQueues.get(lockName) === tail) {
      fallbackQueues.delete(lockName)
    }
  })
  return run
}
