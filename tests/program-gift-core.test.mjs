import assert from 'node:assert/strict'
import test from 'node:test'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import { programGiftMigrations } from '../lib/db/migrations-program-gifts.ts'
import { createTripService } from '../lib/trips/service.ts'
import { createProgramJourney } from '../lib/trips/program-items.ts'
import { createTripDiscoveryComposer } from '../lib/trips/composer.ts'
import { createTripEncounter } from '../lib/social/encounter.ts'
import { createSqliteStore } from '../lib/social/sqlite-store.ts'
import { sendCoOwnerMessage, sendGift } from '../lib/social/gift.ts'
import { handleExchangeSend } from '../lib/social/send-endpoint.ts'

const at = '2026-12-05T01:00:00.000Z', now=()=>new Date(at)
function setup(t) {
  const {db}=mailboxDatabase(t,programGiftMigrations)
  const peer=ownedDog(db,'peer')
  const service=createTripService(db,{now})
  const producer=createProgramJourney(db,{now,authorizeOwner(){}})
  const composer=createTripDiscoveryComposer(db,{now})
  let seq=0
  function acquired(want=true) {
    for(let i=0;i<80;i++) {
      const actor=ownedDog(db,'actor_'+ ++seq)
      const trip=service.createAndStart(actor.id,actor.sessionId,'auto')
      const facts=producer.observations(trip.id,actor.id,actor.sessionId)
      const fact=db.prepare('SELECT * FROM trip_program_journey WHERE trip_id=?').get(trip.id)
      if(Boolean(fact.item_id)!==want)continue
      // Natural matching chooses from actual registered owners, no relation/gift/source INSERT.
      createTripEncounter(db,{now,random:()=>0,authorizeOwner(){}})(trip.id,actor.id,actor.sessionId)
      const met=db.prepare('SELECT peer_dog_id FROM trip_encounter WHERE trip_id=?').get(trip.id)
      composer(trip.id,actor.sessionId,{observations:facts})
      return {actor,trip,met:met.peer_dog_id,facts}
    }
    throw Error('Program catalog sampling did not reach expected route')
  }
  return {db,peer,producer,service,acquired}
}

test('trusted virtual acquisition naturally sends one sealed gift and stable source/peer on retry',t=>{
  const f=setup(t),{db,producer}=f,{actor,trip,met,facts}=f.acquired()
  const result=producer.settle(trip.id,actor.id,actor.sessionId)
  assert.equal(result.outcome,'sent')
  const exchange=db.prepare('SELECT * FROM exchange WHERE id=?').get(result.exchange_id)
  assert.equal(exchange.to_dog,met)
  assert.equal(exchange.delivered_at,null)
  assert.equal(exchange.read_at,null)
  assert.equal(exchange.replied_at,null)
  const payload=JSON.parse(exchange.payload)
  const source=db.prepare('SELECT * FROM find WHERE id=?').get(payload.sourceFindId)
  assert.equal(source.trip_id,trip.id);assert.equal(source.title,facts[0].title)
  assert.equal(source.source_mode,null);assert.equal(payload.imagePath,null)
  assert.match(source.title,/程序虚拟旅途/)
  assert.equal(producer.settle(trip.id,actor.id,actor.sessionId).exchange_id,result.exchange_id)
  assert.deepEqual(producer.observations(trip.id,actor.id,actor.sessionId),facts)
  assert.equal(db.prepare("SELECT count(*) n FROM exchange WHERE kind='gift'").get().n,1)
  assert.equal(db.prepare('SELECT sum(met_count) n FROM relation').get().n,1)
  assert.equal(db.prepare('SELECT count(*) n FROM invitation').get().n,0)
})

