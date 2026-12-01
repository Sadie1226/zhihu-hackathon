import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mailboxDatabase, ownedDog, insertExchange } from './helpers/mailbox-fixtures.mjs'
import { a4Migrations } from '../lib/db/migrations-a4.ts'
import { migrations } from '../lib/db/migrations.ts'
import { openDatabase } from '../lib/db/bootstrap.ts'
import { handleCloseoutReply } from '../lib/closeout/reply-submit.ts'
import { createTripService } from '../lib/trips/service.ts'
import { createTripAdvanceHandler } from '../lib/trips/advance-http.ts'
import { createTripExecutor } from '../lib/trips/executor.ts'
import { createTripReturn } from '../lib/trips/return.ts'
import { createB5ReturnPorts, composeReturnMessage } from '../lib/messages/return-adapter.ts'
import { revokeSession } from '../lib/auth/session.ts'
import { blockPartner } from '../lib/social/relations.ts'

function fixture(t, versions = a4Migrations) {
  const { db, path } = mailboxDatabase(t, versions)
  const owner = ownedDog(db, 'a4_owner'), peer = ownedDog(db, 'a4_peer'), other = ownedDog(db, 'a4_other')
  let instant = Date.now() + 60_000
  const now = () => new Date(instant)
  const before = new Date(instant - 120_000).toISOString()
  insertExchange(db, 'a4_source', peer.id, owner.id, 1,
    { kind: 'co_owner_message', message: '路上看到一些风景', fromOwnerOf: peer.id }, before)
  db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(before, 'a4_source')
  const req = (actor = owner, body = {}, pathname = '/api/trips/advance') => new Request(`http://local.test${pathname}`, {
    method: 'POST', headers: { cookie: actor.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  async function material(text = '我想看秋天的树') {
    const response = await handleCloseoutReply(req(owner, { exchangeId: 'a4_source', text }, '/api/replies'), db)
    assert.equal(response.status, 200)
    return (await response.json()).material.material
  }
  const service = createTripService(db, { now })
  const pending = () => service.create(owner.id, owner.sessionId, 'auto')
  const row = () => db.prepare('SELECT * FROM reply_material').get()
  const use = () => db.prepare('SELECT * FROM trip_reply_material').get()
  const source = async (query, count) => ({ ok: true, httpStatus: 200, fetchedAt: now().toISOString(),
    items: Array.from({ length: Math.min(count, 3) }, (_, i) => ({
      title: `受控秋天资料${i + 1}`, excerpt: `受控搜索结果 ${query}`, sourceUrl: `https://www.zhihu.com/question/${9101 + i}`,
      sourceMode: 'live', authorityLevel: null, voteUpCount: null,
    })) })
  return { db, path, owner, peer, other, req, material, pending, row, use, service, now, source,
    advanceTime(ms) { instant += ms },
    block() { return blockPartner(db, { request: req(), dogId: owner.id, exchangeId: 'a4_source' }) },
  }
}

test('A4 real reply -> actual executor search -> confirmed Finds/Message consumes once; cold replay calls no provider', async t => {
  const f = fixture(t), original = await f.material(), trip = f.pending()
  const seen = []
  const handler = createTripAdvanceHandler(f.db, { now: f.now, provider: async (query, count) => {
    assert.equal(f.db.isTransaction, false); seen.push(query); return f.source(query, count)
  } })
  const response = await handler(f.req(), trip.id)
  assert.equal(response.status, 200, await response.clone().text())
  const result = await response.json()
  assert.equal(result.phase, 'confirmed'); assert.equal(result.trip.status, 'done')
  assert.deepEqual(seen, [original.text])
  assert.equal(f.row().consumed_trip_id, trip.id)
  assert.equal(f.row().consumed_at, result.trip.endedAt)
  const adoption = f.use()
  assert.equal(adoption.material_id, original.id)
  assert.equal(adoption.consumed_at, result.trip.endedAt)
  const ids = JSON.parse(adoption.find_ids_json)
  assert.equal(ids.length, 3)
  assert(ids.every(id => f.db.prepare('SELECT kind,trip_id FROM find WHERE id=?').get(id).trip_id === trip.id))
  assert.equal(f.db.prepare('SELECT trip_id FROM message WHERE id=?').get(adoption.message_id).trip_id, trip.id)
  const saved = { material: f.row(), use: adoption, finds: f.db.prepare('SELECT * FROM find ORDER BY id').all(), messages: f.db.prepare('SELECT * FROM message').all() }
  const reopened = openDatabase(f.path, a4Migrations)
  try {
    let coldCalls = 0
    const replay = await createTripAdvanceHandler(reopened, { now: f.now, provider: async () => { coldCalls++; throw new Error('cold replay must not search') } })(f.req(), trip.id)
    assert.equal(replay.status, 200)
    assert.equal((await replay.json()).phase, 'confirmed')
    assert.equal(coldCalls, 0)
    assert.deepEqual(reopened.prepare('SELECT * FROM reply_material').get(), saved.material)
    assert.deepEqual(reopened.prepare('SELECT * FROM trip_reply_material').get(), saved.use)
    assert.deepEqual(reopened.prepare('SELECT * FROM find ORDER BY id').all(), saved.finds)
    assert.deepEqual(reopened.prepare('SELECT * FROM message').all(), saved.messages)
  } finally { reopened.close() }
})

for (const source of ['owner', 'collection']) test(`A4 eligible ${source} wish prevents reply material from taking the actual search`, async t => {
  const f = fixture(t); await f.material()
  f.db.prepare('INSERT INTO wish(id,dog_id,text,category,source,source_url,created_at) VALUES(?,?,?,?,?,?,?)')
    .run('a4_wish', f.owner.id, '去看看城市街角', '城市角落', source, source === 'collection' ? 'https://www.zhihu.com/question/321' : null, f.now().toISOString())
  const trip = f.pending(), seen = []
  const response = await createTripAdvanceHandler(f.db, { now: f.now, provider: async (query, count) => { seen.push(query); return f.source(query, count) } })(f.req(), trip.id)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).trip.status, 'done')
  assert.equal(seen[0], '去看看城市街角')
  assert.equal((f.db.prepare('SELECT wish_id FROM trip WHERE id=?').get(trip.id)).wish_id, 'a4_wish')
  assert.equal(f.use().material_id, null)
  assert.equal(f.row().consumed_trip_id, null)
})

test('A4 owner wish added during awaited material search prevents confirming lower-priority reply use', async t => {
  const f=fixture(t);await f.material();const trip=f.pending()
  const result=await createTripAdvanceHandler(f.db,{now:f.now,provider:async(query,count)=>{
    f.db.prepare('INSERT INTO wish(id,dog_id,text,category,source,source_url,created_at) VALUES(?,?,?,?,?,?,?)')
      .run('priority_race',f.owner.id,'去看看城市街角','城市角落','owner',null,f.now().toISOString())
    return f.source(query,count)
  }})(f.req(),trip.id)
  assert.equal(result.status,409)
  assert.equal(f.db.prepare('SELECT count(*) n FROM find').get().n,0)
  assert.equal(f.row().consumed_trip_id,null)
  assert.equal(f.db.prepare('SELECT count(*) n FROM message').get().n,0)
})

test('A4 no usable search result does not consume; failed/timeout generic finish cannot claim adoption', async t => {
  const f = fixture(t); await f.material(); const trip = f.pending()
  const response = await createTripAdvanceHandler(f.db, { now: f.now, provider: async () => ({ ok: true, httpStatus: 200, fetchedAt: f.now().toISOString(), items: [] }) })(f.req(), trip.id)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).phase, 'partial')
  assert.equal(f.row().consumed_trip_id, null)
  assert.equal(f.use().find_ids_json, null)
  f.service.finish(trip.id, f.owner.sessionId, 'timeout')
  assert.equal(f.row().consumed_trip_id, null)
  assert.equal(f.db.prepare('SELECT count(*) n FROM message').get().n, 0)
})

