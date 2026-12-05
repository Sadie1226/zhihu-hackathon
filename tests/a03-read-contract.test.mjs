import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mailboxDatabase, ownedDog, insertExchange, createdAt } from './helpers/mailbox-fixtures.mjs'
import { closeoutMigrations } from '../lib/db/migrations-closeout.ts'
import { handleMailboxRequest } from '../lib/mailbox/http.ts'
import { markExchangeRead, readInbox } from '../lib/mailbox/service.ts'
import { readCloseoutInbox, readCloseoutOutbox, readPrivateReply, readCloseoutRelations,
  handlePrivateReplyRead, handleRelationsRead } from '../lib/closeout/read.ts'
import { blockPartner } from '../lib/social/relations.ts'
import { revokeSession } from '../lib/auth/session.ts'

const at = '2026-11-29T01:00:00.000Z'
const gift = { kind: 'gift', giftName: 'A03_PRIVATE_TITLE', note: 'A03_PRIVATE_BODY', imagePath: '/uploads/private-photo.png' }
const get = cookie => new Request('http://localhost/api/source', { headers: { cookie } })
function relation(db, a, b) {
  const [lo, hi] = [a, b].sort()
  db.prepare(`INSERT INTO relation(id,dog_a,dog_b,first_met_at,last_met_at,met_count,is_blocked,blocked_at)
    VALUES(?,?,?,?,?,2,0,NULL)`).run('rel_' + lo + hi, lo, hi, createdAt, at)
}
function arrived(db, id) { db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(at, id) }
function fixture(t, legacy = false) {
  const { db } = mailboxDatabase(t, legacy ? undefined : closeoutMigrations)
  const receiver = ownedDog(db, 'dog_receiver'), sender = ownedDog(db, 'dog_sender'), other = ownedDog(db, 'dog_other')
  insertExchange(db, 'pending', sender.id, receiver.id, 2, gift)
  insertExchange(db, 'arrived', sender.id, receiver.id, 1, gift)
  insertExchange(db, 'other', other.id, receiver.id, 1)
  arrived(db, 'arrived'); arrived(db, 'other')
  db.prepare('INSERT INTO invitation(id,dog_id,text,created_at) VALUES(?,?,?,?)')
    .run('invitation', receiver.id, 'own invitation', createdAt)
  return { db, receiver, sender, other, request: get(receiver.cookie) }
}
function reply(db, id, exchangeId, invitationId, photo = null) {
  db.prepare('INSERT INTO reply(id,exchange_id,invitation_id,text,photo_url,created_at) VALUES(?,?,?,?,?,?)')
    .run(id, exchangeId, invitationId, 'A03_RAW_REPLY', photo, at)
}
function rows(db) {
  return JSON.stringify({ exchange: db.prepare('SELECT * FROM exchange ORDER BY id').all(),
    reply: db.prepare('SELECT * FROM reply ORDER BY id').all(),
    relation: db.prepare('SELECT * FROM relation ORDER BY id').all() })
}

test('A03 schema11 HTTP inbox seals pending payload and counts all visible arrived unread', async t => {
  const { db, receiver, request } = fixture(t)
  const result = await handleMailboxRequest(request, { action: 'inbox', id: receiver.id }, () => db)
  assert.equal(result.status, 200)
  const data = await result.json()
  const pending = data.exchanges.find(x => x.id === 'pending')
  assert.equal(pending.visibility, 'sealed')
  assert.equal(Object.hasOwn(pending, 'payload'), false)
  assert.ok(!JSON.stringify(pending).includes('PRIVATE'))
  assert.ok(!JSON.stringify(pending).includes('/uploads/'))
  const arrivedRow = data.exchanges.find(x => x.id === 'arrived')
  assert.equal(arrivedRow.visibility, 'arrived')
  assert.equal(arrivedRow.payload.note, 'A03_PRIVATE_BODY')
  assert.equal(arrivedRow.payload.imagePath, '/api/exchanges/arrived/photo')
  assert.deepEqual(data.unread, { unread: 2, scope: 'all-visible-incoming' })
  const pendingOnly = readCloseoutInbox(db, request, receiver.id, 'onTheWay')
  assert.equal(pendingOnly.exchanges.length, 1)
  assert.equal(pendingOnly.unread.unread, 2, 'unread is not the current filter or current page')
})

