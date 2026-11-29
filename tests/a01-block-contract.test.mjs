import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { mailboxDatabase, ownedDog, insertExchange, createdAt } from './helpers/mailbox-fixtures.mjs'
import { fixtureSession } from './helpers/owner-session.mjs'
import { migrations } from '../lib/db/migrations.ts'
import { closeoutMigrations } from '../lib/db/migrations-closeout.ts'
import { initializeDatabase, openDatabase } from '../lib/db/bootstrap.ts'
import { handleExchangeSend } from '../lib/social/send-endpoint.ts'
import { createTripService } from '../lib/trips/service.ts'
import { revokeSession } from '../lib/auth/session.ts'
import { authorizePartnerBlockInTransaction, preparePartnerBlock, readPartnerBlock } from '../lib/social/block-contract.ts'
import { createPartnerBlockHandler } from '../lib/social/block-http.ts'
import { arrivedExample, sealedExample, blockExample } from '../contracts/closeout-examples.ts'

const url = 'http://localhost/api/dogs/dog_owned/block'
const request = (cookie, body = { exchangeId: 'ex_source' }) => new Request(url, {
  method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})

function setup(t, versions = closeoutMigrations, withRelation = false) {
  const { db, path } = mailboxDatabase(t, versions)
  const owner = ownedDog(db, 'dog_owned')
  const peer = ownedDog(db, 'dog_peer')
  insertExchange(db, 'ex_source', peer.id, owner.id, 1)
  db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(createdAt, 'ex_source')
  if (withRelation) db.prepare(`INSERT INTO relation
    (id,dog_a,dog_b,first_met_at,last_met_at,met_count,is_blocked,blocked_at)
    VALUES('rel_real','dog_owned','dog_peer',?,?,2,0,NULL)`).run(createdAt, createdAt)
  const req = request(owner.cookie)
  const input = { request: req, dogId: owner.id, exchangeId: 'ex_source' }
  return { db, path, owner, peer, req, input }
}

function inTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try { return fn() } finally { db.exec('ROLLBACK') }
}

test('A01: real POST send and normal departure can create an arrived exchange without any relation', async t => {
  const { db } = mailboxDatabase(t)
  const sender = ownedDog(db, 'sender')
  const receiver = ownedDog(db, 'receiver')
  const sent = await handleExchangeSend(new Request('http://localhost/api/exchanges', {
    method: 'POST', headers: { cookie: sender.cookie, 'Content-Type': 'application/json', 'Idempotency-Key': 'a01-real-send' },
    body: JSON.stringify({ fromDog: sender.id, toDog: receiver.id, kind: 'co_owner_message',
      payload: { kind: 'co_owner_message', message: '真实寄件链测试', fromOwnerOf: sender.id } }),
  }), () => db)
  assert.equal(sent.status, 200)
  const service = createTripService(db)
  service.start(service.create(receiver.id, receiver.sessionId, 'auto').id, receiver.sessionId)
  assert.equal(db.prepare('SELECT count(*) n FROM relation').get().n, 0)
  assert.ok(db.prepare('SELECT delivered_at FROM exchange').get().delivered_at)
})

test('A01: default migration remains 8; explicit candidate is 11 with exact v9/v10 ancestors', t => {
  const { db, path } = mailboxDatabase(t)
  assert.equal(migrations.at(-1).version, 8)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 8)
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='partner_block'").get(), undefined)
  initializeDatabase(db, undefined, closeoutMigrations)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 11)
  const previous = db.prepare('SELECT count(*) n FROM partner_block').get().n
  initializeDatabase(db, undefined, closeoutMigrations)
  assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, previous)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.throws(() => openDatabase(path), /newer than this application/)
})

test('A01: missing relation selects compatibility storage without manufacturing an encounter', t => {
  const { db, input } = setup(t)
  const attempt = preparePartnerBlock(db, input)
  const allowed = inTransaction(db, () => authorizePartnerBlockInTransaction(db, attempt))
  assert.equal(allowed.storage, 'compatibility')
  assert.equal(allowed.partnerDogId, 'dog_peer')
  assert.equal(allowed.existing, null)
  assert.equal(db.prepare('SELECT count(*) n FROM relation').get().n, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 0, 'authorization is not a writer')
})

