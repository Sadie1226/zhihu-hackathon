import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ReadableStream } from 'node:stream/web'
import { TextEncoder } from 'node:util'
import { mailboxDatabase, ownedDog, insertExchange, createdAt } from './helpers/mailbox-fixtures.mjs'
import { closeoutMigrations } from '../lib/db/migrations-closeout.ts'
import { createSqliteStore } from '../lib/social/sqlite-store.ts'
import { blockPartner } from '../lib/social/relations.ts'
import { createPartnerBlockHandler } from '../lib/social/block-http.ts'
import { sendCoOwnerMessage } from '../lib/social/gift.ts'
import { handleCloseoutReply } from '../lib/closeout/reply-submit.ts'
import { revokeSession } from '../lib/auth/session.ts'
import { recordExchange } from '../lib/social/meet.ts'

function fixture(t) {
  const { db } = mailboxDatabase(t, closeoutMigrations)
  const a = ownedDog(db, 'a'), b = ownedDog(db, 'b'), c = ownedDog(db, 'c')
  insertExchange(db, 'incoming', b.id, a.id, 1)
  db.prepare('UPDATE exchange SET delivered_at=?').run(createdAt)
  const req = (cookie, text = '收到了', source = 'incoming') => new Request('http://localhost/api/replies', {
    method: 'POST', headers: { cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ exchangeId: source, text }),
  })
  const block = () => blockPartner(db, { request: new Request('http://localhost/block', { headers: { cookie: a.cookie } }),
    dogId: a.id, exchangeId: 'incoming' })
  return { db, a, b, c, req, block }
}

test('A04 compatibility block joins all SocialStore matching/sending guards, without inventing a relation', t => {
  const { db, a, b, c, block } = fixture(t)
  block()
  const store = createSqliteStore(db)
  assert.equal(store.isBlocked(a.id, b.id), true)
  assert.equal(store.isBlocked(b.id, a.id), true)
  assert.equal(store.isBlocked(a.id, c.id), false)
  assert.equal(db.prepare('SELECT count(*) n FROM relation').get().n, 0)
  assert.throws(() => sendCoOwnerMessage({ store, fromDog: a.id, toDog: b.id,
    message: '不能寄出', fromOwnerOf: a.id, idempotencyKey: 'blocked-send' }), e => e.code === 'BLOCKED_RELATION')
})

test('A04 reply first/duplicate keeps original raw reply/time, and both are denied after block', async t => {
  const { db, a, req, block } = fixture(t)
  const first = await handleCloseoutReply(req(a.cookie), db)
  assert.equal(first.status, 200)
  const saved = (await first.json()).reply
  const duplicate = await handleCloseoutReply(req(a.cookie, '不得覆盖原文'), db)
  assert.equal(duplicate.status, 200)
  assert.deepEqual((await duplicate.json()).reply, saved)
  const before = db.prepare('SELECT * FROM reply').get()
  block()
  assert.equal((await handleCloseoutReply(req(a.cookie), db)).status, 404)
  assert.deepEqual(db.prepare('SELECT * FROM reply').get(), before)
  assert.equal(db.isTransaction, false)
})

test('A04 reply source guard rejects third caller, pending source and source changed during body', async t => {
  const { db, a, c, req } = fixture(t)
  assert.equal((await handleCloseoutReply(req(c.cookie), db)).status, 404)
  db.prepare('UPDATE exchange SET delivered_at=NULL').run()
  assert.equal((await handleCloseoutReply(req(a.cookie), db)).status, 404)
  db.prepare('UPDATE exchange SET delivered_at=?').run(createdAt)
  const changed = req(a.cookie)
  changed.json = async () => {
    db.prepare('UPDATE exchange SET to_dog=?').run(c.id)
    return { exchangeId: 'incoming', text: '无权写' }
  }
  assert.equal((await handleCloseoutReply(changed, db)).status, 404)
  assert.equal(db.prepare('SELECT count(*) n FROM reply').get().n, 0)
})

test('A04 blocked source during streamed body is denied at original writer transaction', async t => {
  const { db, a, block } = fixture(t)
  let release
  const stream = new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode('{'))
    release = () => { controller.enqueue(new TextEncoder().encode('"exchangeId":"incoming","text":"谢谢"}')); controller.close() }
  } })
  const request = new Request('http://localhost/api/replies', { method: 'POST',
    headers: { cookie: a.cookie, 'Content-Type': 'application/json' }, body: stream, duplex: 'half' })
  const pending = handleCloseoutReply(request, db)
  block()
  release()
  assert.equal((await pending).status, 404)
  assert.equal(db.prepare('SELECT count(*) n FROM reply').get().n, 0)
})

test('A04 body-time session revocation rejects reply with no mutation', async t => {
  const { db, a, req } = fixture(t)
  const request = req(a.cookie)
  request.json = async () => { revokeSession(request, db); return { exchangeId: 'incoming', text: '谢谢' } }
  assert.equal((await handleCloseoutReply(request, db)).status, 404)
  assert.equal(db.prepare('SELECT count(*) n FROM reply').get().n, 0)
  assert.equal(db.isTransaction, false)
})

test('A04 actual database reply insert failure returns retriable503, never success', async t => {
  const { db, a, req } = fixture(t)
  db.exec("CREATE TEMP TRIGGER reply_failure BEFORE INSERT ON reply BEGIN SELECT RAISE(ABORT,'write failure'); END")
  const result = await handleCloseoutReply(req(a.cookie), db)
  assert.equal(result.status, 503)
  assert.equal((await result.json()).retriable, true)
  assert.equal(db.isTransaction, false)
  assert.equal(db.prepare('SELECT count(*) n FROM reply').get().n, 0)
})

test('A04 actual handler + real D service returns persistent receipt and idempotent original timestamp', async t => {
  const { db, a } = fixture(t)
  const handler = createPartnerBlockHandler(blockPartner)
  const request = () => new Request('http://localhost/api/dogs/a/block', { method: 'POST',
    headers: { cookie: a.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ exchangeId: 'incoming' }) })
  const first = await handler(request(), a.id, db)
  assert.equal(first.status, 200)
  const body = await first.json()
  const second = await handler(request(), a.id, db)
  assert.deepEqual(await second.json(), body)
  assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 1)
})

for (const storage of ['relation', 'compatibility']) {
  test(`A04 standalone exchange writer rejects first and duplicate after ${storage} block`, t => {
    const { db, a, b, block } = fixture(t)
    if (storage === 'relation') db.prepare(`INSERT INTO relation
      (id,dog_a,dog_b,first_met_at,last_met_at,met_count,is_blocked,blocked_at)
      VALUES('real','a','b',?,?,1,0,NULL)`).run(createdAt, createdAt)
    const store = createSqliteStore(db)
    const draft = { fromDog: a.id, toDog: b.id, kind: 'greeting',
      payload: { kind: 'greeting', line: '未屏蔽正例', weather: null } }
    const normal = recordExchange(store, draft, { idempotencyKey: 'normal-before-block' })
    assert.equal(normal.inserted, true)
    block()
    const before = db.prepare('SELECT * FROM exchange ORDER BY id').all()
    for (const key of ['new-after-block', 'normal-before-block']) {
      assert.throws(() => recordExchange(store, draft, { idempotencyKey: key }), e => e.code === 'BLOCKED_RELATION')
    }
    assert.deepEqual(db.prepare('SELECT * FROM exchange ORDER BY id').all(), before)
    assert.equal(db.isTransaction, false)
  })
}
