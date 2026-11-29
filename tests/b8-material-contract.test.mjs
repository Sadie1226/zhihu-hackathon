import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { initializeDatabase } from '../lib/db/bootstrap.ts'
import { b8Migrations } from '../lib/db/migrations-b8.ts'
import { readReplyMaterialSource, replyMaterialDto } from '../lib/replies/material-contract.ts'
import { mailboxDatabase, ownedDog, insertExchange } from './helpers/mailbox-fixtures.mjs'
import { createTripService } from '../lib/trips/service.ts'
import { revokeSession } from '../lib/auth/session.ts'
const schema = () => readFileSync('contracts/schema.sql','utf8')
const request = dog => new Request('https://local.test', {headers:{cookie:dog.cookie}})
function fixture(t, versions=b8Migrations) {
 const {db}=mailboxDatabase(t,versions.length===0 ? undefined : versions)
 const a=ownedDog(db,'a'), b=ownedDog(db,'b')
 db.prepare('INSERT INTO invitation(id,dog_id,text,created_at) VALUES (?,?,?,?)').run('i',a.id,'看看树叶','2026-11-29T00:00:00Z')
 db.prepare('INSERT INTO reply(id,invitation_id,text,created_at) VALUES (?,?,?,?)').run('r','i','我想看树叶','2026-11-29T00:01:00Z')
 return {db,a,b}
}
function locked(db,fn) { db.exec('BEGIN IMMEDIATE'); try { return fn() } finally { db.exec('ROLLBACK') } }
const add = db => db.prepare(`INSERT INTO reply_material(id,reply_id,dog_id,text,category,created_at) VALUES ('m','r','a','看树叶','动物与植物','2026-11-29T00:02:00Z')`).run()

