import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mailboxDatabase,ownedDog} from './helpers/mailbox-fixtures.mjs'
import {runtimeRepairMigrations} from '../lib/db/migrations-runtime-repair.ts'
import {createTripService} from '../lib/trips/service.ts'
import {createAutonomyWorker} from '../lib/trips/autonomy-worker.ts'
import {createTripExecutor} from '../lib/trips/executor.ts'
import {handleTripSummary} from '../lib/social/trip-summary.ts'
import {finalizeDegradedReturn} from '../lib/trips/degraded-return.ts'
import {createZhihuSearchClient} from '../lib/zhihu/client.ts'
import {revokeSession} from '../lib/auth/session.ts'
import {programTripSceneFor} from '../lib/appearance/trip-scenes.ts'
import {quotaAwareProvider} from '../lib/trips/quota-provider.ts'

const quota=()=>({ok:false,error:{code:'RATE_LIMITED',detail:'quota',retriable:false},httpStatus:200,upstreamCode:30002,fallback:'cache-or-fixture',alert:false})
function setup(t){
 const {db,path}=mailboxDatabase(t,runtimeRepairMigrations)
 const a=ownedDog(db,'repair-a'),b=ownedDog(db,'repair-b')
 let at='2026-12-06T04:00:00.000Z'
 const now=()=>new Date(at), service=createTripService(db,{now})
 const request=(actor=a)=>new Request('https://local.test/trip',{headers:{cookie:actor.cookie}})
 return {db,path,a,b,now,service,request,setAt:v=>{at=v}}
}
test('real 30002 protocol is quota, never retryable network',async()=>{
 const result=await createZhihuSearchClient({accessSecret:'private-test',fetch:async()=>Response.json({Code:30002})})('自然',1)
 assert.equal(result.error.code,'RATE_LIMITED');assert.equal(result.upstreamCode,30002);assert.equal(result.error.retriable,false)
})
test('browser closed/revoked: durable quota stops I/O and worker finishes at 30 minutes, no normal receipt fabricated',async t=>{
 const f=setup(t),{db,a,b,now,service}=f
 const trip=service.createAndStart(a.id,a.sessionId,'auto')
 let calls=0;const provider=async()=>{calls++;return quota()}
 revokeSession(f.request(a),db)
 await createAutonomyWorker(db,{now,provider}).tick()
 assert.equal(calls,1);assert.equal(db.prepare('SELECT count(*) n FROM search_quota_hold').get().n,1)
 assert.equal(db.prepare('SELECT outcome FROM trip_encounter WHERE trip_id=?').get(trip.id).outcome,'met')
 f.setAt('2026-12-06T04:29:59.000Z')
 await createAutonomyWorker(db,{now,provider}).tick()
 assert.equal(service.get(trip.id,a.sessionId).status,'running');assert.equal(calls,1)
 f.setAt('2026-12-06T04:30:00.000Z')
 await createAutonomyWorker(db,{now,provider}).tick()
 assert.equal(service.get(trip.id,a.sessionId).status,'done');assert.equal(calls,1)
 assert.equal(db.prepare('SELECT reason FROM trip_degraded_return WHERE trip_id=?').get(trip.id).reason,'QUOTA')
 assert.equal(db.prepare('SELECT count(*) n FROM trip_discovery_receipt').get().n,0)
 assert.equal(db.prepare('SELECT count(*) n FROM message').get().n,0)
 assert.equal(db.prepare("SELECT count(*) n FROM find WHERE kind='zhihu'").get().n,0)
 const exchanges=db.prepare('SELECT * FROM exchange ORDER BY id').all()
 await createAutonomyWorker(db,{now,provider}).tick()
 assert.deepEqual(db.prepare('SELECT * FROM exchange ORDER BY id').all(),exchanges)
 assert.throws(()=>db.exec('UPDATE trip_degraded_return SET reason=\'QUOTA\''),/Immutable/)
 service.createAndStart(b.id,b.sessionId,'auto')
 assert(db.prepare('SELECT count(*) n FROM exchange WHERE delivered_at IS NOT NULL').get().n>=1)
})
test('quota hold survives process connection reopen and still permits next day probe',async t=>{
 const f=setup(t);const trip=f.service.createAndStart(f.a.id,f.a.sessionId,'auto')
 let calls=0;const provider=async()=>{calls++;return quota()}
 await createTripExecutor(f.db,{now:f.now,provider}).owner({action:'resume',tripId:trip.id,dogId:f.a.id,request:f.request(),retryDiscovery:true})
 const other=new DatabaseSync(f.path);other.exec('PRAGMA foreign_keys=ON')
 try{
  await createTripExecutor(other,{now:f.now,provider}).owner({action:'resume',tripId:trip.id,dogId:f.a.id,request:f.request(),retryDiscovery:true})
  assert.equal(calls,1)
  f.setAt('2026-12-07T04:00:00.000Z')
  await quotaAwareProvider(other,provider,f.now)('自然',1)
  assert.equal(calls,2)
 }finally{other.close()}
})
test('ordinary network failures do not extend journey past due; cross-owner cannot finalize',async t=>{
 const f=setup(t),trip=f.service.createAndStart(f.a.id,f.a.sessionId,'auto')
 let calls=0;const provider=async()=>{calls++;return {ok:false,error:{code:'NETWORK',detail:'offline',retriable:true},httpStatus:null,upstreamCode:null,fallback:null,alert:false}}
 await createAutonomyWorker(f.db,{now:f.now,provider}).tick()
 assert.equal(finalizeDegradedReturn(f.db,f.request(),trip.id,f.now),null)
 assert.throws(()=>finalizeDegradedReturn(f.db,f.request(f.b),trip.id,f.now),e=>e.code==='NOT_FOUND')
 f.setAt('2026-12-06T04:30:00.000Z');await createAutonomyWorker(f.db,{now:f.now,provider}).tick()
 assert.equal(f.service.get(trip.id,f.a.sessionId).status,'done')
 assert.equal(calls,1,'no provider I/O at due')
})
test('owned summary reveals actual peer, hides blocked pair and rejects foreign owner',async t=>{
 const f=setup(t),trip=f.service.createAndStart(f.a.id,f.a.sessionId,'auto')
 await createAutonomyWorker(f.db,{now:f.now,provider:async()=>quota()}).tick()
 const response=handleTripSummary(f.request(),trip.id,f.db);assert.equal(response.status,200)
 const summary=await response.json();assert.equal(summary.encounter.status,'met');assert.equal(typeof summary.routeId,'string')
 assert.equal(response.headers.get('cache-control'),'no-store')
 assert.equal(handleTripSummary(f.request(f.b),trip.id,f.db).status,404)
 assert.equal(typeof summary.unread,'number')
 const {blockPartner}=await import('../lib/social/relations.ts')
 f.service.createAndStart(f.b.id,f.b.sessionId,'auto')
 const incoming=f.db.prepare("SELECT id FROM exchange WHERE from_dog=? AND to_dog=? AND kind='greeting'").get(f.a.id,f.b.id)
 blockPartner(f.db,{request:f.request(f.b),dogId:f.b.id,exchangeId:incoming.id})
 const hidden=await handleTripSummary(f.request(),trip.id,f.db).json()
 assert.deepEqual(hidden.encounter,{status:'hidden'})
})
test('same route is visually stable across phases and four routes vary without claiming real place',()=>{
 const routes=['virtual-meadow','virtual-stone-path','virtual-craft-corner','virtual-postcard-corner']
 const visuals=routes.map(route=>programTripSceneFor(route,'trip-1'))
 assert.equal(new Set(visuals.map(v=>v.src)).size,4)
 assert(visuals.every(v=>v.illustrative===true))
 assert.deepEqual(programTripSceneFor(routes[0],'trip-1'),programTripSceneFor(routes[0],'trip-2'))
})
test('v16 normal successful discovery still uses original receipt and automatic share at due',async t=>{
 const f=setup(t),trip=f.service.createAndStart(f.a.id,f.a.sessionId,'auto')
 const provider=async()=>({ok:true,httpStatus:200,fetchedAt:f.now().toISOString(),items:[1,2,3].map(i=>({title:'自然观察'+i,excerpt:null,sourceUrl:`https://www.zhihu.com/question/${99000+i}`,sourceMode:'live',authorityLevel:null,voteUpCount:null}))})
 await createAutonomyWorker(f.db,{now:f.now,provider}).tick()
 assert.equal(f.db.prepare('SELECT count(*) n FROM trip_discovery_receipt').get().n,1)
 f.setAt('2026-12-06T04:30:00.000Z');await createAutonomyWorker(f.db,{now:f.now,provider}).tick()
 assert.equal(f.service.get(trip.id,f.a.sessionId).status,'done')
 assert.equal(f.db.prepare('SELECT count(*) n FROM trip_degraded_return').get().n,0)
 assert.equal(f.db.prepare('SELECT count(*) n FROM message').get().n,1)
})
