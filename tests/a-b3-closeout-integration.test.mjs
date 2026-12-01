import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mailboxDatabase, ownedDog, insertExchange, createdAt } from './helpers/mailbox-fixtures.mjs'
import { closeoutMigrations } from '../lib/db/migrations-closeout.ts'
import { b8Migrations } from '../lib/db/migrations-b8.ts'
import { migrations } from '../lib/db/migrations.ts'
import { resolveAuthContext, revokeSession } from '../lib/auth/session.ts'
import { handleCloseoutReply } from '../lib/closeout/reply-submit.ts'
import { submitReplyInTransaction } from '../lib/replies/submit.ts'
import { writeReplyInTransaction } from '../lib/replies/idempotency.ts'
import { materializeReplyInTransaction } from '../lib/replies/material-store.ts'
import { blockPartner } from '../lib/social/relations.ts'

function fixture(t, versions = closeoutMigrations) {
  const { db } = mailboxDatabase(t, versions)
  const owner = ownedDog(db, 'dog_a'), peer = ownedDog(db, 'dog_b'), outsider = ownedDog(db, 'dog_c')
  for (const id of ['arrived', 'another']) insertExchange(db, id, peer.id, owner.id, 1)
  db.prepare('UPDATE exchange SET delivered_at=?').run(createdAt)
  const request = (actor = owner, text = '我想看秋天的树', id = 'arrived') => new Request('http://localhost/api/replies', {
    method: 'POST', headers: { cookie: actor.cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ exchangeId: id, text }),
  })
  const block = () => blockPartner(db, { dogId: owner.id, exchangeId: 'arrived', request: request() })
  const snapshot = () => Object.fromEntries(['reply', 'reply_material', 'reply_material_processing'].map(table =>
    [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
  return { db, owner, peer, outsider, request, block, snapshot }
}

test('A+B schema11 adapter persists searchable material and duplicate retains original reply/material/ledger', async t => {
  const { db, owner, request, snapshot } = fixture(t)
  const first = await handleCloseoutReply(request(), db)
  assert.equal(first.status, 200)
  const saved = await first.json()
  assert.equal(saved.material.kind, 'created')
  assert.equal(saved.material.material.dogId, owner.id)
  assert.equal(saved.material.material.replyId, saved.reply.id)
  assert.equal(saved.material.material.category, '自然风景')
  const before = snapshot()
  const duplicate = await handleCloseoutReply(request(owner, '想看老城区的小店'), db)
  assert.equal(duplicate.status, 200)
  const result = await duplicate.json()
  assert.equal(result.duplicate, true)
  assert.equal(result.material.kind, 'replayed')
  assert.deepEqual(result.reply, saved.reply)
  assert.deepEqual(snapshot(), before)
  assert.equal(db.isTransaction, false)
})

test('A+B compatibility block denies first, duplicate and direct material helper without committed mutations', async t => {
  const { db, owner, request, block, snapshot } = fixture(t)
  const saved = await (await handleCloseoutReply(request(), db)).json()
  block()
  assert.equal(db.prepare('SELECT count(*) n FROM relation').get().n, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 1)
  const before = snapshot()
  assert.equal((await handleCloseoutReply(request(), db)).status, 404)
  assert.equal((await handleCloseoutReply(request(owner, '我想看海边', 'another'), db)).status, 404)
  const inputRequest = request()
  const result = submitReplyInTransaction(db, {
    request: inputRequest, source: { kind: 'exchange', id: 'another' },
    text: '我想看秋天的树', photoUrl: null, initialAuth: resolveAuthContext(inputRequest, db),
  })
  assert.deepEqual(result, { ok: false, code: 'NOT_FOUND' })
  db.exec('BEGIN IMMEDIATE')
  const helper = materializeReplyInTransaction(db, { request: request(), replyId: saved.reply.id })
  assert.deepEqual(helper, { kind: 'failed', reason: 'source-unavailable', ledger: 'unrecorded' })
  assert.deepEqual(snapshot(), before)
  db.exec('COMMIT')
  assert.deepEqual(snapshot(), before)
})

test('A+B wrong owner and revoked helper leave existing processing unchanged before and after COMMIT', async t => {
  const { db, owner, outsider, request, snapshot } = fixture(t)
  const saved = await (await handleCloseoutReply(request(), db)).json()
  const before = snapshot()
  assert.equal((await handleCloseoutReply(request(outsider), db)).status, 404)
  for (const actor of [outsider, owner]) {
    const req = request(actor)
    if (actor === owner) revokeSession(req, db)
    db.exec('BEGIN IMMEDIATE')
    assert.equal(materializeReplyInTransaction(db, { request: req, replyId: saved.reply.id }).kind, 'failed')
    assert.deepEqual(snapshot(), before)
    db.exec('COMMIT')
    assert.deepEqual(snapshot(), before)
  }
})

test('A+B revoked during body and throwing locked callback leave zero reply/material and no open transaction', async t => {
  const { db, owner, request, snapshot } = fixture(t)
  const before = snapshot()
  const req = request()
  req.json = async () => { revokeSession(req, db); return { exchangeId: 'arrived', text: '我想看秋天的树' } }
  assert.equal((await handleCloseoutReply(req, db)).status, 404)
  assert.deepEqual(snapshot(), before)
  const live = ownedDog(db, 'dog_d')
  insertExchange(db, 'live-source', owner.id, live.id, 1)
  db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(createdAt, 'live-source')
  const liveRequest = request(live)
  assert.throws(() => submitReplyInTransaction(db, { request: liveRequest,
    source: { kind: 'exchange', id: 'live-source' }, text: '我想看秋天的树', photoUrl: null,
    initialAuth: resolveAuthContext(liveRequest, db) }, { authorizeInTransaction() {
    assert.equal(db.isTransaction, true)
    throw new Error('locked-policy-denial')
  } }), /locked-policy-denial/)
  assert.equal(db.isTransaction, false)
  assert.deepEqual(snapshot(), before)
})

test('A+B schema11 real ledger INSERT failure preserves reply/material and retry repairs only missing ledger', async t => {
  const { db, request } = fixture(t)
  db.exec("CREATE TEMP TRIGGER ledger_failure BEFORE INSERT ON reply_material_processing BEGIN SELECT RAISE(ABORT,'ledger failure'); END")
  const response = await handleCloseoutReply(request(), db)
  assert.equal(response.status, 200)
  const first = await response.json()
  assert.equal(first.material.ledger, 'unrecorded')
  const rows = { reply: db.prepare('SELECT * FROM reply').get(), material: db.prepare('SELECT * FROM reply_material').get() }
  assert(rows.reply); assert(rows.material)
  assert.equal(db.prepare('SELECT count(*) n FROM reply_material_processing').get().n, 0)
  db.exec('DROP TRIGGER ledger_failure')
  const repaired = await (await handleCloseoutReply(request(), db)).json()
  assert.equal(repaired.duplicate, true)
  assert.equal(repaired.material.ledger, 'recorded')
  assert.deepEqual(db.prepare('SELECT * FROM reply').get(), rows.reply)
  assert.deepEqual(db.prepare('SELECT * FROM reply_material').get(), rows.material)
  const ledger = db.prepare('SELECT * FROM reply_material_processing').get()
  assert.equal(ledger.state, 'materialized')
  await handleCloseoutReply(request(), db)
  assert.deepEqual(db.prepare('SELECT * FROM reply_material_processing').get(), ledger)
})

test('A+B inner reply core never commits caller transaction; callback denial propagates before duplicate replay', t => {
  const { db } = fixture(t)
  const input = { source: { kind: 'exchange', id: 'arrived' }, text: '我想看秋天的树', photoUrl: null }
  db.exec('BEGIN IMMEDIATE')
  const first = writeReplyInTransaction(db, input)
  assert.equal(first.kind, 'created')
  assert.equal(db.isTransaction, true)
  let checked = 0
  assert.throws(() => writeReplyInTransaction(db, input, { authorizeInTransaction() {
    checked++; throw new Error('duplicate-denied')
  } }), /duplicate-denied/)
  assert.equal(checked, 1)
  assert.equal(db.isTransaction, true)
  db.exec('COMMIT')
  assert.equal(db.prepare('SELECT count(*) n FROM reply').get().n, 1)
})

for (const [label, versions, expectedMaterial] of [['default8', migrations, false], ['explicit10', b8Migrations, true]]) {
  test(`A+B ${label} reply core keeps capability-paired material response`, t => {
    const { db, request } = fixture(t, versions)
    const req = request()
    const result = submitReplyInTransaction(db, { request: req, source: { kind: 'exchange', id: 'arrived' },
      text: '我想看秋天的树', photoUrl: null, initialAuth: resolveAuthContext(req, db) })
    assert.equal(result.ok, true)
    assert.equal(Object.hasOwn(result, 'material'), expectedMaterial)
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, expectedMaterial ? 10 : 8)
  })
}
