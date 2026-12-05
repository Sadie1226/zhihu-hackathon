import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'
import { mailboxDatabase, ownedDog, insertDog, insertExchange } from './helpers/mailbox-fixtures.mjs'
import { encounterMigrations } from '../lib/db/migrations-encounter.ts'
import { autonomyMigrations } from '../lib/db/migrations-autonomy.ts'
import { createTripEncounter } from '../lib/social/encounter.ts'
import { createTripService } from '../lib/trips/service.ts'

const at = '2026-12-05T01:00:00.000Z'
function fixture(t) {
  const { db, path } = mailboxDatabase(t, encounterMigrations)
  const a = ownedDog(db, 'actor')
  const service = createTripService(db, { now: () => new Date(at) })
  const trip = service.createAndStart(a.id, a.sessionId, 'auto')
  const authorizeOwner = (dogId, ownerId) => {
    assert.equal(dogId, a.id); assert.equal(ownerId, a.sessionId)
  }
  const create = options => createTripEncounter(db, { now: () => new Date(at), authorizeOwner, ...options })
  const run = options => create(options)(trip.id, a.id, a.sessionId)
  return { db, path, a, trip, service, run, create }
}

test('natural two-owner choice writes one real outgoing greeting and next-departure delivery', t => {
  const f = fixture(t), b = ownedDog(f.db, 'peer')
  assert.equal(f.db.prepare('SELECT count(*) n FROM trip WHERE dog_id=?').get(b.id).n, 0)
  const result = f.run({ random: () => 0 })
  assert.equal(result.status, 'met'); assert.equal(result.peerDogId, b.id)
  assert.equal(f.db.prepare('SELECT count(*) n FROM relation').get().n, 1)
  const exchange = f.db.prepare('SELECT * FROM exchange').get()
  assert.equal(exchange.from_dog, f.a.id); assert.equal(exchange.to_dog, b.id)
  assert.equal(exchange.kind, 'greeting'); assert.equal(exchange.delivered_at, null)
  assert.equal(JSON.parse(exchange.payload).weather, null)
  assert.equal(f.db.prepare('SELECT count(*) n FROM exchange WHERE from_dog=?').get(b.id).n, 0)
  f.service.createAndStart(b.id, b.sessionId, 'auto')
  assert.equal(f.db.prepare('SELECT delivered_at FROM exchange').get().delivered_at, at)
})

test('durable replay never redraws a peer, bumps met_count or resends after reopen', t => {
  const f = fixture(t); ownedDog(f.db, 'peer_b'); ownedDog(f.db, 'peer_c')
  const first = f.run({ random: () => 0 })
  const replay = f.run({ random() { throw new Error('must not redraw') } })
  assert.equal(replay.peerDogId, first.peerDogId); assert.equal(replay.replayed, true)
  assert.equal(f.db.prepare('SELECT met_count FROM relation').get().met_count, 1)
  assert.equal(f.db.prepare('SELECT count(*) n FROM exchange').get().n, 1)
  const reopened = new DatabaseSync(f.path)
  try {
    const handler = createTripEncounter(reopened, { authorizeOwner() {}, random() { throw new Error('must not redraw after reopen') } })
    const read = handler(f.trip.id, f.a.id, f.a.sessionId)
    assert.equal(read.peerDogId, first.peerDogId); assert.equal(read.replayed, true)
  } finally { reopened.close() }
})

test('no partner is a durable empty outcome, not a later second selection', t => {
  const f = fixture(t)
  assert.equal(f.run().status, 'empty')
  ownedDog(f.db, 'new_peer')
  const replay = f.run()
  assert.equal(replay.status, 'empty'); assert.equal(replay.replayed, true)
  assert.equal(f.db.prepare('SELECT count(*) n FROM relation').get().n, 0)
})

test('same owner, self, orphan owner and foreign identity namespaces are excluded', t => {
  const f = fixture(t)
  // The schema enforces one dog per bound owner; a legacy unbound dog may share session.
  insertDog(f.db, 'legacy_same_session', 'legacy_session')
  assert.throws(() => f.db.prepare('UPDATE dog SET session_id=? WHERE id=?').run(f.a.sessionId, 'legacy_same_session'))
  const foreign = ownedDog(f.db, 'foreign_peer')
  f.db.prepare("UPDATE owner SET namespace='development',provider='development' WHERE id=?").run(foreign.sessionId)
  assert.equal(f.run().status, 'empty')
})

