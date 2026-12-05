import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { Worker } from 'node:worker_threads'

const running = new WeakMap()
export async function stopReadServers(t) {
  for (const worker of running.get(t) ?? []) await worker.terminate()
}

export async function startReadServer(t, path) {
  const worker = new Worker(new URL('./a02-http-worker.mjs', import.meta.url), { workerData: { path } })
  const workers = running.get(t) ?? new Set()
  workers.add(worker)
  running.set(t, workers)
  t.after(async () => { await worker.terminate() })
  const events = []
  const waiters = []
  worker.on('message', value => {
    const index = waiters.findIndex(item => item.matches(value))
    if (index >= 0) waiters.splice(index, 1)[0].resolve(value)
    else events.push(value)
  })
  const waitFor = matches => {
    const index = events.findIndex(matches)
    if (index >= 0) return Promise.resolve(events.splice(index, 1)[0])
    return new Promise((resolve, reject) => {
      const item = { matches, resolve, reject }
      waiters.push(item)
    })
  }
  worker.on('error', error => {
    for (const waiter of waiters.splice(0)) waiter.reject(error)
  })
  const ready = await waitFor(value => value.event === 'ready')
  const send = (id, cookie, paused = false) => {
    const req = httpRequest({
      hostname: '127.0.0.1', port: ready.port, path: `/read/${encodeURIComponent(id)}`, method: 'PATCH',
      agent: false,
      headers: { cookie, 'content-type': 'application/json', 'content-length': '2' },
    })
    t.after(() => req.destroy())
    const result = new Promise((resolve, reject) => {
      req.on('error', reject)
      req.on('response', response => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', value => { body += value })
        response.on('error', reject)
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(body) }))
      })
    })
    if (paused) req.write('{')
    else req.end('{}')
    return { result, finish: () => req.end('}') }
  }
  return {
    send,
    waitFor,
    async stop() {
      const exit = once(worker, 'exit')
      worker.postMessage('stop')
      assert.deepEqual(await exit, [0])
    },
  }
}