test('A01: existing relation works in schema8 and retains encounter facts', t => {
  const { db, input } = setup(t, migrations, true)
  const before = db.prepare('SELECT * FROM relation').get()
  const allowed = inTransaction(db, () => authorizePartnerBlockInTransaction(db, preparePartnerBlock(db, input)))
  assert.equal(allowed.storage, 'relation')
  assert.deepEqual(db.prepare('SELECT * FROM relation').get(), before)
})

test('A01: missing relation on old8 reports capability conflict rather than creating fake history', t => {
  const { db, input } = setup(t, migrations)
  assert.throws(() => inTransaction(db, () => authorizePartnerBlockInTransaction(db, preparePartnerBlock(db, input))),
    error => error.code === 'CONFLICT')
  assert.equal(db.prepare('SELECT count(*) n FROM relation').get().n, 0)
})

test('A01: source authorization requires a real arrived incoming exchange and owned non-sample actor', t => {
  const { db, input, peer } = setup(t)
  const foreign = { ...input, request: request(peer.cookie) }
  assert.throws(() => inTransaction(db, () => authorizePartnerBlockInTransaction(db, preparePartnerBlock(db, foreign))),
    error => error.code === 'NOT_FOUND')
  db.prepare('UPDATE exchange SET delivered_at=NULL').run()
  assert.throws(() => inTransaction(db, () => authorizePartnerBlockInTransaction(db, preparePartnerBlock(db, input))),
    error => error.code === 'NOT_FOUND')
  db.prepare('UPDATE exchange SET delivered_at=?').run(createdAt)
  // The owner schema itself forbids turning a real owner's dog into a sample.
  assert.throws(() => db.prepare('UPDATE dog SET is_sample=1 WHERE id=?').run(input.dogId), /invalid owner association/)
})

test('A01: source lookup under lock rejects owner/source changes and self blocking', t => {
  const { db, input } = setup(t)
  const third = ownedDog(db, 'dog_third')
  const attempt = preparePartnerBlock(db, input)
  db.prepare('UPDATE exchange SET from_dog=?').run(third.id)
  assert.throws(() => inTransaction(db, () => authorizePartnerBlockInTransaction(db, attempt)), error => error.code === 'NOT_FOUND')
  db.prepare('UPDATE exchange SET from_dog=?').run('dog_peer')
  db.prepare('UPDATE exchange SET to_dog=?').run(third.id)
  assert.throws(() => inTransaction(db, () => authorizePartnerBlockInTransaction(db, attempt)), error => error.code === 'NOT_FOUND')
  assert.throws(() => db.prepare('UPDATE exchange SET to_dog=?,from_dog=?').run(input.dogId, input.dogId), /CHECK constraint failed/)
})

test('A01: original request revocation and same-owner token replacement reject before replay', t => {
  const { db, input, req } = setup(t)
  const original = preparePartnerBlock(db, input)
  const originalCookie = req.headers.get('cookie')
  assert.throws(() => authorizePartnerBlockInTransaction(db, original), /requires a transaction/)
  const token = fixtureSession(db)
  // Use a newly issued session on the same owner: tokenHash must still match the initial attempt.
  const oldOwner = original.initialAuth.ownerId
  const newAuthToken = token.setCookie.split(';')[0].split('=')[1]
  const hash = createHash('sha256').update(newAuthToken).digest('hex')
  db.prepare('UPDATE owner_session SET owner_id=? WHERE token_hash=?').run(oldOwner, hash)
  req.headers.set('cookie', token.setCookie.split(';')[0])
  assert.throws(() => inTransaction(db, () => authorizePartnerBlockInTransaction(db, original)), error => error.code === 'NOT_FOUND')
  req.headers.set('cookie', originalCookie)
  revokeSession(req, db)
  assert.throws(() => inTransaction(db, () => authorizePartnerBlockInTransaction(db, original)), error => error.code === 'NOT_FOUND')
  const fresh = request(originalCookie)
  assert.throws(() => preparePartnerBlock(db, { ...input, request: fresh }), error => error.code === 'NOT_FOUND')
})

