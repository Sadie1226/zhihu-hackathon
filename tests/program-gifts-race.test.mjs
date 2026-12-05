import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { mailboxDatabase, ownedDog, insertDog } from './helpers/mailbox-fixtures.mjs'
import { programGiftMigrations } from '../lib/db/migrations-program-gifts.ts'
import { createProgramJourney } from '../lib/trips/program-items.ts'
import { createTripExecutor } from '../lib/trips/executor.ts'
import { createTripService } from '../lib/trips/service.ts'
import { revokeSession } from '../lib/auth/session.ts'
import { sendCoOwnerMessage } from '../lib/social/gift.ts'
import { createSqliteStore } from '../lib/social/sqlite-store.ts'
import { createTripEncounter } from '../lib/social/encounter.ts'
import { createTripDiscoveryComposer } from '../lib/trips/composer.ts'

const at='2026-12-05T01:00:00.000Z',now=()=>new Date(at)
const provider=async query=>({ok:true,httpStatus:200,fetchedAt:at,items:[1,2,3].map(i=>({
  title:'散步阅读'+i,excerpt:query,sourceUrl:'https://www.zhihu.com/question/'+(69000+i),
  sourceMode:'live',authorityLevel:null,voteUpCount:null,
}))})
const request=actor=>new Request('http://local.test/api/trips/advance',{method:'POST',headers:{cookie:actor.cookie,'Content-Type':'application/json'},body:'{}'})
function fixture(t) {
  const {db,path}=mailboxDatabase(t,programGiftMigrations),peer=ownedDog(db,'peer')
  const service=createTripService(db,{now}),producer=createProgramJourney(db,{now,authorizeOwner(){}})
  function startAcquired() {
    for(let i=0;i<80;i++) {
      const actor=ownedDog(db,'race_actor_'+i),trip=service.createAndStart(actor.id,actor.sessionId,'auto')
      producer.observations(trip.id,actor.id,actor.sessionId)
      if(db.prepare('SELECT item_id FROM trip_program_journey WHERE trip_id=?').get(trip.id).item_id)return {actor,trip}
      service.finish(trip.id,actor.sessionId,'timeout')
    }
    throw Error('No acquired catalog route reached')
  }
  return {db,path,peer,service,producer,startAcquired}
}

const workerCode=`
const {parentPort,workerData:w}=require('node:worker_threads');
(async()=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {createTripExecutor}=await import(w.root+'lib/trips/executor.ts');
 const {createAutonomyWorker}=await import(w.root+'lib/trips/autonomy-worker.ts');
 const {sendCoOwnerMessage}=await import(w.root+'lib/social/gift.ts');
 const {createSqliteStore}=await import(w.root+'lib/social/sqlite-store.ts');
 const {createProgramJourney}=await import(w.root+'lib/trips/program-items.ts');
 const {resolveAuthContext}=await import(w.root+'lib/auth/session.ts');
 const {TripError}=await import(w.root+'lib/trips/errors.ts');
 const real=new DatabaseSync(w.path);real.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000');
 let announced=false;
 const db=w.watchLock?new Proxy(real,{get(target,key){
  if(key==='exec')return sql=>{if(!announced&&String(sql)==='BEGIN IMMEDIATE'){announced=true;parentPort.postMessage('waiting-lock')}return target.exec(sql)};
  const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
 }}):real;
 const now=()=>new Date(w.at);
 const provider=async query=>({ok:true,httpStatus:200,fetchedAt:w.at,items:[1,2,3].map(i=>({
  title:'散步阅读'+i,excerpt:query,sourceUrl:'https://www.zhihu.com/question/'+(69000+i),sourceMode:'live',authorityLevel:null,voteUpCount:null}))});
 parentPort.postMessage('ready');await new Promise(r=>parentPort.once('message',r));
 try{
  let result;
  if(w.action==='send')result=sendCoOwnerMessage({store:createSqliteStore(db),fromDog:w.actor.id,toDog:w.peer,idempotencyKey:w.key,message:'路上好呀'});
  else if(w.action==='settle')result=createProgramJourney(db,{now,authorizeOwner(){
   if(!resolveAuthContext(new Request('http://local.test/',{headers:{cookie:w.actor.cookie}}),db))throw new TripError('NOT_FOUND','revoked');
  }}).settle(w.trip.id,w.actor.id,w.actor.sessionId);
  else if(w.action==='worker')result=await createAutonomyWorker(db,{now,provider,spreadMs:0}).tick();
  else result=await createTripExecutor(db,{now,provider}).owner({action:'resume',tripId:w.trip.id,dogId:w.actor.id,
   request:new Request('http://local.test/api/trips/advance',{method:'POST',headers:{cookie:w.actor.cookie}}),retryDiscovery:true});
  parentPort.postMessage({ok:true,status:result.status,id:result.id});
 }catch(e){parentPort.postMessage({ok:false,code:e.code,message:e.message})}finally{real.close()}
})().catch(e=>{parentPort.postMessage({ok:false,message:e.message});process.exitCode=1});`