test('B8 opt-in fresh and schema8 upgrade preserve existing facts, rerun, and default remains8', t=>{
 const {db,a}=fixture(t,[])
 // Passing undefined intentionally uses default chain in helper.
 assert.equal(db.prepare('PRAGMA user_version').get().user_version,8)
 assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='reply_material'").get(),undefined)
 const trips=createTripService(db)
 const trip=trips.create(a.id,a.sessionId,'auto')
 db.prepare(`INSERT INTO wish(id,dog_id,text,category,created_at,source,source_url) VALUES ('w','a','看树叶','动物与植物','2026-11-29T00:00:00Z','owner',NULL)`).run()
 initializeDatabase(db,schema,b8Migrations)
 assert.equal(db.prepare('PRAGMA user_version').get().user_version,10)
 assert.ok(db.prepare('SELECT 1 FROM trip WHERE id=?').get(trip.id))
 assert.ok(db.prepare("SELECT 1 FROM wish WHERE id='w'").get())
 initializeDatabase(db,schema,b8Migrations)
 add(db)
 assert.throws(()=>add(db),/UNIQUE/)
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})
test('B8 schema9 upgrade and fresh10 use same registered predecessor',t=>{
 const {db}=mailboxDatabase(t,b8Migrations.slice(0,-1))
 assert.equal(db.prepare('PRAGMA user_version').get().user_version,9)
 initializeDatabase(db,schema,b8Migrations)
 assert.equal(db.prepare('PRAGMA user_version').get().user_version,10)
 const fresh=mailboxDatabase(t,b8Migrations).db
 assert.equal(fresh.prepare('PRAGMA user_version').get().user_version,10)
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})
test('B8 persisted invitation source requires current owner and caller transaction',t=>{
 const {db,a,b}=fixture(t)
 assert.throws(()=>readReplyMaterialSource(db,request(a),'r'),/写事务/)
 locked(db,()=>{
  const source=readReplyMaterialSource(db,request(a),'r')
  assert.equal(source.dogId,a.id);assert.equal(source.reply.id,'r');assert.equal(source.ownerId,a.sessionId)
  assert.throws(()=>readReplyMaterialSource(db,request(b),'r'),e=>e.code==='NOT_FOUND')
 })
 revokeSession(request(a),db)
 locked(db,()=>assert.throws(()=>readReplyMaterialSource(db,request(a),'r'),e=>e.code==='NOT_FOUND'))
})
test('B8 invitation Find same dog and malformed or matching blocked topics fail closed',t=>{
 const {db,a}=fixture(t)
 db.prepare("UPDATE dog SET blocked_topics='[42]' WHERE id='a'").run()
 locked(db,()=>assert.throws(()=>readReplyMaterialSource(db,request(a),'r'),/屏蔽/))
 db.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run('["树叶"]',a.id)
 locked(db,()=>assert.throws(()=>readReplyMaterialSource(db,request(a),'r'),/屏蔽/))
})
test('B8 exchange uses receiving dog, requires delivery, and owner-level block is bidirectional',t=>{
 const {db,a,b}=fixture(t)
 insertExchange(db,'e',b.id,a.id,1,{kind:'greeting',line:'风来了',weather:null})
 db.prepare('INSERT INTO reply(id,exchange_id,text,created_at) VALUES (?,?,?,?)').run('re','e','想看树叶','2026-11-29T00:00:00Z')
 locked(db,()=>assert.throws(()=>readReplyMaterialSource(db,request(a),'re'),/送达/))
 db.prepare("UPDATE exchange SET delivered_at='2026-11-29T00:00:00Z' WHERE id='e'").run()
 locked(db,()=>{
  assert.equal(readReplyMaterialSource(db,request(a),'re').dogId,a.id)
  assert.throws(()=>readReplyMaterialSource(db,request(b),'re'),e=>e.code==='NOT_FOUND')
 })
 db.prepare(`INSERT INTO relation(id,dog_a,dog_b,first_met_at,last_met_at,met_count,is_blocked,blocked_at) VALUES ('rel','a','b','2026-11-29T00:00:00Z','2026-11-29T00:00:00Z',1,1,'2026-11-29T00:00:00Z')`).run()
 locked(db,()=>assert.throws(()=>readReplyMaterialSource(db,request(a),'re'),e=>e.code==='NOT_FOUND'))
})
test('B8 material source, history, first revocation, done consumption and DTO states stay truthful',t=>{
 const {db,a,b}=fixture(t)
 assert.throws(()=>db.prepare(`INSERT INTO reply_material(id,reply_id,dog_id,text,category,created_at) VALUES ('bad','r','b','树叶','动物与植物','t')`).run(),/source must belong/)
 add(db)
 assert.throws(()=>db.prepare("UPDATE reply_material SET text='other'").run(),/immutable/)
 assert.throws(()=>db.prepare('DELETE FROM reply_material').run(),/preserve/)
 const trips=createTripService(db)
 const wrong=trips.create(b.id,b.sessionId,'auto')
 const own=trips.create(a.id,a.sessionId,'auto')
 assert.throws(()=>db.prepare('UPDATE reply_material SET consumed_trip_id=?,consumed_at=?').run(wrong.id,'t'),/same dog done/)
 assert.throws(()=>db.prepare('UPDATE reply_material SET consumed_trip_id=?,consumed_at=?').run(own.id,'t'),/same dog done/)
 trips.start(own.id,a.sessionId);trips.finish(own.id,a.sessionId,'done')
 db.prepare('UPDATE reply_material SET consumed_trip_id=?,consumed_at=?').run(own.id,'t')
 assert.throws(()=>db.prepare('UPDATE reply_material SET consumed_trip_id=NULL,consumed_at=NULL').run(),/immutable/)
 db.prepare("UPDATE reply_material SET revoked_at='revoked'").run()
 assert.throws(()=>db.prepare('UPDATE reply_material SET revoked_at=NULL').run(),/immutable/)
 const dto=replyMaterialDto(db.prepare('SELECT * FROM reply_material').get())
 assert.equal(dto.revokedAt,'revoked');assert.equal(dto.consumedTripId,own.id)
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})



test('B8 processing ledger persists retries without private text and requires same source and material truth',t=>{
 const {db}=fixture(t)
 const insert=db.prepare('INSERT INTO reply_material_processing(reply_id,dog_id,state,reason,attempt_count,updated_at) VALUES (?,?,?,?,?,?)')
 assert.throws(()=>insert.run('r','b','pending',null,0,'t'),/source must belong/)
 assert.throws(()=>insert.run('r','a','materialized',null,1,'t'),/requires real/)
 insert.run('r','a','failed','write-failed',1,'t')
 assert.throws(()=>db.prepare("UPDATE reply_material_processing SET reason='raw private text'").run(),/CHECK/)
 assert.throws(()=>db.prepare('UPDATE reply_material_processing SET attempt_count=0').run(),/attempt rollback/)
 add(db)
 db.prepare("UPDATE reply_material_processing SET state='materialized',reason=NULL,attempt_count=2,updated_at='t2'").run()
 assert.equal(db.prepare('SELECT state FROM reply_material_processing').get().state,'materialized')
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})
test('B8 third party sees NOT_FOUND for undelivered and corrupt exchange sources alike',t=>{
 const {db,a,b}=fixture(t)
 const c=ownedDog(db,'c')
 insertExchange(db,'hidden',b.id,a.id,1)
 db.prepare('INSERT INTO reply(id,exchange_id,text,created_at) VALUES (?,?,?,?)').run('hidden_reply','hidden','树叶','t')
 locked(db,()=>assert.throws(()=>readReplyMaterialSource(db,request(c),'hidden_reply'),e=>e.code==='NOT_FOUND'))
 db.prepare("UPDATE exchange SET delivered_at='t' WHERE id='hidden'").run()
 db.exec('PRAGMA ignore_check_constraints=ON')
 db.prepare("UPDATE exchange SET payload='bad' WHERE id='hidden'").run()
 db.exec('PRAGMA ignore_check_constraints=OFF')
 locked(db,()=>assert.throws(()=>readReplyMaterialSource(db,request(c),'hidden_reply'),e=>e.code==='NOT_FOUND'))
 locked(db,()=>assert.throws(()=>readReplyMaterialSource(db,request(a),'hidden_reply'),e=>e.code==='CONFLICT'))
})

