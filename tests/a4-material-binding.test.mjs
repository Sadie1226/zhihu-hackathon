import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mailboxDatabase, ownedDog, insertExchange } from './helpers/mailbox-fixtures.mjs'
import { a4Migrations } from '../lib/db/migrations-a4.ts'
import { closeoutMigrations } from '../lib/db/migrations-closeout.ts'
import { prepareTripReplyMaterial, assertTripReplyMaterial, recordTripReplyMaterialDiscovery, consumeTripReplyMaterial } from '../lib/trips/reply-material.ts'
import { insertDiscoveryReceipt, ownerDiscoveryIntent } from '../lib/trips/discovery-receipt.ts'
import { revokeSession } from '../lib/auth/session.ts'
import { blockPartner } from '../lib/social/relations.ts'

const before='2026-11-30T00:00:00.000Z',started='2026-12-01T00:00:00.000Z',confirmed='2026-12-01T00:01:00.000Z',ended='2026-12-01T00:02:00.000Z'
function fixture(t,versions=a4Migrations) {
 const {db}=mailboxDatabase(t,versions),a=ownedDog(db,'dog_a'),b=ownedDog(db,'dog_b'),c=ownedDog(db,'dog_c')
 const request=actor=>new Request('http://localhost/trip',{headers:{cookie:actor.cookie}})
 const trip=(id='trip_a',seq=1)=>db.prepare(`INSERT INTO trip(id,dog_id,seq,status,trigger,created_at,started_at) VALUES(?,?,?,'running','auto',?,?)`).run(id,a.id,seq,started,started)
 trip()
 function material(id='mat_a',at=before,query='秋天的树') {
  insertExchange(db,`ex_${id}`,b.id,a.id,1,{kind:'co_owner_message',message:'想看风景',fromOwnerOf:b.id},before)
  db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(before,`ex_${id}`)
  db.prepare('INSERT INTO reply(id,exchange_id,text,created_at) VALUES(?,?,?,?)').run(`reply_${id}`,`ex_${id}`,`想看${query}`,at)
  db.prepare('INSERT INTO reply_material(id,reply_id,dog_id,text,category,created_at) VALUES(?,?,?,?,?,?)').run(id,`reply_${id}`,a.id,query,'自然风景',at)
 }
 material()
 const binding=()=>db.prepare('SELECT * FROM trip_reply_material ORDER BY trip_id').all()
 function discovery(selection,intentId=ownerDiscoveryIntent('trip_a')) {
  const rows=[1,2,3].map(i=>({id:`find_${i}`,tripId:'trip_a',kind:'zhihu',title:`秋天景色${i}`,excerpt:null,sourceUrl:`https://www.zhihu.com/question/${i}`,sourceMode:'live',authorityLevel:null,voteUpCount:null,assetPath:null,createdAt:confirmed}))
  db.exec('BEGIN IMMEDIATE')
  for(const row of rows)db.prepare(`INSERT INTO find(id,trip_id,kind,title,excerpt,source_url,source_mode,authority_level,vote_up_count,asset_path,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(row.id,row.tripId,row.kind,row.title,row.excerpt,row.sourceUrl,row.sourceMode,row.authorityLevel,row.voteUpCount,row.assetPath,row.createdAt)
  insertDiscoveryReceipt(db,{tripId:'trip_a',dogId:a.id,ownerId:a.sessionId,intentId},confirmed,rows.map(row=>({row,filter:['search',selection.query,selection.category]})))
  recordTripReplyMaterialDiscovery(db,'trip_a',a.sessionId,intentId,confirmed)
  db.exec('COMMIT')
  return rows
 }
 function finish(rows) {
  db.exec('BEGIN IMMEDIATE');db.prepare("UPDATE trip SET status='done',ended_at=? WHERE id='trip_a'").run(ended)
  const message={id:'msg_auto_return_v1_'+createHash('sha256').update(JSON.stringify(['c10-auto-return-v1','owner',a.sessionId,a.id,'trip_a',ownerDiscoveryIntent('trip_a')])).digest('hex'),tripId:'trip_a',createdAt:ended}
  db.prepare('INSERT INTO message(id,trip_id,text,mentions_find_id,created_at) VALUES(?,?,?,?,?)').run(message.id,'trip_a','这次看见秋天的树',rows[0]?.id??null,ended)
  consumeTripReplyMaterial(db,'trip_a',request(a),message,rows,ended)
  db.exec('COMMIT');return message
 }
 return {db,a,b,c,request,trip,material,binding,discovery,finish}
}

test('A4 only explicit12 freezes stable departure selection; original11 is read-compatible no-op',t=>{
 const {db,a,request}=fixture(t,closeoutMigrations)
 assert.equal(prepareTripReplyMaterial(db,'trip_a',request(a)),null)
 assert.equal(db.prepare('PRAGMA user_version').get().user_version,11)
})

test('A4 deterministic time/id choice, fixed replay and future-material exclusion preserve source history',t=>{
 const {db,a,request,material,binding}=fixture(t)
 material('mat_0',before);material('future','2026-12-01T01:00:00.000Z')
 const first=prepareTripReplyMaterial(db,'trip_a',request(a));assert.equal(first.materialId,'mat_0')
 const saved=binding();material('earlier','2026-11-29T00:00:00.000Z')
 assert.deepEqual(prepareTripReplyMaterial(db,'trip_a',request(a)),first)
 assert.deepEqual(binding(),saved)
 assert.equal(db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?').get(first.materialId).consumed_trip_id,null)
})

test('A4 owner or collection wish has priority; a null decision cannot be replaced later',t=>{
 const {db,a,request,binding}=fixture(t)
 db.prepare("INSERT INTO wish(id,dog_id,text,category,source,created_at) VALUES('wish_a',?,'想看城市','城市角落','owner',?)").run(a.id,before)
 assert.equal(prepareTripReplyMaterial(db,'trip_a',request(a)),null)
 assert.equal(binding()[0].material_id,null)
 db.prepare("UPDATE wish SET revoked_at=? WHERE id='wish_a'").run(confirmed)
 assert.equal(prepareTripReplyMaterial(db,'trip_a',request(a)),null)
})

test('A4 revoked, blocked and malformed material is excluded before choosing; another in-flight trip reserves choice',t=>{
 const {db,a,request,material,trip}=fixture(t)
 db.prepare("UPDATE reply_material SET revoked_at=? WHERE id='mat_a'").run(before)
 assert.equal(prepareTripReplyMaterial(db,'trip_a',request(a)),null)
 material('valid');trip('trip_b',2)
 const selected=prepareTripReplyMaterial(db,'trip_b',request(a));assert.equal(selected.materialId,'valid')
 trip('trip_c',3);assert.equal(prepareTripReplyMaterial(db,'trip_c',request(a)),null)
 db.prepare("UPDATE trip SET status='failed',ended_at=? WHERE id='trip_b'").run(ended)
 trip('trip_d',4);assert.equal(prepareTripReplyMaterial(db,'trip_d',request(a)).materialId,'valid')
})

test('A4 selection rechecks original Request, compatibility block and source fingerprint before any confirmation',t=>{
 const {db,a,b,c,request,binding}=fixture(t)
 const selected=prepareTripReplyMaterial(db,'trip_a',request(a)),saved=binding()
 assert.throws(()=>prepareTripReplyMaterial(db,'trip_a',request(c)),e=>e.code==='NOT_FOUND')
 db.exec('BEGIN IMMEDIATE');assert.throws(()=>assertTripReplyMaterial(db,selected,request(c)),e=>e.code==='NOT_FOUND');db.exec('COMMIT')
 assert.deepEqual(binding(),saved)
 blockPartner(db,{dogId:a.id,exchangeId:'ex_mat_a',request:request(a)})
 db.exec('BEGIN IMMEDIATE');assert.throws(()=>assertTripReplyMaterial(db,selected,request(a)),e=>e.code==='NOT_FOUND');db.exec('COMMIT')
 assert.deepEqual(binding(),saved)
 assert.equal(db.prepare('SELECT count(*) n FROM relation').get().n,0)
 assert.equal(b.id,'dog_b')
})

test('A4 current revocation and source changes fail closed without replacing fixed material',t=>{
 const {db,a,request,binding}=fixture(t)
 const selected=prepareTripReplyMaterial(db,'trip_a',request(a)),saved=binding()
 db.prepare("UPDATE reply SET text='我想看别处' WHERE id='reply_mat_a'").run()
 db.exec('BEGIN IMMEDIATE');assert.throws(()=>assertTripReplyMaterial(db,selected,request(a)),e=>e.code==='CONFLICT');db.exec('COMMIT')
 assert.deepEqual(binding(),saved)
 revokeSession(request(a),db)
 assert.throws(()=>prepareTripReplyMaterial(db,'trip_a',request(a)),e=>e.code==='NOT_FOUND')
 assert.equal(db.isTransaction,false)
})

test('A4 real receipt members link actual Find and consume only with same-transaction done Message; replay stable',t=>{
 const {db,a,request,discovery,finish,binding}=fixture(t)
 const selected=prepareTripReplyMaterial(db,'trip_a',request(a)),rows=discovery(selected)
 assert.equal(db.prepare("SELECT consumed_trip_id FROM reply_material WHERE id='mat_a'").get().consumed_trip_id,null)
 assert.deepEqual(JSON.parse(binding()[0].find_ids_json),rows.map(x=>x.id))
 const message=finish(rows),saved=binding()
 assert.equal(db.prepare("SELECT consumed_trip_id FROM reply_material WHERE id='mat_a'").get().consumed_trip_id,'trip_a')
 db.exec('BEGIN IMMEDIATE');consumeTripReplyMaterial(db,'trip_a',request(a),message,rows,ended);db.exec('COMMIT')
 assert.deepEqual(binding(),saved)
 assert.throws(()=>db.prepare("UPDATE trip_reply_material SET material_id=NULL,fingerprint=NULL WHERE trip_id='trip_a'").run(),/immutable selection/)
 assert.throws(()=>db.prepare("DELETE FROM trip_reply_material WHERE trip_id='trip_a'").run(),/preserve history/)
})

test('A4 no receipt, unconfirmed search and no visible matching result do not consume; caller rollback keeps done/message atomic',t=>{
 const {db,a,request,discovery,binding}=fixture(t)
 const selected=prepareTripReplyMaterial(db,'trip_a',request(a)),rows=discovery(selected)
 const beforeRows=binding()
 db.exec('BEGIN IMMEDIATE');db.prepare("UPDATE trip SET status='done',ended_at=? WHERE id='trip_a'").run(ended)
 const msg={id:'msg_auto_return_v1_'+'2'.repeat(64),tripId:'trip_a',createdAt:ended}
 db.prepare('INSERT INTO message(id,trip_id,text,created_at) VALUES(?,?,?,?)').run(msg.id,'trip_a','树叶落在路边',ended)
 assert.throws(()=>consumeTripReplyMaterial(db,'trip_a',request(a),msg,rows.slice(1),ended),e=>e.code==='CONFLICT')
 assert.equal(db.prepare("SELECT consumed_trip_id FROM reply_material WHERE id='mat_a'").get().consumed_trip_id,null)
 db.exec('ROLLBACK');assert.deepEqual(binding(),beforeRows)
 assert.equal(db.prepare("SELECT status FROM trip WHERE id='trip_a'").get().status,'running')
 assert.equal(db.prepare('SELECT count(*) n FROM message').get().n,0)
})

test('A4 blocked topic and invalid extracted content are skipped; wish-trigger cannot borrow a reply',t=>{
 const {db,a,request,material,trip}=fixture(t)
 db.prepare("UPDATE dog SET blocked_topics='[\"秋天\"]' WHERE id=?").run(a.id)
 assert.equal(prepareTripReplyMaterial(db,'trip_a',request(a)),null)
 db.prepare("UPDATE dog SET blocked_topics='[]' WHERE id=?").run(a.id)
 material('malformed',before,'别处')
 trip('trip_b',2)
 const selected=prepareTripReplyMaterial(db,'trip_b',request(a));assert.equal(selected.materialId,'mat_a')
 trip('trip_c',3);db.prepare("UPDATE trip SET trigger='wish' WHERE id='trip_c'").run()
 assert.equal(prepareTripReplyMaterial(db,'trip_c',request(a)),null)
})

test('A4 matching confirmed discovery followed by failure/timeout never consumes a reply',t=>{
 const {db,a,request,discovery,binding}=fixture(t)
 const selected=prepareTripReplyMaterial(db,'trip_a',request(a)),rows=discovery(selected)
 const saved=binding()
 db.exec('BEGIN IMMEDIATE');db.prepare("UPDATE trip SET status='timeout',ended_at=? WHERE id='trip_a'").run(ended)
 assert.throws(()=>consumeTripReplyMaterial(db,'trip_a',request(a),{id:'msg_auto_return_v1_'+'3'.repeat(64),tripId:'trip_a',createdAt:ended},rows,ended),e=>e.code==='CONFLICT')
 db.exec('COMMIT')
 assert.equal(db.prepare("SELECT consumed_trip_id FROM reply_material WHERE id='mat_a'").get().consumed_trip_id,null)
 assert.deepEqual(binding(),saved)
})

test('A4 stale or mismatching receipt evidence cannot mark discovery or consumption',t=>{
 const {db,a,request,discovery,binding}=fixture(t)
 const selected=prepareTripReplyMaterial(db,'trip_a',request(a)),rows=discovery(selected)
 const saved=binding()
 db.prepare("UPDATE find SET title='changed after confirmation' WHERE id=?").run(rows[0].id)
 db.exec('BEGIN IMMEDIATE')
 assert.throws(()=>recordTripReplyMaterialDiscovery(db,'trip_a',a.sessionId,ownerDiscoveryIntent('trip_a'),confirmed),e=>e.code==='CONFLICT')
 db.exec('COMMIT');assert.deepEqual(binding(),saved)
 assert.equal(db.prepare("SELECT consumed_trip_id FROM reply_material WHERE id='mat_a'").get().consumed_trip_id,null)
})

test('A4 consume rejects an ordinary persisted message even if its trip/time match',t=>{
 const {db,a,request,discovery}=fixture(t)
 const selected=prepareTripReplyMaterial(db,'trip_a',request(a)),rows=discovery(selected)
 db.exec('BEGIN IMMEDIATE');db.prepare("UPDATE trip SET status='done',ended_at=? WHERE id='trip_a'").run(ended)
 const message={id:'ordinary_message',tripId:'trip_a',createdAt:ended}
 db.prepare('INSERT INTO message(id,trip_id,text,created_at) VALUES(?,?,?,?)').run(message.id,'trip_a','路边有树',ended)
 assert.throws(()=>consumeTripReplyMaterial(db,'trip_a',request(a),message,rows,ended),e=>e.code==='CONFLICT')
 db.exec('COMMIT')
 assert.equal(db.prepare("SELECT consumed_trip_id FROM reply_material WHERE id='mat_a'").get().consumed_trip_id,null)
})