async function launch(t,path,input) {
  const worker=new Worker(workerCode,{eval:true,workerData:{root:pathToFileURL(process.cwd()+'/').href,path,at,...input}})
  t.after(()=>worker.terminate())
  const exit=once(worker,'exit')
  const [ready]=await once(worker,'message');assert.equal(ready,'ready')
  return {worker,exit}
}
async function race(t,path,inputs) {
  const jobs=await Promise.all(inputs.map(input=>launch(t,path,input)))
  const responses=jobs.map(job=>once(job.worker,'message'))
  jobs.forEach(job=>job.worker.postMessage('go'))
  const results=(await Promise.all(responses)).map(([result])=>result)
  await Promise.all(jobs.map(async job=>assert.deepEqual(await job.exit,[0])))
  return results
}

test('adversarial independent-connection message senders cannot exceed combined capacity3; old success replays at full capacity',async t=>{
  const f=fixture(t),actors=Array.from({length:7},(_,i)=>ownedDog(f.db,'sender_'+i))
  const results=await race(t,f.path,actors.map((actor,i)=>({action:'send',actor,peer:f.peer.id,key:'concurrent-'+i})))
  assert.equal(results.filter(r=>r.ok).length,3,JSON.stringify(results))
  assert.ok(results.filter(r=>!r.ok).every(r=>r.code==='CAPACITY_FULL'),JSON.stringify(results))
  assert.equal(f.db.prepare("SELECT count(*) n FROM exchange WHERE kind IN ('gift','co_owner_message') AND delivered_at IS NULL").get().n,3)
  const winner=results.findIndex(r=>r.ok)
  const replay=sendCoOwnerMessage({store:createSqliteStore(f.db),fromDog:actors[winner].id,toDog:f.peer.id,idempotencyKey:'concurrent-'+winner,message:'路上好呀'})
  assert.equal(replay.inserted,false)
})