test('empty route is durable skipped; absent composed acquisition remains retryable',t=>{
  const f=setup(t),{db,producer}=f,{actor,trip}=f.acquired(false)
  assert.equal(producer.settle(trip.id,actor.id,actor.sessionId).reason,'NO_ACQUIRED_ITEM')
  const a=ownedDog(db,'notcomposed'),tr=f.service.createAndStart(a.id,a.sessionId,'auto')
  assert.equal(producer.settle(tr.id,a.id,a.sessionId).status,'awaiting-journey')
  assert.equal(db.prepare("SELECT count(*) n FROM exchange WHERE kind='gift'").get().n,0)
})

test('shared write layer rejects invented gift and caps combined in-transit messages with replay first',t=>{
  const f=setup(t),{db,producer}=f,{actor,trip,met}=f.acquired()
  const store=createSqliteStore(db)
  assert.throws(()=>sendGift({store,fromDog:actor.id,toDog:met,idempotencyKey:'invent',giftName:'任意钥匙'}),e=>e.code==='GIFT_SOURCE_REQUIRED')
  const gift=producer.settle(trip.id,actor.id,actor.sessionId)
  for(let i=0;i<2;i++)sendCoOwnerMessage({store,fromDog:actor.id,toDog:met,idempotencyKey:'note'+i,message:'你好'})
  assert.throws(()=>sendCoOwnerMessage({store,fromDog:actor.id,toDog:met,idempotencyKey:'overflow',message:'你好'}),e=>e.code==='CAPACITY_FULL')
  assert.equal(sendCoOwnerMessage({store,fromDog:actor.id,toDog:met,idempotencyKey:'note0',message:'你好'}).inserted,false)
  assert.equal(producer.settle(trip.id,actor.id,actor.sessionId).exchange_id,gift.exchange_id)
  assert.equal(db.prepare("SELECT count(*) n FROM exchange WHERE kind IN ('gift','co_owner_message')").get().n,3)
})

test('both dogs topic preferences are enforced at producer and low-level write boundary',t=>{
  const f=setup(t),{db,producer}=f,{actor,trip,met}=f.acquired()
  db.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run('["程序虚拟旅途"]',met)
  assert.equal(producer.settle(trip.id,actor.id,actor.sessionId).reason,'BLOCKED_TOPICS')
  db.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run('["你好"]',actor.id)
  assert.throws(()=>sendCoOwnerMessage({store:createSqliteStore(db),fromDog:actor.id,toDog:met,idempotencyKey:'blocked',message:'你好'}),e=>e.code==='BLOCKED_TOPICS')
})

test('receipt failure rolls exchange back atomically and next attempt retains original object/peer',t=>{
  const f=setup(t),{db,producer}=f,{actor,trip}=f.acquired()
  db.exec("CREATE TRIGGER inject_gift_failure BEFORE INSERT ON trip_gift_receipt WHEN NEW.outcome='sent' BEGIN SELECT RAISE(ABORT,'injected receipt failure'); END")
  assert.throws(()=>producer.settle(trip.id,actor.id,actor.sessionId),/injected receipt failure/)
  assert.equal(db.prepare("SELECT count(*) n FROM exchange WHERE kind='gift'").get().n,0)
  assert.equal(db.prepare('SELECT count(*) n FROM trip_gift_receipt').get().n,0)
  db.exec('DROP TRIGGER inject_gift_failure')
  assert.equal(producer.settle(trip.id,actor.id,actor.sessionId).outcome,'sent')
})

test('v15 authenticated legacy HTTP gift is explicitly closed; no manual acquisition claims',async t=>{
  const f=setup(t),{actor,met}=f.acquired()
  const response=await handleExchangeSend(new Request('http://local.test/api/exchanges',{method:'POST',
    headers:{cookie:actor.cookie,'Content-Type':'application/json','Idempotency-Key':'manual'},
    body:JSON.stringify({fromDog:actor.id,toDog:met,kind:'gift',payload:{kind:'gift',giftName:'小石头'}})}),()=>f.db)
  assert.equal(response.status,409)
  assert.match((await response.json()).detail,/自动选择/)
})