test('A4 failed search keeps fixed material and actual retry resumes it without early consumption', async t => {
  const f = fixture(t), material = await f.material(), trip = f.pending()
  const failed = await createTripAdvanceHandler(f.db, { now: f.now, provider: async () => ({ ok: false,
    error: { code: 'NETWORK', detail: 'controlled provider failure', retriable: true }, httpStatus: 503, alert: false }) })(f.req(), trip.id)
  assert.equal(failed.status, 503)
  const fixed = f.use()
  assert.equal(fixed.material_id, material.id)
  assert.equal(f.row().consumed_trip_id, null)
  assert.equal(f.db.prepare('SELECT count(*) n FROM find').get().n, 0)
  const queries = []
  const retry = await createTripAdvanceHandler(f.db, { now: f.now, provider: async (query, count) => { queries.push(query); return f.source(query, count) } })(f.req(), trip.id)
  assert.equal(retry.status, 200)
  assert.equal((await retry.json()).trip.status, 'done')
  assert.deepEqual(queries, [material.text])
  assert.equal(f.use().fingerprint, fixed.fingerprint)
  assert.equal(f.use().selected_at, fixed.selected_at)
  assert.equal(f.row().consumed_trip_id, trip.id)
})

for (const change of ['revoke-material', 'block-partner', 'block-topic', 'revoke-session']) test(`A4 ${change} during awaited search cannot confirm or consume private material`, async t => {
  const f = fixture(t); await f.material(); const trip = f.pending()
  const response = await createTripAdvanceHandler(f.db, { now: f.now, provider: async (query, count) => {
    if (change === 'revoke-material') f.db.prepare('UPDATE reply_material SET revoked_at=?').run(f.now().toISOString())
    if (change === 'block-partner') f.block()
    if (change === 'block-topic') f.db.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run('["秋天"]', f.owner.id)
    if (change === 'revoke-session') revokeSession(f.req(), f.db)
    return f.source(query, count)
  } })(f.req(), trip.id)
  assert.notEqual(response.status, 200)
  assert.equal(f.row().consumed_trip_id, null)
  assert.equal(f.db.prepare('SELECT count(*) n FROM trip_discovery_receipt').get().n, 0)
  assert.equal(f.db.prepare('SELECT count(*) n FROM message').get().n, 0)
  assert.equal(f.db.isTransaction, false)
})