test('B8 invitation references foreign Find fail and blocking another dog of same owner also applies',t=>{
 const {db,a,b}=fixture(t)
 const trips=createTripService(db)
 const foreign=trips.create(b.id,b.sessionId,'auto')
 db.prepare(`INSERT INTO find(id,trip_id,kind,title,created_at) VALUES ('foreign',?,'scene','树叶','t')`).run(foreign.id)
 db.prepare("UPDATE invitation SET based_on_find_id='foreign' WHERE id='i'").run()
 locked(db,()=>assert.throws(()=>readReplyMaterialSource(db,request(a),'r'),e=>e.code==='NOT_FOUND'))
 db.prepare("UPDATE invitation SET based_on_find_id=NULL WHERE id='i'").run()
 // Legacy multi-dog-owner defensive fixture; current production forbids this shape.
 db.exec('DROP INDEX uniq_dog_owner')
 db.prepare(`INSERT INTO dog(id,session_id,owner_id,personality_tags,assembly,is_sample,created_at)
  SELECT 'a2',session_id,owner_id,personality_tags,assembly,is_sample,created_at FROM dog WHERE id='a'`).run()
 insertExchange(db,'ownerblocked',b.id,a.id,1)
 db.prepare("UPDATE exchange SET delivered_at='t' WHERE id='ownerblocked'").run()
 db.prepare('INSERT INTO reply(id,exchange_id,text,created_at) VALUES (?,?,?,?)').run('blocked_reply','ownerblocked','树叶','t')
 db.prepare(`INSERT INTO relation(id,dog_a,dog_b,first_met_at,last_met_at,met_count,is_blocked,blocked_at) VALUES ('ownerrel','a2','b','t','t',1,1,'t')`).run()
 locked(db,()=>assert.throws(()=>readReplyMaterialSource(db,request(a),'blocked_reply'),e=>e.code==='NOT_FOUND'))
})
test('B8 upgrade preserves bound Wish provenance and its existing immutable trigger',t=>{
 const {db,a}=fixture(t,[])
 db.prepare(`INSERT INTO wish(id,dog_id,text,category,created_at,source,source_url) VALUES ('bound','a','树叶','动物与植物','t','owner',NULL)`).run()
 const service=createTripService(db)
 const trip=service.create(a.id,a.sessionId,'wish','bound')
 service.start(trip.id,a.sessionId)
 const before=db.prepare('SELECT wish_id FROM trip WHERE id=?').get(trip.id)
 initializeDatabase(db,schema,b8Migrations)
 assert.deepEqual(db.prepare('SELECT wish_id FROM trip WHERE id=?').get(trip.id),before)
 assert.equal(before.wish_id,'bound')
 assert.throws(()=>db.prepare('UPDATE trip SET wish_id=NULL WHERE id=?').run(trip.id),/immutable/)
 assert.throws(()=>db.prepare('DELETE FROM wish').run(),/revoke/)
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})


test('B8 failed migration rolls back and default8 refuses an upgraded candidate database',async t=>{
 const {openDatabase}=await import('../lib/db/bootstrap.ts')
 const {db,path}=mailboxDatabase(t)
 const bad=[...b8Migrations.slice(0,-1),{version:10,name:'injected migration failure',sql:'CREATE TABLE rollback_probe(id TEXT); SELECT no_such_column;'}]
 assert.throws(()=>initializeDatabase(db,schema,bad),/no_such_column/)
 assert.equal(db.prepare('PRAGMA user_version').get().user_version,8)
 assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='rollback_probe'").get(),undefined)
 assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='chat_message'").get(),undefined)
 initializeDatabase(db,schema,b8Migrations)
 assert.throws(()=>openDatabase(path),/newer than/)
 assert.equal(db.prepare('PRAGMA user_version').get().user_version,10)
 assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})