test('A03 sealed payload is not parsed even when old private JSON is malformed', t => {
  const { db, receiver, request } = fixture(t)
  // Valid stored JSON may have a legacy unknown shape. It remains sealed without decoding it.
  db.prepare('UPDATE exchange SET payload=? WHERE id=?').run(JSON.stringify({ kind: 'gift', privateSecret: 'DO_NOT_EMIT' }), 'pending')
  const pending = readCloseoutInbox(db, request, receiver.id).exchanges.find(x => x.id === 'pending')
  assert.equal(pending.visibility, 'sealed')
  assert.equal(Object.hasOwn(pending, 'payload'), false)
})

test('A03 own outbox keeps original pending body with bound photo URL, never modifies source row', t => {
  const { db, sender } = fixture(t)
  const before = rows(db)
  const outbox = readCloseoutOutbox(db, get(sender.cookie), sender.id)
  const pending = outbox.exchanges.find(x => x.id === 'pending')
  assert.equal(pending.visibility, 'own-outgoing')
  assert.equal(pending.payload.note, gift.note)
  assert.equal(pending.payload.imagePath, '/api/exchanges/pending/photo')
  assert.equal(rows(db), before)
})

test('A03 new DTO is an opt-in11 HTTP projection; default8 old envelope remains compatible', async t => {
  const { db, receiver, request } = fixture(t, true)
  const result = await handleMailboxRequest(request, { action: 'inbox', id: receiver.id }, () => db)
  const actual = await result.json()
  assert.deepEqual(actual, readInbox(db, receiver.id, receiver.sessionId, 'all'))
  assert.equal(Object.hasOwn(actual, 'unread'), false)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 8)
})

test('A03 partner block hides in/out/pending/arrived and unread while preserving other peer and raw history', t => {
  const { db, receiver, sender, request } = fixture(t)
  const before = rows(db)
  blockPartner(db, { request, dogId: receiver.id, exchangeId: 'arrived' })
  const inbox = readCloseoutInbox(db, request, receiver.id)
  assert.deepEqual(inbox.exchanges.map(x => x.id), ['other'])
  assert.equal(inbox.unread.unread, 1)
  assert.equal(readCloseoutOutbox(db, get(sender.cookie), sender.id).exchanges.length, 0)
  assert.equal(rows(db), before)
  assert.equal(db.prepare('SELECT count(*) n FROM relation').get().n, 0, 'no fabricated relation')
})

test('A03 read marking retains first time but blocked sources cannot update read_at or return a duplicate', async t => {
  const { db, receiver, request } = fixture(t)
  const patch = () => new Request('http://localhost/api/read', { method: 'PATCH',
    headers: { cookie: receiver.cookie, 'Content-Type': 'application/json' }, body: '{}' })
  const initial = await handleMailboxRequest(patch(), { action: 'read', id: 'arrived' }, () => db)
  assert.equal(initial.status, 200)
  const first = (await initial.json()).exchange
  assert.equal(first.visibility, 'arrived')
  assert.equal(first.payload.imagePath, '/api/exchanges/arrived/photo')
  const duplicate = await handleMailboxRequest(patch(), { action: 'read', id: 'arrived' }, () => db)
  assert.equal((await duplicate.json()).exchange.readAt, first.readAt)
  blockPartner(db, { request, dogId: receiver.id, exchangeId: 'arrived' })
  assert.equal((await handleMailboxRequest(patch(), { action: 'read', id: 'arrived' }, () => db)).status, 404)
  assert.equal(db.prepare('SELECT read_at FROM exchange WHERE id=?').get('arrived').read_at, first.readAt)
  assert.throws(() => markExchangeRead(db, 'pending', receiver.sessionId), e => e.code === 'NOT_FOUND')
})

test('A03 exchange Reply participants read the same original row and a projected photo endpoint', t => {
  const { db, receiver, sender, other, request } = fixture(t)
  reply(db, 'reply_photo', 'arrived', null, 's_saved_photo.jpg')
  const before = rows(db)
  const source = { kind: 'exchange', id: 'arrived' }
  const a = readPrivateReply(db, request, source)
  const b = readPrivateReply(db, get(sender.cookie), source)
  assert.deepEqual(a, b)
  assert.equal(a.reply.text, 'A03_RAW_REPLY')
  assert.equal(a.reply.photoUrl, '/api/replies/reply_photo/photo')
  assert.equal(a.reply.createdAt, at)
  assert.throws(() => readPrivateReply(db, get(other.cookie), source), e => e.code === 'NOT_FOUND')
  assert.throws(() => readPrivateReply(db, request, { kind: 'exchange', id: 'pending' }), e => e.code === 'NOT_FOUND')
  assert.equal(rows(db), before)
  assert.equal(receiver.id, 'dog_receiver')
})

