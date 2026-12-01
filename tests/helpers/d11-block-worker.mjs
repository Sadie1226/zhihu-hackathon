/**
 * 并发用的最小 worker：独立连接、进程内调用 D 的真实 `blockPartner`。
 * 不用 mock，不写 fixture —— 两个独立连接各自启动，争同一把写锁。
 *
 * 加固目标：**worker 出任何事都不能让父测试永久挂起**。
 *   · 连接失败 / 导入失败 / 未捕获异常 / 未处理拒绝 —— 一律回一条 `{ok:false}` 再退出；
 *   · 任何路径都以 `process.exit` 收尾，不留活句柄。
 * 父端的超时是最后一道保险，但不能只靠它 —— 那会让失败看起来像超时，看不出真因。
 */
import { parentPort, workerData } from 'node:worker_threads'

function report(payload) {
  try {
    parentPort.postMessage(payload)
  } catch {
    // 父端已 terminate 时 postMessage 会抛，此时无需再做什么。
  }
}

// 兜底：任何未捕获的异常都要变成一条可判读的失败，而不是让 worker 静默死掉。
process.on('uncaughtException', (error) => {
  report({ ok: false, code: error.code ?? null, name: error.name, detail: `uncaughtException: ${error.message}` })
  process.exit(1)
})
process.on('unhandledRejection', (reason) => {
  const error = reason instanceof Error ? reason : new Error(String(reason))
  report({ ok: false, code: error.code ?? null, name: error.name, detail: `unhandledRejection: ${error.message}` })
  process.exit(1)
})

let db = null
try {
  // 连接与导入都放进 try：开库失败也要回执，否则父端只能等到超时。
  const { DatabaseSync } = await import('node:sqlite')
  const { blockPartner } = await import('../../lib/social/relations.ts')

  db = new DatabaseSync(workerData.path)
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 15000')

  const request = new Request(`http://localhost/api/dogs/${workerData.dogId}/block`, {
    headers: { cookie: workerData.cookie },
  })

  report({ ready: true })
  const receipt = blockPartner(db, { request, dogId: workerData.dogId, exchangeId: workerData.exchangeId })
  report({ ok: true, receipt })
} catch (error) {
  report({ ok: false, code: error?.code ?? null, name: error?.name ?? 'Error', detail: error?.message ?? String(error) })
} finally {
  try { db?.close() } catch { /* 关不掉也不影响回执已经发出 */ }
  process.exit(0)
}
