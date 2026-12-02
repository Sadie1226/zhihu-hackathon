import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mailboxDatabase, ownedDog, insertExchange } from './helpers/mailbox-fixtures.mjs'
import { a4Migrations } from '../lib/db/migrations-a4.ts'
import { handleCloseoutReply } from '../lib/closeout/reply-submit.ts'
import { createTripService } from '../lib/trips/service.ts'
import { createTripExecutor } from '../lib/trips/executor.ts'
import { createTripReturn } from '../lib/trips/return.ts'
import { createB5ReturnPorts, composeReturnMessage } from '../lib/messages/return-adapter.ts'
import { blockPartner } from '../lib/social/relations.ts'

/**
 * Production executor/discovery/return/lifecycle with synthetic identities and a
 * controlled provider. No hand-inserted Find/receipt/done/automatic Message.
 * These are transaction/component checks, not Next HTTP or real Zhihu evidence.
 */
async function preparedTrip(t) {
  const { db } = mailboxDatabase(t, a4Migrations)
  const owner = ownedDog(db, 'a6_atomic_owner'), peer = ownedDog(db, 'a6_atomic_peer')
  const instant = Date.now() + 60_000
  const now = () => new Date(instant)
  const before = new Date(instant - 120_000).toISOString()
  const request = () => new Request('http://local.test/api/trips/advance', {
    method: 'POST', headers: { cookie: owner.cookie, 'Content-Type': 'application/json' }, body: '{}',
  })
  insertExchange(db, 'a6_atomic_source', peer.id, owner.id, 1,
    { kind: 'co_owner_message', message: '路上看到一些风景', fromOwnerOf: peer.id }, before)
  db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(before, 'a6_atomic_source')
  const replyRequest = new Request('http://local.test/api/replies', {
    method: 'POST', headers: { cookie: owner.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ exchangeId: 'a6_atomic_source', text: '我想看秋天的树' }),
  })
  const reply = await handleCloseoutReply(replyRequest, db)
  assert.equal(reply.status, 200)
  const material = (await reply.json()).material.material
  assert(material.id)
  const trip = createTripService(db, { now }).create(owner.id, owner.sessionId, 'auto')
  const seen = []
  const discovery = await createTripExecutor(db, { now, provider: async (query, count) => {
    assert.equal(db.isTransaction, false, 'provider must run outside write lock')
    seen.push(query)
    return { ok: true, httpStatus: 200, fetchedAt: now().toISOString(),
      items: Array.from({ length: Math.min(count, 3) }, (_, i) => ({
        title: `受控秋天资料${i + 1}`, excerpt: `受控搜索结果 ${query}`,
        sourceUrl: `https://www.zhihu.com/question/${98101 + i}`, sourceMode: 'live',
        authorityLevel: null, voteUpCount: null,
      })) }
  } }).owner({ action: 'resume', tripId: trip.id, dogId: owner.id, request: request(), retryDiscovery: true })
  assert.equal(discovery.status, 'complete')
  assert.deepEqual(seen, [material.text])
  assert.equal(db.prepare('SELECT count(*) n FROM trip_discovery_receipt WHERE trip_id=?').get(trip.id).n, 1)
  assert.equal(db.prepare('SELECT count(*) n FROM find WHERE trip_id=?').get(trip.id).n, 3)
  const snapshot = () => ({
    trip: db.prepare('SELECT * FROM trip WHERE id=?').get(trip.id),
    messages: db.prepare('SELECT * FROM message WHERE trip_id=? ORDER BY id').all(trip.id),
    material: db.prepare('SELECT * FROM reply_material').get(),
    binding: db.prepare('SELECT * FROM trip_reply_material WHERE trip_id=?').get(trip.id),
    receipt: db.prepare('SELECT * FROM trip_discovery_receipt WHERE trip_id=?').get(trip.id),
    finds: db.prepare('SELECT * FROM find WHERE trip_id=? ORDER BY id').all(trip.id),
  })
  const run = (connection = db, ports = createB5ReturnPorts(connection)) => createTripReturn(connection,
    { ...ports, now, generationTimeoutMs: 1000 }).owner({ tripId: trip.id, dogId: owner.id, request: request() })
  return { db, trip, owner, now, request, snapshot, run }
}