test('real eligible owners precede sample fallback and shared tags select within the bucket', t => {
  const f = fixture(t)
  insertDog(f.db, 'sample', 'seed', 1)
  const other = ownedDog(f.db, 'other'), preferred = ownedDog(f.db, 'preferred')
  f.db.prepare('UPDATE dog SET personality_tags=? WHERE id=?').run('["恋家","看人","婉转"]', other.id)
  assert.equal(f.run({ random: () => 0 }).peerDogId, preferred.id)
})

test('unexchanged peer precedes a familiar peer even when only familiar has shared tags', t => {
  const f = fixture(t), familiar = ownedDog(f.db, 'familiar'), fresh = ownedDog(f.db, 'fresh')
  f.db.prepare('UPDATE dog SET personality_tags=? WHERE id=?').run('["恋家","看人","婉转"]', fresh.id)
  insertExchange(f.db, 'old_exchange', f.a.id, familiar.id, 1)
  assert.equal(f.run({ random: () => 0.99 }).peerDogId, fresh.id)
})

test('without shared tags the entire remaining pool is randomly sampled', t => {
  const f = fixture(t), b = ownedDog(f.db, 'peer_b'), c = ownedDog(f.db, 'peer_c')
  for (const id of [b.id, c.id]) f.db.prepare('UPDATE dog SET personality_tags=? WHERE id=?').run('["恋家","看人","婉转"]', id)
  assert.equal(f.run({ random: () => 0.99 }).peerDogId, c.id)
})

test('sample fallback is marked by stored identity and never invents its owner response', t => {
  const f = fixture(t); insertDog(f.db, 'sample_peer', 'seed', 1)
  assert.equal(f.run().peerDogId, 'sample_peer')
  assert.equal(f.db.prepare('SELECT count(*) n FROM exchange WHERE from_dog=?').get('sample_peer').n, 0)
})

test('both relation and compatibility partner blocks exclude the pair', t => {
  for (const kind of ['relation', 'compatibility']) {
    const f = fixture(t), b = ownedDog(f.db, 'peer')
    const [lo, hi] = [f.a.id, b.id].sort()
    if (kind === 'relation') f.db.prepare(`INSERT INTO relation(id,dog_a,dog_b,first_met_at,last_met_at,met_count,is_blocked,blocked_at)
      VALUES(?,?,?,?,?,1,1,?)`).run('blocked', lo, hi, at, at, at)
    else {
      insertExchange(f.db, 'source', b.id, f.a.id, 1)
      f.db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(at, 'source')
      f.db.prepare('INSERT INTO partner_block(dog_a,dog_b,source_exchange_id,actor_dog_id,blocked_at) VALUES(?,?,?,?,?)')
        .run(lo, hi, 'source', f.a.id, at)
    }
    assert.equal(f.run().status, 'empty')
  }
})

test('blocked text affects the generated greeting for either dog without using private profile words', t => {
  const f = fixture(t), b = ownedDog(f.db, 'peer')
  f.db.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run('["路上","你好","在这里"]', b.id)
  assert.equal(f.run().status, 'empty')
  assert.equal(f.db.prepare('SELECT count(*) n FROM exchange').get().n, 0)
})

test('invalid random, revoked authorization and receipt-write failure roll back all social facts', t => {
  for (const kind of ['random', 'auth', 'write']) {
    const f = fixture(t); ownedDog(f.db, 'peer')
    if (kind === 'write') f.db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON trip_encounter BEGIN SELECT RAISE(ABORT,'injected'); END")
    const options = kind === 'random' ? { random: () => 1 } : kind === 'auth'
      ? { authorizeOwner() { throw new Error('revoked') } } : {}
    assert.throws(() => f.run(options))
    assert.equal(f.db.prepare('SELECT count(*) n FROM trip_encounter').get().n, 0)
    assert.equal(f.db.prepare('SELECT count(*) n FROM relation').get().n, 0)
    assert.equal(f.db.prepare('SELECT count(*) n FROM exchange').get().n, 0)
  }
})

