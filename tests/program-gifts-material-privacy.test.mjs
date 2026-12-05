import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import { programGiftMigrations } from '../lib/db/migrations-program-gifts.ts'
import { createTripService } from '../lib/trips/service.ts'
import { createTripExecutor } from '../lib/trips/executor.ts'
import { createAutonomyWorker } from '../lib/trips/autonomy-worker.ts'
import { createTripReturn } from '../lib/trips/return.ts'
import { createB5ReturnPorts } from '../lib/messages/return-adapter.ts'
import { handleCloseoutReply } from '../lib/closeout/reply-submit.ts'
import { readCloseoutInbox } from '../lib/closeout/read.ts'
import { readReplyMaterialSourceForOwner } from '../lib/replies/material-contract.ts'
import { prepareTripReplyMaterial, assertTripReplyMaterial, recordTripReplyMaterialDiscovery, consumeTripReplyMaterial } from '../lib/trips/reply-material.ts'
import { ownerDiscoveryIntent } from '../lib/trips/discovery-receipt.ts'

const request = (actor, body) => new Request('https://local.test/' + (body ? 'api/replies' : 'trip'), {
  method: body ? 'POST' : 'GET', headers: { cookie: actor.cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
})
const denied = error => error.code === 'NOT_FOUND'

// Only identities are fixtures. The gift, relation, acquisition Find, reply and material
// all come from the actual lifecycle, executor producer and normal reply HTTP handler.
async function fixture(t, replyKind = 'gift') {
  const { db, path } = mailboxDatabase(t, programGiftMigrations)
  const sender = ownedDog(db, 'material-sender'), recipient = ownedDog(db, 'material-recipient')
  let instant = Date.now() + 60_000
  const now = () => new Date(instant)
  const service = createTripService(db, { now }), calls = []
  const provider = async query => {
    calls.push(query)
    return { ok: true, httpStatus: 200, fetchedAt: now().toISOString(), items: [1, 2, 3].map(i => ({
      title: '受控秋日阅读' + i, excerpt: null, sourceUrl: 'https://www.zhihu.com/question/' + (99800 + i),
      sourceMode: 'live', authorityLevel: null, voteUpCount: null,
    })) }
  }
  const executor = createTripExecutor(db, { now, provider })
  let gift
  for (let n = 0; n < 24 && !gift; n++) {
    instant += 86_400_000
    const result = await executor.owner({ action: 'create', dogId: sender.id, request: request(sender) })
    gift = db.prepare("SELECT * FROM exchange WHERE kind='gift' AND from_dog=?").get(sender.id)
    service.finish(result.trip.id, sender.sessionId, 'failed')
  }
  assert.ok(gift, 'a real program journey acquired an eligible object')
  const received = service.createAndStart(recipient.id, recipient.sessionId, 'auto')
  assert.equal(db.prepare('SELECT delivered_at FROM exchange WHERE id=?').get(gift.id).delivered_at, received.startedAt)
  const source = replyKind === 'gift' ? gift : db.prepare("SELECT * FROM exchange WHERE kind='greeting' AND from_dog=? AND to_dog=?").get(sender.id, recipient.id)
  const response = await handleCloseoutReply(request(recipient, { exchangeId: source.id, text: '我想看秋天的树' }), db)
  assert.equal(response.status, 200)
  const material = db.prepare('SELECT * FROM reply_material WHERE dog_id=?').get(recipient.id)
  assert.ok(material)
  service.finish(received.id, recipient.sessionId, 'failed')
  instant += 60_000
  const history = () => ({
    gift: db.prepare('SELECT * FROM exchange WHERE id=?').get(gift.id),
    reply: db.prepare('SELECT * FROM reply WHERE id=?').get(material.reply_id),
    material: db.prepare('SELECT * FROM reply_material WHERE id=?').get(material.id),
  })
  return { db, path, sender, recipient, gift, source, material, now, service, executor, provider, calls, history,
    advance(ms = 60_000) { instant += ms },
    block(actor, topic) { db.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run(JSON.stringify(topic ? [topic] : []), actor.id) },
    next() { return service.createAndStart(recipient.id, recipient.sessionId, 'auto') },
  }
}

for (const side of ['sender', 'recipient']) {
  for (const field of ['name', 'acquisition']) {
    test(`hidden gift material is excluded before selection when ${side} blocks ${field}; unblocking preserves frozen decisions and history`, async t => {
      const f = await fixture(t), original = f.history()
      const topic = field === 'name' ? JSON.parse(f.gift.payload).giftName : '程序虚拟旅途'
      f.block(f[side], topic)
      assert.equal(readCloseoutInbox(f.db, request(f.recipient), f.recipient.id).exchanges.some(row => row.id === f.gift.id), false)
      const trip = f.next()
      assert.equal(prepareTripReplyMaterial(f.db, trip.id, request(f.recipient)), null)
      assert.deepEqual(f.history(), original)
      f.block(f[side], null)
      assert.equal(prepareTripReplyMaterial(f.db, trip.id, request(f.recipient)), null, 'a null choice stays frozen for this trip')
      f.service.finish(trip.id, f.recipient.sessionId, 'failed')
      f.advance()
      const later = f.next()
      const selected = prepareTripReplyMaterial(f.db, later.id, request(f.recipient))
      assert.equal(selected.materialId, f.material.id, 'the unchanged legal source is eligible on a later trip after unblocking')
      assert.deepEqual(f.history(), original)
    })
  }
}

for (const side of ['sender', 'recipient']) {
  test(`already-bound gift source is rechecked at confirmation when ${side} blocks acquisition topics`, async t => {
    const f = await fixture(t), trip = f.next()
    const selected = prepareTripReplyMaterial(f.db, trip.id, request(f.recipient))
    assert.equal(selected.materialId, f.material.id)
    const binding = f.db.prepare('SELECT * FROM trip_reply_material WHERE trip_id=?').get(trip.id), original = f.history()
    f.block(f[side], '程序虚拟旅途')
    assert.throws(() => prepareTripReplyMaterial(f.db, trip.id, request(f.recipient)), denied)
    f.db.exec('BEGIN IMMEDIATE')
    try {
      assert.throws(() => assertTripReplyMaterial(f.db, selected, request(f.recipient)), denied)
      assert.throws(() => recordTripReplyMaterialDiscovery(f.db, trip.id, f.recipient.sessionId, ownerDiscoveryIntent(trip.id), f.now().toISOString()), denied)
    } finally { f.db.exec('ROLLBACK') }
    assert.deepEqual(f.db.prepare('SELECT * FROM trip_reply_material WHERE trip_id=?').get(trip.id), binding)
    assert.deepEqual(f.history(), original)
    f.block(f[side], null)
    assert.deepEqual(prepareTripReplyMaterial(f.db, trip.id, request(f.recipient)), selected, 'unchanged bound material can recover after unblock')
  })
}

for (const side of ['sender', 'recipient']) {
  test(`gift hidden during return composition by ${side} rolls back done/message/consumption and can recover`, async t => {
    const f = await fixture(t), trip = f.next()
    const discovery = await f.executor.owner({ action: 'resume', tripId: trip.id, dogId: f.recipient.id, request: request(f.recipient), retryDiscovery: true })
    assert.equal(discovery.status, 'complete')
    const bound = f.db.prepare('SELECT * FROM trip_reply_material WHERE trip_id=?').get(trip.id)
    assert.equal(bound.material_id, f.material.id)
    assert.ok(bound.find_ids_json, 'actual confirmed search linked the material')
    const original = f.history()
    f.advance(30 * 60_000)
    const ports = createB5ReturnPorts(f.db)
    const blockedReturn = createTripReturn(f.db, { ...ports, now: f.now, generationTimeoutMs: 1000,
      async generate(...args) {
        const draft = await ports.generate(...args)
        f.block(f[side], JSON.parse(f.gift.payload).giftName)
        return draft
      },
    })
    await assert.rejects(() => blockedReturn.owner({ tripId: trip.id, dogId: f.recipient.id, request: request(f.recipient) }), error => denied(error) || error.code === 'CONFLICT')
    const ended = f.now().toISOString()
    const message = { id: 'msg_auto_return_v1_' + createHash('sha256').update(JSON.stringify([
      'c10-auto-return-v1', 'owner', f.recipient.sessionId, f.recipient.id, trip.id, ownerDiscoveryIntent(trip.id),
    ])).digest('hex'), tripId: trip.id, createdAt: ended }
    f.db.exec('BEGIN IMMEDIATE')
    try {
      f.db.prepare("UPDATE trip SET status='done',ended_at=? WHERE id=?").run(ended, trip.id)
      f.db.prepare('INSERT INTO message(id,trip_id,text,created_at) VALUES(?,?,?,?)').run(message.id, trip.id, '看到了秋天的树', ended)
      assert.throws(() => consumeTripReplyMaterial(f.db, trip.id, request(f.recipient), message, discovery.finds, ended), denied,
        'consumption itself must independently recheck the now-hidden gift under its write transaction')
    } finally { f.db.exec('ROLLBACK') }
    assert.equal(f.db.prepare('SELECT status FROM trip WHERE id=?').get(trip.id).status, 'running')
    assert.equal(f.db.prepare('SELECT count(*) n FROM message WHERE trip_id=?').get(trip.id).n, 0)
    assert.deepEqual(f.db.prepare('SELECT * FROM trip_reply_material WHERE trip_id=?').get(trip.id), bound)
    assert.deepEqual(f.history(), original, 'gift/reply/material history and consumption stay unchanged')
    f.block(f[side], null)
    const recovered = await createTripReturn(f.db, { ...ports, now: f.now, generationTimeoutMs: 1000 })
      .owner({ tripId: trip.id, dogId: f.recipient.id, request: request(f.recipient) })
    assert.equal(recovered.status, 'confirmed')
    assert.equal(f.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?').get(f.material.id).consumed_trip_id, trip.id)
    assert.deepEqual(f.history().gift, original.gift)
    assert.deepEqual(f.history().reply, original.reply)
  })
}

test('worker restart rejects a hidden bound source before search and recovers original material after unblock', async t => {
  const f = await fixture(t), trip = f.next()
  const selected = prepareTripReplyMaterial(f.db, trip.id, request(f.recipient)), original = f.history()
  f.block(f.sender, '程序虚拟旅途')
  const restarted = new DatabaseSync(f.path)
  restarted.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
  try {
    const queries = []
    await createAutonomyWorker(restarted, { now: f.now, spreadMs: 0, provider: async query => { queries.push(query); return f.provider(query) } }).tick()
    assert.equal(queries.includes(selected.query), false, 'hidden reply query must not leave the search seam')
    assert.deepEqual(f.history(), original)
    assert.equal(f.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?').get(f.material.id).consumed_trip_id, null)
    assert.equal(f.db.prepare('SELECT count(*) n FROM message WHERE trip_id=?').get(trip.id).n, 0)
    assert.equal(f.db.prepare('SELECT last_error FROM trip_task WHERE trip_id=?').get(trip.id).last_error, 'NOT_FOUND')
    f.block(f.sender, null)
    f.advance(31 * 60_000)
    await createAutonomyWorker(restarted, { now: f.now, spreadMs: 0, provider: f.provider }).tick()
    assert.ok(f.calls.includes(selected.query))
    assert.equal(f.db.prepare('SELECT status FROM trip WHERE id=?').get(trip.id).status, 'done')
    assert.equal(f.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?').get(f.material.id).consumed_trip_id, trip.id)
  } finally { restarted.close() }
})

test('gift-specific topic hiding does not reject a separate naturally generated greeting reply source', async t => {
  const f = await fixture(t, 'greeting')
  f.block(f.sender, '程序虚拟旅途')
  assert.equal(readCloseoutInbox(f.db, request(f.recipient), f.recipient.id).exchanges.some(row => row.id === f.gift.id), false)
  assert.equal(readCloseoutInbox(f.db, request(f.recipient), f.recipient.id).exchanges.some(row => row.id === f.source.id), true)
  f.db.exec('BEGIN IMMEDIATE')
  try { assert.equal(readReplyMaterialSourceForOwner(f.db, f.recipient.sessionId, f.material.reply_id).reply.exchangeId, f.source.id) }
  finally { f.db.exec('ROLLBACK') }
  const selected = prepareTripReplyMaterial(f.db, f.next().id, request(f.recipient))
  assert.equal(selected.materialId, f.material.id)
})
