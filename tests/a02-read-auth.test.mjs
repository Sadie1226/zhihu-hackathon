import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ReadableStream } from 'node:stream/web'
import { TextEncoder } from 'node:util'
import { handleMailboxRequest } from '../lib/mailbox/http.ts'
import { markExchangeRead } from '../lib/mailbox/service.ts'
import { issueOwnerSession, revokeSession } from '../lib/auth/session.ts'
import { fixtureSession } from './helpers/owner-session.mjs'
import { insertDog, insertExchange, mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import { startReadServer, stopReadServers } from './helpers/a02-http-client.mjs'

const deliveredAt = '2026-11-29T01:00:00.000Z'
function delivered(db, id, from, to) {
  insertExchange(db, id, from.id, to.id, 1)
  db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(deliveredAt, id)
}
function request(cookie, body = '{}') {
  return new Request('http://localhost/api/exchanges/source/read', {
    method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
    body, ...(typeof body === 'string' ? {} : { duplex: 'half' }),
  })
}
function row(db, id) { return db.prepare('SELECT read_at FROM exchange WHERE id=?').get(id) }
function fixture(t) {
  const result = mailboxDatabase({ after(cleanup) { t.after(async () => { await stopReadServers(t); cleanup() }) } })
  const sender = ownedDog(result.db, 'sender')
  const receiver = ownedDog(result.db, 'receiver')
  const third = ownedDog(result.db, 'third')
  for (const id of ['source', 'control']) delivered(result.db, id, sender, receiver)
  return { ...result, sender, receiver, third }
}

test('A02 normal first/duplicate keep first readAt; foreign owner rejected; trusted internal call remains compatible', async t => {
  const { db, receiver, third } = fixture(t)
  const first = await handleMailboxRequest(request(receiver.cookie), { action: 'read', id: 'source' }, () => db)
  assert.equal(first.status, 200)
  const at = (await first.json()).exchange.readAt
  assert.ok(at)
  const repeated = await handleMailboxRequest(request(receiver.cookie), { action: 'read', id: 'source' }, () => db)
  assert.equal(repeated.status, 200)
  assert.equal((await repeated.json()).exchange.readAt, at)
  const foreign = await handleMailboxRequest(request(third.cookie), { action: 'read', id: 'source' }, () => db)
  assert.equal(foreign.status, 404)
  assert.equal(markExchangeRead(db, 'source', receiver.sessionId).readAt, at)
  revokeSession(request(receiver.cookie), db)
  const revokedReplay = await handleMailboxRequest(request(receiver.cookie), { action: 'read', id: 'source' }, () => db)
  assert.equal(revokedReplay.status, 404)
  assert.equal(row(db, 'source').read_at, at)
})

test('A02 handler paused body: original session revoked before body completion must reject without read_at', async t => {
  const { db, receiver } = fixture(t)
  let controller
  const body = new ReadableStream({ start(value) { controller = value; value.enqueue(new TextEncoder().encode('{')) } })
  const req = request(receiver.cookie, body)
  const pending = handleMailboxRequest(req, { action: 'read', id: 'source' }, () => db)
  revokeSession(request(receiver.cookie), db)
  controller.enqueue(new TextEncoder().encode('}'))
  controller.close()
  assert.equal((await pending).status, 404)
  assert.equal(row(db, 'source').read_at, null)
})

test('A02 handler paused body: switching to another valid token of the same owner is not sameAuth', async t => {
  const { db } = mailboxDatabase(t)
  const sender = ownedDog(db, 'sender')
  const original = fixtureSession(db, 'a02-same-owner')
  const receiver = { id: 'receiver', sessionId: original.sessionId, cookie: original.setCookie.split(';', 1)[0] }
  insertDog(db, receiver.id, receiver.sessionId)
  delivered(db, 'source', sender, receiver)
  const replacement = issueOwnerSession(db, { provider: 'zhihu', subject: 'a02-same-owner' }).setCookie.split(';', 1)[0]
  let controller
  const req = request(receiver.cookie, new ReadableStream({ start(value) { controller = value; value.enqueue(new TextEncoder().encode('{')) } }))
  const pending = handleMailboxRequest(req, { action: 'read', id: 'source' }, () => db)
  req.headers.set('cookie', replacement)
  controller.enqueue(new TextEncoder().encode('}'))
  controller.close()
  assert.equal((await pending).status, 404)
  assert.equal(row(db, 'source').read_at, null)
})

test('A02 real TCP HTTP: paused body -> same-cookie control200 -> revoke -> remainder rejects with no read_at', { timeout: 15000 }, async t => {
  const { db, path, receiver } = fixture(t)
  const server = await startReadServer(t, path)
  const hanging = server.send('source', receiver.cookie, true)
  await server.waitFor(value => value.event === 'database-request' && value.id === 'source')
  const control = await server.send('control', receiver.cookie).result
  assert.equal(control.status, 200)
  assert.ok(control.body.exchange.readAt)
  revokeSession(request(receiver.cookie), db)
  hanging.finish()
  const denied = await hanging.result
  assert.equal(denied.status, 404)
  assert.equal(denied.body.code, 'NOT_FOUND')
  assert.equal(row(db, 'source').read_at, null)
  await server.stop()
})

test('A02 real TCP HTTP: read waits on another connection write lock, then observes committed session revocation', { timeout: 15000 }, async t => {
  const { db, path, receiver } = fixture(t)
  const server = await startReadServer(t, path)
  assert.equal((await server.send('control', receiver.cookie).result).status, 200)
  // Consume the normal control transaction signal before starting the held-lock request.
  await server.waitFor(value => value.event === 'begin-attempt')
  db.exec('BEGIN IMMEDIATE')
  let locked = true
  try {
    const pending = server.send('source', receiver.cookie)
    await server.waitFor(value => value.event === 'begin-attempt')
    revokeSession(request(receiver.cookie), db)
    db.exec('COMMIT')
    locked = false
    const denied = await pending.result
    assert.equal(denied.status, 404)
    assert.equal(row(db, 'source').read_at, null)
  } finally { if (locked) db.exec('ROLLBACK') }
  await server.stop()
})

test('A02 real TCP HTTP: recipient changes while waiting for lock; stale owner cannot mark source read', { timeout: 15000 }, async t => {
  const { db, path, receiver, third } = fixture(t)
  const server = await startReadServer(t, path)
  assert.equal((await server.send('control', receiver.cookie).result).status, 200)
  await server.waitFor(value => value.event === 'begin-attempt')
  db.exec('BEGIN IMMEDIATE')
  let locked = true
  try {
    const pending = server.send('source', receiver.cookie)
    await server.waitFor(value => value.event === 'begin-attempt')
    db.prepare('UPDATE exchange SET to_dog=? WHERE id=?').run(third.id, 'source')
    db.exec('COMMIT')
    locked = false
    assert.equal((await pending.result).status, 404)
    assert.equal(row(db, 'source').read_at, null)
  } finally { if (locked) db.exec('ROLLBACK') }
  await server.stop()
})