test('A01: compatibility receipt is bidirectional, survives another connection, and does not change source history', t => {
  const { db, path, input } = setup(t)
  const before = db.prepare('SELECT * FROM exchange').get()
  const at = '2026-11-29T03:00:00.000Z'
  // Fixture for the future D writer: this test does not claim that writer exists.
  db.prepare(`INSERT INTO partner_block VALUES('dog_owned','dog_peer','ex_source','dog_owned',?)`).run(at)
  const reader = new DatabaseSync(path)
  try {
    assert.deepEqual(readPartnerBlock(reader, 'dog_peer', 'dog_owned'), { blockedAt: at })
  } finally { reader.close() }
  const allowed = inTransaction(db, () => authorizePartnerBlockInTransaction(db, preparePartnerBlock(db, input)))
  assert.equal(allowed.existing.blockedAt, at)
  assert.deepEqual(db.prepare('SELECT * FROM exchange').get(), before)
  assert.equal(db.prepare('SELECT count(*) n FROM relation').get().n, 0)
})

test('A01: first compatibility receipt wins when a real relation is later present', t => {
  const { db } = setup(t, closeoutMigrations, true)
  const first = '2026-11-29T01:00:00.000Z'
  db.prepare(`INSERT INTO partner_block VALUES('dog_owned','dog_peer','ex_source','dog_owned',?)`).run(first)
  db.prepare('UPDATE relation SET is_blocked=1,blocked_at=?').run('2026-11-29T04:00:00.000Z')
  assert.equal(readPartnerBlock(db, 'dog_owned', 'dog_peer').blockedAt, first)
})

test('A01: compatibility schema rejects self/foreign/pending sources and fabricated pairs', t => {
  const { db } = setup(t)
  const ins = db.prepare('INSERT INTO partner_block VALUES(?,?,?,?,?)')
  assert.throws(() => ins.run('dog_owned', 'dog_owned', 'ex_source', 'dog_owned', createdAt))
  assert.throws(() => ins.run('dog_owned', 'dog_peer', 'ex_source', 'dog_peer', createdAt))
  db.prepare('UPDATE exchange SET delivered_at=NULL').run()
  assert.throws(() => ins.run('dog_owned', 'dog_peer', 'ex_source', 'dog_owned', createdAt))
  assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 0)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('A01: inconsistent capability fails closed instead of hiding a missing block table', t => {
  const { db } = setup(t)
  db.exec('DROP TABLE partner_block')
  assert.throws(() => readPartnerBlock(db, 'dog_owned', 'dog_peer'), /capability mismatch/)
})

test('A01: sealed example excludes all payload and private content; arrived contract remains distinct', () => {
  assert.equal(sealedExample.visibility, 'sealed')
  assert.equal(Object.hasOwn(sealedExample, 'payload'), false)
  assert.ok(!JSON.stringify(sealedExample).includes('示例纸船'))
  assert.equal(arrivedExample.visibility, 'arrived')
  assert.equal(arrivedExample.payload.kind, 'gift')
  assert.equal(blockExample.block.blocked, true)
})

test('A01: adapter maps malformed/foreign requests and storage errors; it has no built-in success stub', async t => {
  const { db, input, owner } = setup(t)
  let called = 0
  const handler = createPartnerBlockHandler(() => { called++; throw new Error('real disk failure') })
  assert.equal((await handler(request(owner.cookie, { exchangeId: 'ex_source', partnerDogId: 'forged' }), input.dogId, db)).status, 409)
  assert.equal(called, 0)
  const denied = request(owner.cookie)
  denied.headers.set('origin', 'https://foreign.invalid')
  assert.equal((await handler(denied, input.dogId, db)).status, 409)
  const failed = await handler(request(owner.cookie), input.dogId, db)
  assert.equal(failed.status, 503)
  assert.equal((await failed.json()).retriable, true)
  assert.equal(called, 1)
  assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 0)
})

test('A01: adapter rejects body-time revocation before invoking D service', async t => {
  const { db, req, input } = setup(t)
  let called = false
  req.json = async () => { revokeSession(req, db); return { exchangeId: 'ex_source' } }
  const handler = createPartnerBlockHandler(() => { called = true; throw new Error('must not run') })
  assert.equal((await handler(req, input.dogId, db)).status, 404)
  assert.equal(called, false)
})