test('HTTP executor and real autonomy worker racing keep one original acquisition, natural peer and gift across restart',async t=>{
  const f=fixture(t),{actor,trip}=f.startAcquired()
  const before=JSON.stringify(f.db.prepare('SELECT * FROM trip_program_journey WHERE trip_id=?').get(trip.id))
  const results=await race(t,f.path,[{action:'http',actor,trip},{action:'worker',actor,trip}])
  assert.ok(results.every(r=>r.ok),JSON.stringify(results))
  const receipt=f.db.prepare('SELECT * FROM trip_gift_receipt WHERE trip_id=?').get(trip.id)
  assert.equal(receipt.outcome,'sent')
  assert.equal(JSON.stringify(f.db.prepare('SELECT * FROM trip_program_journey WHERE trip_id=?').get(trip.id)),before)
  assert.equal(f.db.prepare("SELECT count(*) n FROM exchange WHERE kind='gift' AND from_dog=?").get(actor.id).n,1)
  const encounter=f.db.prepare('SELECT * FROM trip_encounter WHERE trip_id=?').get(trip.id)
  assert.equal(encounter.peer_dog_id,receipt.peer_dog_id)
  assert.equal(f.db.prepare('SELECT count(*) n FROM trip_gift_receipt').get().n,1)
  const incomingBefore=f.db.prepare("SELECT count(*) n FROM exchange WHERE from_dog=? AND kind='gift'").get(receipt.peer_dog_id).n
  const recipient=f.db.prepare('SELECT owner_id FROM dog WHERE id=?').get(receipt.peer_dog_id)
  f.service.createAndStart(receipt.peer_dog_id,recipient.owner_id,'auto')
  assert.ok(f.db.prepare('SELECT delivered_at FROM exchange WHERE id=?').get(receipt.exchange_id).delivered_at)
  assert.equal(f.db.prepare("SELECT count(*) n FROM exchange WHERE from_dog=? AND kind='gift'").get(receipt.peer_dog_id).n,incomingBefore,'delivery alone cannot return a gift')
  const reopened=new DatabaseSync(f.path)
  try {
    const replay=createProgramJourney(reopened,{now,authorizeOwner(){}}).settle(trip.id,actor.id,actor.sessionId)
    assert.equal(replay.exchange_id,receipt.exchange_id)
    assert.equal(replay.peer_dog_id,receipt.peer_dog_id)
    assert.equal(replay.source_find_id,receipt.source_find_id)
  }finally{reopened.close()}
})

test('owner revoked while independent HTTP executor waits for write lock cannot acquire source or send',async t=>{
  const f=fixture(t),actor=ownedDog(f.db,'revoked_actor'),trip=f.service.createAndStart(actor.id,actor.sessionId,'auto')
  const job=await launch(t,f.path,{action:'http',actor,trip,watchLock:true})
  f.db.exec('BEGIN IMMEDIATE')
  try {
    const waiting=once(job.worker,'message');job.worker.postMessage('go')
    assert.deepEqual(await waiting,['waiting-lock'])
    const response=once(job.worker,'message')
    revokeSession(request(actor),f.db)
    f.db.exec('COMMIT')
    const [result]=await response
    assert.equal(result.ok,false);assert.equal(result.code,'NOT_FOUND')
    assert.deepEqual(await job.exit,[0])
  }catch(error){if(f.db.isTransaction)f.db.exec('ROLLBACK');throw error}
  assert.equal(f.db.prepare('SELECT count(*) n FROM trip_program_journey').get().n,0)
  assert.equal(f.db.prepare('SELECT count(*) n FROM find').get().n,0)
  assert.equal(f.db.prepare('SELECT count(*) n FROM exchange').get().n,0)
})

test('later real journeys may encounter different peers; terminal journeys never backfill gifts',async t=>{
  const f=fixture(t),actor=ownedDog(f.db,'traveler'),another=ownedDog(f.db,'second_peer')
  const peers=[]
  for(let i=0;i<2;i++) {
    const trip=f.service.createAndStart(actor.id,actor.sessionId,'auto')
    await createTripExecutor(f.db,{now,provider,random:()=>0}).owner({action:'resume',tripId:trip.id,dogId:actor.id,request:request(actor),retryDiscovery:true})
    peers.push(f.db.prepare('SELECT peer_dog_id FROM trip_encounter WHERE trip_id=?').get(trip.id).peer_dog_id)
    const snapshot=JSON.stringify(f.db.prepare('SELECT * FROM trip_gift_receipt WHERE trip_id=?').get(trip.id))
    f.service.finish(trip.id,actor.sessionId,'timeout')
    await createTripExecutor(f.db,{now,provider}).owner({action:'resume',tripId:trip.id,dogId:actor.id,request:request(actor),retryDiscovery:true})
    assert.equal(JSON.stringify(f.db.prepare('SELECT * FROM trip_gift_receipt WHERE trip_id=?').get(trip.id)),snapshot)
  }
  assert.notEqual(peers[0],peers[1])
  assert.deepEqual(new Set(peers),new Set([f.peer.id,another.id]))
})

