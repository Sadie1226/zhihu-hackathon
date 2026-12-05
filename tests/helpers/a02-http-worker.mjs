import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { handleMailboxRequest } from '../../lib/mailbox/http.ts'

// A real TCP server running the production handler; this is not a Next server.
const db = new DatabaseSync(workerData.path, { timeout: 5000 })
db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
const execute = db.exec.bind(db)
db.exec = sql => {
  if (sql === 'BEGIN IMMEDIATE') parentPort.postMessage({ event: 'begin-attempt' })
  return execute(sql)
}
const server = createServer(async (incoming, outgoing) => {
  try {
    const url = new URL(incoming.url, `http://${incoming.headers.host}`)
    const id = decodeURIComponent(url.pathname.slice('/read/'.length))
    const request = new Request(url, {
      method: incoming.method,
      headers: incoming.headers,
      body: Readable.toWeb(incoming),
      duplex: 'half',
    })
    const result = await handleMailboxRequest(request, { action: 'read', id }, () => {
      parentPort.postMessage({ event: 'database-request', id })
      return db
    })
    outgoing.writeHead(result.status, Object.fromEntries(result.headers))
    outgoing.end(await result.text())
  } catch (error) {
    outgoing.writeHead(500)
    outgoing.end(String(error))
  }
})
server.listen(0, '127.0.0.1', () => {
  parentPort.postMessage({ event: 'ready', port: server.address().port })
})
parentPort.on('message', message => {
  if (message === 'stop') server.close(() => { db.close(); parentPort.close() })
})
