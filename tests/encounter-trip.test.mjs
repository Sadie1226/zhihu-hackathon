import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import { encounterMigrations } from '../lib/db/migrations-encounter.ts'
import { createTripService } from '../lib/trips/service.ts'
import { createAutonomyWorker } from '../lib/trips/autonomy-worker.ts'
import { createTripExecutor } from '../lib/trips/executor.ts'
import { createTripAdvanceHandler } from '../lib/trips/advance-http.ts'
import { createTripEncounter } from '../lib/social/encounter.ts'
import { revokeSession } from '../lib/auth/session.ts'

function fixture(t) {
  const {db,path}=mailboxDatabase(t,encounterMigrations)
  const a=ownedDog(db,'trip_a'), b=ownedDog(db,'trip_b')
  let at='2026-12-05T01:00:00.000Z'
  const now=()=>new Date(at),service=createTripService(db,{now})
  const provider=async query=>({ok:true,httpStatus:200,fetchedAt:at,items:[1,2,3].map(i=>({
    title:'自然阅读'+i,excerpt:query,sourceUrl:'https://www.zhihu.com/question/'+(59000+i),
    sourceMode:'live',authorityLevel:null,voteUpCount:null,
  }))})
  const start=actor=>service.createAndStart(actor.id,actor.sessionId,'auto')
  const request=actor=>new Request('http://local.test/api/trips/advance',{
    method:'POST',headers:{cookie:actor.cookie,'Content-Type':'application/json'},body:'{}',
  })
  return {db,path,a,b,now,service,provider,start,request,at:value=>{at=value}}
}

test('worker naturally meets a different offline owner, persists one exchange and delivers only on recipient departure',async t=>{
  const f=fixture(t),{db,a,b,now,provider}=f
  const first=f.start(a)
  assert.equal(db.prepare('SELECT count(*) n FROM trip WHERE dog_id=?').get(b.id).n,0)
  revokeSession(f.request(a),db)
  const worker=createAutonomyWorker(db,{now,provider,spreadMs:0})
  await worker.tick()
  const encounter=db.prepare('SELECT * FROM trip_encounter WHERE trip_id=?').get(first.id)
  assert.equal(encounter.peer_dog_id,b.id)
  assert.equal(encounter.outcome,'met')
  const outgoing=db.prepare('SELECT * FROM exchange WHERE from_dog=? AND to_dog=?').get(a.id,b.id)
  assert.equal(outgoing.kind,'greeting');assert.equal(outgoing.delivered_at,null)
  assert.equal(outgoing.deliver_after_trip_seq,1)
  assert.equal(db.prepare('SELECT count(*) n FROM invitation').get().n,0,'no automatic owner invitation')
  f.at('2026-12-05T01:30:00.000Z')
  await createAutonomyWorker(db,{now,provider,spreadMs:0}).tick()
  assert.equal(db.prepare('SELECT status FROM trip WHERE id=?').get(first.id).status,'done')
  assert.equal(db.prepare('SELECT count(*) n FROM exchange').get().n,1)
  assert.equal(db.prepare('SELECT met_count FROM relation').get().met_count,1)
  assert.equal(db.prepare('SELECT delivered_at FROM exchange WHERE id=?').get(outgoing.id).delivered_at,null)
  const second=f.start(b)
  assert.equal(db.prepare('SELECT delivered_at FROM exchange WHERE id=?').get(outgoing.id).delivered_at,second.startedAt)
  await createAutonomyWorker(db,{now,provider,spreadMs:0}).tick()
  assert.equal(db.prepare('SELECT count(*) n FROM exchange WHERE from_dog=? AND to_dog=?').get(b.id,a.id).n,1)
  assert.equal(db.prepare('SELECT count(*) n FROM trip_encounter').get().n,2)
  assert.equal(db.prepare('SELECT met_count FROM relation').get().met_count,2)
})