test('A03 invitation Reply belongs only to the dog owner; legitimate no-reply returns null', t => {
  const { db, sender, request } = fixture(t)
  const source = { kind: 'invitation', id: 'invitation' }
  assert.deepEqual(readPrivateReply(db, request, source), { source, reply: null })
  reply(db, 'own_reply', null, 'invitation')
  assert.equal(readPrivateReply(db, request, source).reply.id, 'own_reply')
  assert.throws(() => readPrivateReply(db, get(sender.cookie), source), e => e.code === 'NOT_FOUND')
})

test('A03 Reply read rejects revocation, blocked peers, wrong methods and query overrides without writes', t => {
  const { db, receiver, sender, request } = fixture(t)
  reply(db, 'reply_body', 'arrived', null)
  const source = { kind: 'exchange', id: 'arrived' }
  const before = rows(db)
  assert.equal(handlePrivateReplyRead(new Request('http://localhost/api?ownerId=x', { headers: { cookie: receiver.cookie } }), source, () => db).status, 404)
  assert.equal(handlePrivateReplyRead(new Request('http://localhost/api', { method: 'POST', headers: { cookie: receiver.cookie } }), source, () => db).status, 404)
  revokeSession(get(sender.cookie), db)
  assert.equal(handlePrivateReplyRead(get(sender.cookie), source, () => db).status, 404)
  blockPartner(db, { request, dogId: receiver.id, exchangeId: 'arrived' })
  assert.equal(handlePrivateReplyRead(request, source, () => db).status, 404)
  assert.equal(rows(db), before)
})

test('A03 relations use only public whitelist, current stored assembly, and no snapshot/private owner fields', t => {
  const { db, receiver, sender, other, request } = fixture(t)
  relation(db, receiver.id, sender.id); relation(db, receiver.id, other.id)
  const before = rows(db)
  const result = readCloseoutRelations(db, request, receiver.id)
  assert.equal(result.relations.length, 2)
  for (const value of result.relations) {
    assert.deepEqual(Object.keys(value).sort(), ['otherDog', 'relation', 'snapshot'])
    assert.deepEqual(Object.keys(value.otherDog).sort(), ['assembly', 'id', 'isSample', 'name'])
    assert.equal(value.snapshot, null)
    assert.equal(value.otherDog.assembly.cloth, 'S02-leaf-cape')
    assert.equal(value.relation.metCount, 2)
  }
  assert.ok(!JSON.stringify(result).includes('owner_'))
  assert.equal(rows(db), before)
  assert.equal(handleRelationsRead(get(sender.cookie), receiver.id, () => db).status, 404)
})

test('A03 relations honor both original relation blocking and compatibility ledger without removing encounter facts', t => {
  const { db, receiver, sender, other, request } = fixture(t)
  relation(db, receiver.id, sender.id); relation(db, receiver.id, other.id)
  db.prepare('UPDATE relation SET is_blocked=1,blocked_at=? WHERE dog_a=? AND dog_b=?')
    .run(at, ...[receiver.id, sender.id].sort())
  assert.deepEqual(readCloseoutRelations(db, request, receiver.id).relations.map(x => x.otherDog.id), [other.id])
  db.prepare('INSERT INTO partner_block(dog_a,dog_b,source_exchange_id,actor_dog_id,blocked_at) VALUES(?,?,?,?,?)')
    .run(...[receiver.id, other.id].sort(), 'other', receiver.id, at)
  assert.deepEqual(readCloseoutRelations(db, request, receiver.id), { relations: [] })
  assert.equal(db.prepare('SELECT count(*) n FROM relation').get().n, 2)
})

test('A03 malformed arrived payload fails closed instead of returning partial private data', async t => {
  const { db, receiver, request } = fixture(t)
  db.prepare('UPDATE exchange SET payload=? WHERE id=?').run(JSON.stringify({ kind: 'gift', bad: true }), 'arrived')
  const response = await handleMailboxRequest(request, { action: 'inbox', id: receiver.id }, () => db)
  assert.equal(response.status, 503)
  assert.equal((await response.json()).code, 'NETWORK')
})