/** Only intercept the chosen actual production write/COMMIT; never roll back in the test. */
function faultConnection(db, fault, observe) {
  let enabled = true
  let hits = 0
  const wrapped = new Proxy(db, {
    get(target, name) {
      if (name === 'prepare') return (sql) => {
        const statement = target.prepare(sql)
        if (fault !== 'update' || !sql.includes('UPDATE trip_reply_material SET message_id')) return statement
        return new Proxy(statement, {
          get(inner, key) {
            if (key === 'run') return (...args) => {
              if (enabled) { hits++; observe(); throw new Error('a6 injected second consumption write failure') }
              return inner.run(...args)
            }
            const value = Reflect.get(inner, key, inner)
            return typeof value === 'function' ? value.bind(inner) : value
          },
        })
      }
      if (name === 'exec') return (sql) => {
        // createTripReturn first commits its read/prepare transaction. Target only
        // the final COMMIT, after production code has written the automatic Message.
        if (enabled && fault === 'commit' && sql.trim().toUpperCase() === 'COMMIT' &&
            target.prepare('SELECT count(*) n FROM message').get().n > 0) {
          hits++; observe(); throw new Error('a6 injected final COMMIT failure')
        }
        return target.exec(sql)
      }
      const value = Reflect.get(target, name, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { db: wrapped, disable() { enabled = false }, get hits() { return hits } }
}

for (const fault of ['update', 'commit']) test(`A6 production return ${fault} failure rolls back Trip/Message/material/binding and retries exactly once`, async t => {
  const f = await preparedTrip(t)
  const before = f.snapshot()
  assert.equal(before.trip.status, 'running')
  assert.equal(before.messages.length, 0)
  assert.equal(before.material.consumed_trip_id, null)
  assert.equal(before.binding.message_id, null)
  const broken = faultConnection(f.db, fault, () => {
    // Prove the fault actually occurs after production transition + Message +
    // first consumption write, not in a preflight no-op or a synthetic helper call.
    const inside = f.snapshot()
    assert.equal(f.db.isTransaction, true)
    assert.equal(inside.trip.status, 'done')
    assert(inside.trip.ended_at)
    assert.equal(inside.messages.length, 1)
    assert.equal(inside.material.consumed_trip_id, f.trip.id)
    if (fault === 'update') assert.equal(inside.binding.message_id, null)
    else {
      assert.equal(inside.binding.message_id, inside.messages[0].id)
      assert.equal(inside.binding.consumed_at, inside.trip.ended_at)
    }
  })
  await assert.rejects(f.run(broken.db), /a6 injected/)
  assert.equal(broken.hits, 1)
  assert.equal(f.db.isTransaction, false, 'production lifecycle must close failed transaction')
  assert.deepEqual(f.snapshot(), before, 'all four writes and discovery basis must survive unchanged')

  broken.disable()
  const recovered = await f.run(broken.db)
  assert.equal(recovered.status, 'confirmed')
  assert.equal(recovered.replayed, false)
  const after = f.snapshot()
  assert.equal(after.trip.status, 'done')
  assert.equal(after.messages.length, 1)
  assert.equal(after.material.consumed_trip_id, f.trip.id)
  assert.equal(after.material.consumed_at, after.trip.ended_at)
  assert.equal(after.binding.message_id, after.messages[0].id)
  assert.equal(after.binding.consumed_at, after.trip.ended_at)
  const replay = await f.run(broken.db)
  assert.equal(replay.status, 'confirmed')
  assert.equal(replay.replayed, true)
  assert.deepEqual(f.snapshot(), after, 'replay cannot add Message or refresh first receipt')
  assert.equal(f.db.isTransaction, false)
})

for (const change of ['revoke', 'block']) test(`A6 production return ${change} during generation leaves no done/Message/consumption`, async t => {
  const f = await preparedTrip(t)
  const before = f.snapshot()
  const ports = createB5ReturnPorts(f.db, { compose(input, signal) {
    if (change === 'revoke') f.db.prepare('UPDATE reply_material SET revoked_at=?').run(f.now().toISOString())
    else blockPartner(f.db, { request: f.request(), dogId: f.owner.id, exchangeId: 'a6_atomic_source' })
    return composeReturnMessage(input, signal)
  } })
  await assert.rejects(f.run(f.db, ports), error => ['NOT_FOUND', 'CONFLICT'].includes(error.code))
  const after = f.snapshot()
  assert.deepEqual(after.trip, before.trip)
  assert.deepEqual(after.messages, before.messages)
  assert.equal(after.material.consumed_trip_id, null)
  assert.equal(after.material.consumed_at, null)
  assert.deepEqual(after.binding, before.binding)
  assert.deepEqual(after.receipt, before.receipt)
  assert.deepEqual(after.finds, before.finds)
  assert.equal(f.db.isTransaction, false)
})