test('cross namespace and owner sends are denied at the shared locked write boundary',t=>{
  const f=fixture(t),foreign=ownedDog(f.db,'foreign_peer')
  // Adversarial identity separation only; no source, relation or gift is manufactured.
  f.db.prepare("UPDATE owner SET namespace='development',provider='development' WHERE id=?").run(foreign.sessionId)
  assert.throws(()=>insertDog(f.db,'same_owner_dog',f.peer.sessionId),/UNIQUE constraint failed: dog.owner_id/)
  assert.throws(()=>sendCoOwnerMessage({store:createSqliteStore(f.db),fromDog:f.peer.id,toDog:foreign.id,idempotencyKey:'foreign',message:'路上好呀'}),e=>e.code==='OWNER_MISMATCH')
  assert.equal(f.db.prepare('SELECT count(*) n FROM exchange').get().n,0)
})

test('revocation while settlement waits for its lock rolls back gift and receipt even with an acquired Find ready',async t=>{
  const f=fixture(t),{actor,trip}=f.startAcquired()
  const facts=f.producer.observations(trip.id,actor.id,actor.sessionId)
  createTripEncounter(f.db,{now,random:()=>0,authorizeOwner(){}})(trip.id,actor.id,actor.sessionId)
  createTripDiscoveryComposer(f.db,{now})(trip.id,actor.sessionId,{observations:facts})
  const sourceCount=f.db.prepare('SELECT count(*) n FROM find').get().n
  assert.ok(sourceCount>0)
  const job=await launch(t,f.path,{action:'settle',actor,trip,watchLock:true})
  f.db.exec('BEGIN IMMEDIATE')
  try {
    const waiting=once(job.worker,'message');job.worker.postMessage('go')
    assert.deepEqual(await waiting,['waiting-lock'])
    const response=once(job.worker,'message')
    revokeSession(request(actor),f.db);f.db.exec('COMMIT')
    const [result]=await response
    assert.equal(result.ok,false);assert.equal(result.code,'NOT_FOUND')
    assert.deepEqual(await job.exit,[0])
  }catch(error){if(f.db.isTransaction)f.db.exec('ROLLBACK');throw error}
  assert.equal(f.db.prepare('SELECT count(*) n FROM find').get().n,sourceCount)
  assert.equal(f.db.prepare("SELECT count(*) n FROM exchange WHERE kind='gift'").get().n,0)
  assert.equal(f.db.prepare('SELECT count(*) n FROM trip_gift_receipt').get().n,0)
})

test('a newly blocked actual encounter cannot send its acquired gift',t=>{
  const f=fixture(t),{actor,trip}=f.startAcquired()
  const facts=f.producer.observations(trip.id,actor.id,actor.sessionId)
  createTripEncounter(f.db,{now,random:()=>0,authorizeOwner(){}})(trip.id,actor.id,actor.sessionId)
  createTripDiscoveryComposer(f.db,{now})(trip.id,actor.sessionId,{observations:facts})
  // Adversarial relationship mutation after a genuine encounter, not a fabricated relation fixture.
  f.db.prepare('UPDATE relation SET is_blocked=1,blocked_at=?').run(at)
  const receipt=f.producer.settle(trip.id,actor.id,actor.sessionId)
  assert.equal(receipt.outcome,'skipped');assert.equal(receipt.reason,'BLOCKED_RELATION')
  assert.equal(f.db.prepare("SELECT count(*) n FROM exchange WHERE kind='gift'").get().n,0)
})