test('selection is revalidated inside the same transaction when blocked during selection', t => {
  const f = fixture(t), b = ownedDog(f.db, 'peer'), [lo, hi] = [f.a.id, b.id].sort()
  assert.throws(() => f.run({ random() {
    f.db.prepare(`INSERT INTO relation(id,dog_a,dog_b,first_met_at,last_met_at,met_count,is_blocked,blocked_at)
      VALUES(?,?,?,?,?,1,1,?)`).run('block_race', lo, hi, at, at, at)
    return 0
  } }))
  assert.equal(f.db.prepare('SELECT count(*) n FROM trip_encounter').get().n, 0)
  assert.equal(f.db.prepare('SELECT count(*) n FROM exchange').get().n, 0)
})

test('terminal trips are not backfilled and older schema retains its previous behavior', t => {
  const f = fixture(t); ownedDog(f.db, 'peer')
  f.service.finish(f.trip.id, f.a.sessionId, 'failed')
  assert.equal(f.run().status, 'terminal')
  assert.equal(f.db.prepare('SELECT count(*) n FROM trip_encounter').get().n, 0)
  const { db } = mailboxDatabase(t, autonomyMigrations)
  assert.equal(createTripEncounter(db, { authorizeOwner() { throw new Error('must not access legacy scope') } })('unknown', 'dog', 'owner').status, 'unsupported')
})

test('trip ownership and pre-departure timestamps are rejected before any encounter write', t => {
  const f = fixture(t), b = ownedDog(f.db, 'peer')
  assert.throws(() => f.create({ authorizeOwner() {} })(f.trip.id, b.id, b.sessionId))
  assert.throws(() => f.run({ now: () => new Date('2026-12-05T00:00:00.000Z') }))
  assert.equal(f.db.prepare('SELECT count(*) n FROM trip_encounter').get().n, 0)
})

test('separate worker connections racing one trip commit one choice and one exchange', async t => {
  const f = fixture(t); ownedDog(f.db, 'peer_b'); ownedDog(f.db, 'peer_c')
  const workers = [0, 0.99].map(random => {
    const worker = new Worker(`
      const {parentPort,workerData}=require('node:worker_threads');
      (async()=>{
        const {DatabaseSync}=await import('node:sqlite');
        const {createTripEncounter}=await import(workerData.module);
        const db=new DatabaseSync(workerData.path); db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
        const run=createTripEncounter(db,{now:()=>new Date(workerData.at),random:()=>workerData.random,
          authorizeOwner(dog,owner){if(!db.prepare('SELECT 1 FROM dog WHERE id=? AND owner_id=?').get(dog,owner))throw Error('scope');}});
        parentPort.postMessage({ready:true}); await new Promise(r=>parentPort.once('message',r));
        const result=run(workerData.trip,workerData.dog,workerData.owner);
        parentPort.postMessage({result}); db.close();
      })().catch(error=>{parentPort.postMessage({error:error.message});process.exitCode=1})`,
    { eval: true, workerData: { module: pathToFileURL(process.cwd() + '/lib/social/encounter.ts').href,
      path: f.path, trip: f.trip.id, dog: f.a.id, owner: f.a.sessionId, random, at } })
    t.after(() => worker.terminate())
    return { worker, ready: once(worker, 'message'), exited: once(worker, 'exit') }
  })
  const ready = await Promise.all(workers.map(item => item.ready))
  assert.deepEqual(ready, [[{ ready: true }], [{ ready: true }]])
  const messages = workers.map(item => once(item.worker, 'message'))
  for (const { worker } of workers) worker.postMessage('go')
  const replies = (await Promise.all(messages)).map(([message]) => message)
  for (const response of replies) { assert.equal(response.error, undefined); assert.equal(response.result.status, 'met') }
  assert.equal(replies[0].result.peerDogId, replies[1].result.peerDogId)
  assert.equal(replies.filter(reply => reply.result.replayed).length, 1)
  assert.equal(f.db.prepare('SELECT count(*) n FROM trip_encounter').get().n, 1)
  assert.equal(f.db.prepare('SELECT count(*) n FROM exchange').get().n, 1)
  assert.equal(f.db.prepare('SELECT met_count FROM relation').get().met_count, 1)
  for (const item of workers) assert.deepEqual(await item.exited, [0])
})
