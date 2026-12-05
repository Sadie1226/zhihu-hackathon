import assert from 'node:assert/strict'
import test from 'node:test'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import { programGiftMigrations } from '../lib/db/migrations-program-gifts.ts'
import { createTripExecutor } from '../lib/trips/executor.ts'
import { createTripService } from '../lib/trips/service.ts'
import { readCloseoutInbox, readCloseoutOutbox, readPrivateReply } from '../lib/closeout/read.ts'
import { markExchangeRead } from '../lib/mailbox/service.ts'
import { deriveSnapshot } from '../lib/social/snapshot-derive.ts'
import { receivedGifts, sourceNote } from '../components/e7/journal-model.ts'

// Fixtures establish identities only. All source, encounter and gift rows come from executor.
test('producer gift topics hide the same historical exchange across inbox/outbox/unread/journal/read/reply', async t => {
  const { db } = mailboxDatabase(t, programGiftMigrations)
  const a = ownedDog(db, 'visibility-sender'), b = ownedDog(db, 'visibility-recipient')
  let time = Date.parse('2026-12-05T01:00:00.000Z')
  const now = () => new Date(time)
  const request = actor => new Request('https://local.test/', { headers: { cookie: actor.cookie } })
  const service = createTripService(db, { now })
  const executor = createTripExecutor(db, { now, provider: async () => ({ ok: true, httpStatus: 200,
    fetchedAt: now().toISOString(), items: [1,2,3].map(i => ({ title: '测试阅读'+i, excerpt: null,
      sourceUrl: 'https://www.zhihu.com/question/'+(9100+i), sourceMode: 'live', authorityLevel: null, voteUpCount: null })) }) })
  let gift
  for (let n=0; n<24 && !gift; n++) {
    time += 86400000
    if (n===0) service.create(b.id,b.sessionId,'auto')
    const result = await executor.owner({ action: 'create', dogId:a.id, request:request(a) })
    gift = db.prepare("SELECT * FROM exchange WHERE kind='gift' AND from_dog=?").get(a.id)
    service.finish(result.trip.id,a.sessionId,'failed')
  }
  assert.ok(gift, 'normal producer eventually obtains an eligible object')
  const before = readCloseoutInbox(db, request(b), b.id)
  const sealed = before.exchanges.find(item=>item.id===gift.id)
  assert.equal(sealed.visibility,'sealed')
  assert.equal('payload' in sealed,false)
  const pending = db.prepare("SELECT id FROM trip WHERE dog_id=? AND status='pending'").get(b.id)
  service.start(pending.id,b.sessionId)
  const visible = readCloseoutInbox(db,request(b),b.id)
  const arrived = visible.exchanges.find(item=>item.id===gift.id)
  assert.equal(receivedGifts(visible.exchanges,b.id)[0].id,gift.id)
  assert.equal(sourceNote({exchange:arrived,direction:'in'}),'来自旅途记录')
  const original = db.prepare('SELECT * FROM exchange WHERE id=?').get(gift.id)
  const name=JSON.parse(gift.payload).giftName
  for (const actor of [a,b]) {
   for (const topic of [name,'程序虚拟旅途']) {
    db.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run(JSON.stringify([topic]),actor.id)
    const inbox=readCloseoutInbox(db,request(b),b.id)
    assert.equal(inbox.exchanges.some(item=>item.id===gift.id),false)
    assert.equal(readCloseoutOutbox(db,request(a),a.id).exchanges.some(item=>item.id===gift.id),false)
    assert.equal(receivedGifts(inbox.exchanges,b.id).length,0)
    assert.equal(deriveSnapshot(db,a.id).body.waitingFor,null)
    assert.equal(inbox.unread.unread, visible.unread.unread-1)
    assert.throws(()=>markExchangeRead(db,gift.id,b.sessionId), /这条记录不在这里/)
    assert.throws(()=>readPrivateReply(db,request(b),{kind:'exchange',id:gift.id}), /这条记录不在这里/)
    assert.deepEqual(db.prepare('SELECT * FROM exchange WHERE id=?').get(gift.id),original,'history immutable')
    db.prepare("UPDATE dog SET blocked_topics='[]' WHERE id=?").run(actor.id)
   }
  }
})
