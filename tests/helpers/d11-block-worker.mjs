/**
 * 并发用的最小 worker：独立连接、独立进程内调用 D 的真实 `blockPartner`。
 * 不用 mock，不写 fixture —— 就是要两个真连接抢同一把写锁。
 */
import { parentPort, workerData } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { blockPartner } from '../../lib/social/relations.ts'

const db = new DatabaseSync(workerData.path)
db.exec('PRAGMA foreign_keys = ON')
db.exec('PRAGMA busy_timeout = 15000')

const request = new Request(`http://localhost/api/dogs/${workerData.dogId}/block`, {
  headers: { cookie: workerData.cookie },
})

parentPort.postMessage({ ready: true })
try {
  const receipt = blockPartner(db, { request, dogId: workerData.dogId, exchangeId: workerData.exchangeId })
  parentPort.postMessage({ ok: true, receipt })
} catch (error) {
  parentPort.postMessage({ ok: false, code: error.code ?? null, name: error.name, detail: error.message })
} finally {
  db.close()
}