test('A4 revocation during return generation prevents done/Message/consumption atomically', async t => {
  const f = fixture(t); await f.material(); const trip = f.pending()
  const request = f.req()
  const discovery = await createTripExecutor(f.db, { now: f.now, provider: f.source }).owner({ action: 'resume', tripId: trip.id, dogId: f.owner.id, request, retryDiscovery: true })
  assert.equal(discovery.status, 'complete')
  const ports = createB5ReturnPorts(f.db, { compose(input, signal) {
    f.db.prepare('UPDATE reply_material SET revoked_at=?').run(f.now().toISOString())
    return composeReturnMessage(input, signal)
  } })
  await assert.rejects(createTripReturn(f.db, { ...ports, now: f.now, generationTimeoutMs: 1000 }).owner({ tripId: trip.id, dogId: f.owner.id, request }))
  assert.equal(f.db.prepare('SELECT status FROM trip WHERE id=?').get(trip.id).status, 'running')
  assert.equal(f.db.prepare('SELECT count(*) n FROM message').get().n, 0)
  assert.equal(f.row().consumed_trip_id, null)
  assert.equal(f.db.isTransaction, false)
})

test('A4 generation failure leaves material available to a later real trip, not falsely consumed', async t => {
  const f = fixture(t); const material = await f.material(), first = f.pending(), request = f.req()
  const discovery = await createTripExecutor(f.db, { now: f.now, provider: f.source }).owner({ action: 'resume', tripId: first.id, dogId: f.owner.id, request, retryDiscovery: true })
  assert.equal(discovery.status, 'complete')
  const ports = createB5ReturnPorts(f.db, { compose() { throw new Error('controlled generation failure') } })
  const result = await createTripReturn(f.db, { ...ports, now: f.now, generationTimeoutMs: 1000 }).owner({ tripId: first.id, dogId: f.owner.id, request })
  assert.equal(result.status, 'generation-failed')
  assert.equal(result.trip.status, 'failed')
  assert.equal(f.row().consumed_trip_id, null)
  assert.equal(f.use().message_id, null)
  f.advanceTime(24 * 3600_000)
  const second = f.pending(), queries = []
  const resumed = await createTripAdvanceHandler(f.db, { now: f.now, provider: async (query, count) => { queries.push(query); return f.source(query, count) } })(f.req(), second.id)
  assert.equal(resumed.status, 200)
  assert.equal((await resumed.json()).trip.status, 'done')
  assert.deepEqual(queries, [material.text])
  assert.equal(f.row().consumed_trip_id, second.id)
  assert.equal(f.db.prepare('SELECT consumed_at FROM trip_reply_material WHERE trip_id=?').get(first.id).consumed_at, null)
})

test('A4 advance boundary rejects client material choice and foreign owner before search', async t => {
  const f = fixture(t); await f.material(); const trip = f.pending(); let calls = 0
  const handler = createTripAdvanceHandler(f.db, { now: f.now, provider: async (...args) => { calls++; return f.source(...args) } })
  assert.equal((await handler(f.req(f.owner, { materialId: f.row().id }), trip.id)).status, 409)
  assert.equal((await handler(f.req(f.other), trip.id)).status, 404)
  assert.equal(calls, 0)
  assert.equal(f.db.prepare('SELECT count(*) n FROM trip_reply_material').get().n, 0)
})

test('A4 default schema8 actual advance remains usable without material storage', async t => {
  const f = fixture(t, migrations), trip = f.pending()
  const response = await createTripAdvanceHandler(f.db, { now: f.now, provider: f.source })(f.req(), trip.id)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).trip.status, 'done')
  assert.equal(f.db.prepare('PRAGMA user_version').get().user_version, 8)
  assert.equal(f.db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='trip_reply_material'").get().n, 0)
})