test('HTTP return path invokes matching before an existing discovery receipt short-circuits, with no terminal backfill',async t=>{
  const f=fixture(t),{db,a,b,now,provider}=f
  const first=f.start(a)
  // Emulate discovery prepared by the previous runtime before the social upgrade.
  const blockedEncounter=new Proxy(db,{get(target,key){
    if(key==='prepare')return sql=>String(sql).includes("name='trip_encounter'")
      ? {get:()=>undefined} : target.prepare(sql)
    const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value
  }})
  await createTripExecutor(blockedEncounter,{now,provider}).owner({action:'resume',tripId:first.id,dogId:a.id,request:f.request(a),retryDiscovery:true})
  assert.equal(db.prepare('SELECT count(*) n FROM trip_encounter').get().n,0)
  f.at('2026-12-05T01:30:00.000Z')
  const response=await createTripAdvanceHandler(db,{now,provider})(f.request(a),first.id)
  assert.equal(response.status,200)
  assert.equal((await response.json()).trip.status,'done')
  assert.equal(db.prepare('SELECT peer_dog_id FROM trip_encounter WHERE trip_id=?').get(first.id).peer_dog_id,b.id)
  const snapshot=JSON.stringify(db.prepare('SELECT * FROM trip_encounter').all())
  await createTripAdvanceHandler(db,{now,provider})(f.request(a),first.id)
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM trip_encounter').all()),snapshot)
})

test('durable encounter survives reopen; two independent worker connections cannot select two peers for one trip',async t=>{
  const f=fixture(t),{db,path,a}=f
  ownedDog(db,'trip_c')
  const trip=f.start(a)
  const root=pathToFileURL(process.cwd()+'/').href
  const source=`
    const {parentPort,workerData}=require('node:worker_threads');
    (async()=>{
      const {DatabaseSync}=await import('node:sqlite');
      const {createTripEncounter}=await import(workerData.root+'lib/social/encounter.ts');
      const db=new DatabaseSync(workerData.path);db.exec('PRAGMA foreign_keys=ON;PRAGMA busy_timeout=5000');
      parentPort.postMessage('ready');await new Promise(r=>parentPort.once('message',r));
      const result=createTripEncounter(db,{now:()=>new Date('2026-12-05T01:00:01.000Z'),random:()=>workerData.draw,authorizeOwner(){}})(workerData.trip,workerData.dog,workerData.owner);
      parentPort.postMessage(result);db.close();
    })().catch(e=>{parentPort.postMessage({error:e.message});process.exitCode=1})`
  const workers=[0,0.99].map(draw=>{
    const worker=new Worker(source,{eval:true,workerData:{root,path,trip:trip.id,dog:a.id,owner:a.sessionId,draw}})
    t.after(()=>worker.terminate())
    return {worker,ready:once(worker,'message'),exit:once(worker,'exit')}
  })
  await Promise.all(workers.map(x=>x.ready))
  const results=workers.map(x=>once(x.worker,'message'))
  workers.forEach(x=>x.worker.postMessage('go'))
  const replies=await Promise.all(results)
  assert.ok(replies.every(([r])=>!r.error),JSON.stringify(replies))
  await Promise.all(workers.map(x=>x.exit.then(([code])=>assert.equal(code,0))))
  assert.equal(db.prepare('SELECT count(*) n FROM trip_encounter').get().n,1)
  assert.equal(db.prepare('SELECT count(*) n FROM exchange').get().n,1)
  assert.equal(db.prepare('SELECT met_count FROM relation').get().met_count,1)
  const reopened=new DatabaseSync(path)
  try{
    const before=JSON.stringify(reopened.prepare('SELECT * FROM trip_encounter').all())
    createTripEncounter(reopened,{now:()=>new Date('2026-12-05T01:00:02.000Z'),random:()=>{throw Error('must not redraw')},authorizeOwner(){}})(trip.id,a.id,a.sessionId)
    assert.equal(JSON.stringify(reopened.prepare('SELECT * FROM trip_encounter').all()),before)
  }finally{reopened.close()}
})
