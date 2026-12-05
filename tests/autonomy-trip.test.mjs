import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdirSync,mkdtempSync,rmSync,writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { join,resolve } from 'node:path'
import { mailboxDatabase,ownedDog,insertDog } from './helpers/mailbox-fixtures.mjs'
import { autonomyMigrations } from '../lib/db/migrations-autonomy.ts'
import { createTripService } from '../lib/trips/service.ts'
import { createAutonomyWorker } from '../lib/trips/autonomy-worker.ts'
import { createTripAdvanceHandler } from '../lib/trips/advance-http.ts'
import { handleTripRequest } from '../lib/trips/http.ts'
import { handleFindsRequest } from '../lib/trips/finds.ts'
import { handleEarlyReturn } from '../lib/trips/early-return-http.ts'
import { openAutonomyDatabase,autonomyDatabaseMode } from '../lib/db/autonomy-mode.ts'
import { openProductionDatabase } from '../lib/db/production-mode.ts'
import { createBackgroundTripScope,resolveTripOwnerContext } from '../lib/trips/owner-context.ts'
import { issueOwnerSession,revokeSession } from '../lib/auth/session.ts'
import { createB5ReturnPorts } from '../lib/messages/return-adapter.ts'
import { handleAutonomyPlan } from '../lib/trips/plan-http.ts'
import { createTripExecutor } from '../lib/trips/executor.ts'
import { createTripScheduler } from '../lib/trips/scheduler.ts'

const begin='2026-12-05T00:00:00.000Z'
const request=(owner,body,method='POST')=>new Request('http://local.test/api/trips/test',{method,
 headers:{cookie:owner.cookie,'Content-Type':'application/json'},...(method==='POST'?{body:JSON.stringify(body??{})}:{})})
function setup(t){
 const {db}=mailboxDatabase(t,autonomyMigrations),owner=ownedDog(db,'autonomous-owner')
 let at=begin
 const now=()=>new Date(at),service=createTripService(db,{now})
 let requests=0
 const provider=async query=>{requests++;return {ok:true,httpStatus:200,fetchedAt:at,items:[1,2,3].map(i=>({
  title:`面包资料${i}`,excerpt:query,sourceUrl:`https://www.zhihu.com/question/${55000+i}`,sourceMode:'live',authorityLevel:null,voteUpCount:null,
 }))}}
 return {db,owner,service,now,provider,at:value=>{at=value},requests:()=>requests}
}

test('v13 common done gate blocks all direct finish paths until actual started_at+30m; replay unchanged',t=>{
 const {db,owner,service,at}=setup(t)
 const trip=service.start(service.create(owner.id,owner.sessionId,'auto').id,owner.sessionId).trip
 assert.equal(db.prepare('SELECT return_due_at FROM trip_task WHERE trip_id=?').get(trip.id).return_due_at,'2026-12-05T00:30:00.000Z')
 at('2026-12-05T00:29:59.999Z')
 assert.throws(()=>service.finish(trip.id,owner.sessionId,'done'),{code:'CONFLICT'})
 assert.throws(()=>service.withFinishTransaction(trip.id,owner.sessionId,(_,finish)=>finish('done')),{code:'CONFLICT'})
 assert.equal(service.get(trip.id,owner.sessionId).status,'running')
 at('2026-12-05T00:30:00.000Z')
 const done=service.finish(trip.id,owner.sessionId,'done').trip
 assert.equal(done.status,'done')
 at('2026-12-05T00:31:00.000Z')
 assert.deepEqual(service.finish(trip.id,owner.sessionId,'done').trip,done)
 assert.equal(service.start(service.create(owner.id,owner.sessionId,'auto').id,owner.sessionId).trip.status,'running','no six-hour gap')
})

test('v13 HTTP create immediately starts one durable trip and same UUID replays; advance waits and finds stay private',async t=>{
 const {db,owner}=setup(t)
 const key=randomUUID(),body={trigger:'auto',requestId:key}
 const response=await handleTripRequest(request(owner,body),'create',owner.id,()=>db)
 assert.equal(response.status,200)
 const trip=(await response.json()).trip
 assert.equal(trip.status,'running')
 assert.equal((await (await handleTripRequest(request(owner,body),'create',owner.id,()=>db)).json()).trip.id,trip.id)
 assert.equal((await handleTripRequest(request(owner,{trigger:'auto',requestId:randomUUID()}),'create',owner.id,()=>db)).status,409)
 assert.equal(db.prepare('SELECT count(*) n FROM trip_task').get().n,1)
 const advance=await createTripAdvanceHandler(db)(request(owner,{}),trip.id)
 assert.equal(advance.status,200);assert.equal((await advance.json()).phase,'waiting')
 assert.deepEqual(await handleFindsRequest(request(owner,null,'GET'),trip.id,()=>db).json(),{finds:[]})
})

test('worker prepares once without a browser; before due no Message; after due returns atomically, survives replay and logout',async t=>{
 const f=setup(t),{db,owner,service,now,provider}=f
 const trip=service.start(service.create(owner.id,owner.sessionId,'auto').id,owner.sessionId).trip
 revokeSession(request(owner,{}),db)
 const worker=createAutonomyWorker(db,{now,provider,spreadMs:0})
 const first=await worker.tick()
 assert.equal(first.results[0].phase,'waiting')
 assert.ok(db.prepare('SELECT count(*) n FROM find').get().n>=3)
 assert.equal(db.prepare('SELECT count(*) n FROM message').get().n,0)
 const calls=f.requests()
 f.at('2026-12-05T00:29:59.999Z');assert.equal((await worker.tick()).results.length,0)
 f.at('2026-12-05T00:30:00.000Z')
 assert.equal((await createAutonomyWorker(db,{now,provider,spreadMs:0}).tick()).results[0].phase,'done')
 assert.equal(db.prepare('SELECT status FROM trip WHERE id=?').get(trip.id).status,'done')
 assert.equal(db.prepare('SELECT count(*) n FROM message').get().n,1)
 assert.equal(f.requests(),calls,'confirmed discovery is not searched again')
 assert.equal((await worker.tick()).results.length,0)
 assert.equal(db.prepare('SELECT count(*) n FROM message').get().n,1)
})

test('08/18 plans are persisted, missed slots skip, enabled=false prevents background work',async t=>{
 const f=setup(t),{db,owner,now,provider}=f
 db.prepare('INSERT INTO autonomy_plan(dog_id,owner_id,created_at,updated_at) VALUES(?,?,?,?)')
  .run(owner.id,owner.sessionId,'2026-12-04T00:00:00.000Z','2026-12-04T00:00:00.000Z')
 const worker=createAutonomyWorker(db,{now,provider,spreadMs:0})
 f.at('2026-12-05T00:00:00.000Z')
 assert.equal((await worker.tick()).departures,1)
 assert.equal(db.prepare('SELECT last_slot FROM autonomy_plan').get().last_slot,'2026-12-05:08:00')
 assert.equal((await worker.tick()).departures,0)
 f.at('2026-12-05T00:30:00.000Z');await worker.tick()
 f.at('2026-12-05T10:16:00.000Z');assert.equal((await worker.tick()).departures,0,'missed18:00 is not caught up')
 db.prepare('UPDATE autonomy_plan SET enabled=0').run()
 f.at('2026-12-06T00:00:00.000Z');assert.equal((await worker.tick()).departures,0)
 assert.equal(db.prepare('SELECT count(*) n FROM trip').get().n,1)
})

test('background scope cannot be forged by HTTP and plan revocation during upstream work prevents discovery commit',async t=>{
 const f=setup(t),{db,owner,now}=f
 const service=createTripService(db,{now,taskOrigin:'autonomous'})
 const trip=service.start(service.create(owner.id,owner.sessionId,'auto').id,owner.sessionId).trip
 assert.equal(resolveTripOwnerContext(new Request('http://internal.invalid/autonomy',{headers:{'x-owner':owner.sessionId}}),db),null)
 assert.throws(()=>createBackgroundTripScope(db,{tripId:trip.id,dogId:owner.id,ownerId:owner.sessionId,leaseToken:'fake'}))
 const provider=async query=>{
  db.prepare('UPDATE autonomy_plan SET enabled=0').run()
  return {ok:true,httpStatus:200,fetchedAt:begin,items:[1,2,3].map(i=>({title:`资料${i}`,excerpt:query,
   sourceUrl:`https://www.zhihu.com/question/${88000+i}`,sourceMode:'live',authorityLevel:null,voteUpCount:null}))}
 }
 const result=await createAutonomyWorker(db,{now,provider,spreadMs:0}).tick()
 assert.equal(result.results[0].phase,'retry')
 assert.equal(db.prepare('SELECT count(*) n FROM find').get().n,0)
 assert.equal(db.prepare('SELECT count(*) n FROM message').get().n,0)
})

test('autonomy runtime rejects implicit v12 upgrade and its copy remains readable by old mode',t=>{
 const root=resolve('.local/autonomy-mode');mkdirSync(root,{recursive:true})
 const folder=mkdtempSync(join(root,'pair-')),path=join(folder,'app.sqlite')
 t.after(()=>rmSync(folder,{recursive:true,force:true}))
 const original=openProductionDatabase(path);original.close()
 assert.throws(()=>openAutonomyDatabase(path),/offline migration/)
 const unchanged=openProductionDatabase(path);assert.equal(unchanged.prepare('PRAGMA user_version').get().user_version,12);unchanged.close()
 assert.equal(autonomyDatabaseMode({APP_DATABASE_MODE:'autonomy-v13',NODE_ENV:'production',APP_IDENTITY_PROVIDER:'zhihu',DATABASE_PATH:path}),true)
 assert.throws(()=>autonomyDatabaseMode({APP_DATABASE_MODE:'autonomy-v13',NODE_ENV:'production',APP_IDENTITY_PROVIDER:'development',DATABASE_PATH:path}))
})

test('test early return is rejected by production before any body or task mutation',async t=>{
 const {db,owner,service}=setup(t)
 const trip=service.start(service.create(owner.id,owner.sessionId,'auto').id,owner.sessionId).trip
 const before=db.prepare('SELECT * FROM trip_task').all()
 assert.equal((await handleEarlyReturn(request(owner,{}),trip.id,db)).status,404)
 assert.deepEqual(db.prepare('SELECT * FROM trip_task').all(),before)
})

test('independent development early return uses persisted discovery and original timestamps; replay writes once',async t=>{
 const root=resolve('.local/autonomy-early');mkdirSync(root,{recursive:true})
 const folder=mkdtempSync(join(root,'early-')),path=join(folder,'a5-development-autonomy-early.sqlite')
 const keys=['NODE_ENV','APP_IDENTITY_PROVIDER','APP_DATABASE_MODE','DATABASE_PATH','AUTONOMY_TEST_EARLY_RETURN']
 const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]))
 Object.assign(process.env,{NODE_ENV:'development',APP_IDENTITY_PROVIDER:'development',APP_DATABASE_MODE:'autonomy-v13',DATABASE_PATH:path,AUTONOMY_TEST_EARLY_RETURN:'1'})
 const db=openAutonomyDatabase(path)
 t.after(()=>{db.close();for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key]};rmSync(folder,{recursive:true,force:true})})
 const session=issueOwnerSession(db,{provider:'development',subject:'early-user'})
 insertDog(db,'early-dog',session.ownerId)
 const owner={id:'early-dog',sessionId:session.ownerId,cookie:session.setCookie.split(';',1)[0]}
 const service=createTripService(db)
 const trip=service.start(service.create(owner.id,owner.sessionId,'auto').id,owner.sessionId).trip
 const provider=async query=>({ok:true,httpStatus:200,fetchedAt:new Date().toISOString(),items:[1,2,3].map(i=>({title:`真实存储夹具${i}`,excerpt:query,
  sourceUrl:`https://www.zhihu.com/question/${77000+i}`,sourceMode:'live',authorityLevel:null,voteUpCount:null}))})
 assert.equal((await createAutonomyWorker(db,{provider}).tick()).results[0].phase,'waiting')
 const result=await handleEarlyReturn(request(owner,{}),trip.id,db)
 assert.equal(result.status,200)
 assert.equal((await result.json()).trip.status,'done')
 assert.equal(service.get(trip.id,owner.sessionId).startedAt,trip.startedAt)
 assert.ok(Date.parse(service.get(trip.id,owner.sessionId).endedAt)-Date.parse(trip.startedAt)<30*60_000)
 assert.equal((await handleEarlyReturn(request(owner,{}),trip.id,db)).status,200)
 assert.equal(db.prepare('SELECT count(*) n FROM message').get().n,1)
})

test('authenticated plan commands are read-only on GET and revoke background scope; foreign owner and cross-origin denied',async t=>{
 const f=setup(t),{db,owner,service}=f
 service.start(service.create(owner.id,owner.sessionId,'auto').id,owner.sessionId)
 const changes=()=>db.prepare('SELECT total_changes() n').get().n
 const before=changes()
 assert.equal((await (await handleAutonomyPlan(request(owner,null,'GET'),db)).json()).enabled,true)
 assert.equal(changes(),before)
 assert.equal((await handleAutonomyPlan(request(owner,{enabled:false}),db)).status,200)
 assert.equal(db.prepare('SELECT enabled FROM autonomy_plan').get().enabled,0)
 const cross=new Request('http://local.test/api/trips/plan',{method:'POST',headers:{cookie:owner.cookie,origin:'http://foreign.test','Content-Type':'application/json'},body:'{"enabled":true}'})
 assert.equal((await handleAutonomyPlan(cross,db)).status,409)
 assert.equal((await handleAutonomyPlan(new Request('http://local.test/api/trips/plan'),db)).status,404)
 revokeSession(request(owner,{}),db)
 assert.equal((await handleAutonomyPlan(request(owner,{enabled:true}),db)).status,404)
 assert.equal(db.prepare('SELECT enabled FROM autonomy_plan').get().enabled,0)
})

test('superseded lease cannot publish discovery or settle the successor task',async t=>{
 const f=setup(t),{db,owner,service,now}=f
 const trip=service.start(service.create(owner.id,owner.sessionId,'auto').id,owner.sessionId).trip
 const provider=async query=>{
  db.prepare('UPDATE trip_task SET lease_token=?,lease_until=? WHERE trip_id=?').run('successor',new Date(Date.now()+180000).toISOString(),trip.id)
  return {ok:true,httpStatus:200,fetchedAt:begin,items:[1,2,3].map(i=>({title:`资料${i}`,excerpt:query,
   sourceUrl:`https://www.zhihu.com/question/${66000+i}`,sourceMode:'live',authorityLevel:null,voteUpCount:null}))}
 }
 await createAutonomyWorker(db,{now,provider,spreadMs:0}).tick()
 const task=db.prepare('SELECT state,lease_token FROM trip_task').get()
 assert.equal(task.lease_token,'successor');assert.equal(task.state,'working')
 assert.equal(db.prepare('SELECT count(*) n FROM find').get().n,0)
 assert.equal(db.prepare('SELECT count(*) n FROM message').get().n,0)
})

test('generation failure is terminal and does not leave unbounded worker retries or fabricate Message',async t=>{
 const f=setup(t),{db,owner,service,now,provider}=f
 const trip=service.start(service.create(owner.id,owner.sessionId,'auto').id,owner.sessionId).trip
 let generations=0
 const ports={...createB5ReturnPorts(db),generationTimeoutMs:100,generate:async()=>{generations++;throw new Error('controlled upstream error')}}
 const worker=createAutonomyWorker(db,{now,provider,returnPorts:ports,spreadMs:0})
 await worker.tick();f.at('2026-12-05T00:30:00.000Z');await worker.tick()
 assert.equal(db.prepare('SELECT status FROM trip WHERE id=?').get(trip.id).status,'failed')
 assert.equal(db.prepare('SELECT state FROM trip_task').get().state,'done')
 assert.equal(db.prepare('SELECT count(*) n FROM message').get().n,0)
 await worker.tick();assert.equal(generations,1)
})

test('disabling autonomous plan still allows a new explicit manual trip to prepare and return',async t=>{
 const f=setup(t),{db,owner,service,now,provider}=f
 assert.equal((await handleAutonomyPlan(request(owner,{enabled:false}),db)).status,200)
 const trip=service.start(service.create(owner.id,owner.sessionId,'auto').id,owner.sessionId).trip
 assert.equal(db.prepare('SELECT origin FROM trip_task').get().origin,'manual')
 const worker=createAutonomyWorker(db,{now,provider,spreadMs:0})
 assert.equal((await worker.tick()).results[0].phase,'waiting')
 f.at('2026-12-05T00:30:00.000Z')
 assert.equal((await worker.tick()).results[0].phase,'done')
 assert.equal(service.get(trip.id,owner.sessionId).status,'done')
 assert.equal(db.prepare('SELECT count(*) n FROM message').get().n,1)
})

test('both approved08/18 slots start once; upstream spreading does not move the departure timestamp',async t=>{
 const f=setup(t),{db,owner,now,provider}=f
 db.prepare('INSERT INTO autonomy_plan(dog_id,owner_id,created_at,updated_at) VALUES(?,?,?,?)')
 .run(owner.id,owner.sessionId,'2026-12-04T00:00:00.000Z','2026-12-04T00:00:00.000Z')
 const worker=createAutonomyWorker(db,{now,provider})
 assert.equal((await worker.tick()).departures,1)
 let trip=db.prepare('SELECT started_at FROM trip ORDER BY seq DESC LIMIT 1').get()
 assert.equal(trip.started_at,begin,'search spreading cannot shift actual departure')
 f.at('2026-12-05T00:05:00.000Z');await worker.tick()
 f.at('2026-12-05T00:30:00.000Z');await worker.tick()
 f.at('2026-12-05T10:00:00.000Z');assert.equal((await worker.tick()).departures,1)
 trip=db.prepare('SELECT started_at FROM trip ORDER BY seq DESC LIMIT 1').get()
 assert.equal(trip.started_at,'2026-12-05T10:00:00.000Z')
 assert.equal((await worker.tick()).departures,0)
 assert.equal(db.prepare('SELECT count(*) n FROM trip').get().n,2)
 assert.equal(db.prepare('SELECT origin FROM trip_task LIMIT 1').get().origin,'autonomous')
})

test('overlapping ticks claim one task and perform one network discovery',async t=>{
 const f=setup(t),{db,owner,service,now}=f
 service.start(service.create(owner.id,owner.sessionId,'auto').id,owner.sessionId)
 let release,entered,requests=0
 const gate=new Promise(resolve=>{release=resolve}),seen=new Promise(resolve=>{entered=resolve})
 const provider=async query=>{requests++;entered();await gate;return {ok:true,httpStatus:200,fetchedAt:begin,items:[1,2,3].map(i=>({title:`并发资料${i}`,excerpt:query,
 sourceUrl:`https://www.zhihu.com/question/${44000+i}`,sourceMode:'live',authorityLevel:null,voteUpCount:null}))}}
 const worker=createAutonomyWorker(db,{now,provider,spreadMs:0})
 const first=worker.tick();await seen
 assert.equal((await createAutonomyWorker(db,{now,provider,spreadMs:0}).tick()).results.length,0)
 release();assert.equal((await first).results[0].phase,'waiting')
 assert.equal(requests,1)
 assert.equal(db.prepare('SELECT count(*) n FROM trip').get().n,1)
 assert.equal(db.prepare('SELECT count(*) n FROM trip_discovery_receipt').get().n,1)
})

test('search failures back off and terminate after12 attempts without fabricated discoveries',async t=>{
 const f=setup(t),{db,owner,service,now}=f
 const trip=service.start(service.create(owner.id,owner.sessionId,'auto').id,owner.sessionId).trip
 let requests=0
 const provider=async()=>{requests++;return {ok:false,httpStatus:503,alert:false,error:{code:'NETWORK',detail:'受控断网',retriable:true}}}
 const worker=createAutonomyWorker(db,{now,provider,spreadMs:0})
 for(let i=0;i<12;i++){f.at(new Date(Date.parse(begin)+i*16*60_000).toISOString());await worker.tick()}
 assert.equal(requests,12)
 assert.equal(service.get(trip.id,owner.sessionId).status,'timeout')
 assert.equal(db.prepare('SELECT state,attempts FROM trip_task').get().state,'done')
 assert.equal(db.prepare('SELECT attempts FROM trip_task').get().attempts,12)
 assert.equal(db.prepare('SELECT count(*) n FROM find').get().n,0)
 assert.equal(db.prepare('SELECT count(*) n FROM message').get().n,0)
 await worker.tick();assert.equal(requests,12)
})

test('auto schedule/start/task are one transaction: registration fault leaves no pending orphan and same slot retries',async t=>{
 const f=setup(t),{db,owner,now,provider}=f
 db.prepare('INSERT INTO autonomy_plan(dog_id,owner_id,created_at,updated_at) VALUES(?,?,?,?)')
 .run(owner.id,owner.sessionId,'2026-12-04T00:00:00.000Z','2026-12-04T00:00:00.000Z')
 db.exec("CREATE TRIGGER injected_task_crash BEFORE INSERT ON trip_task BEGIN SELECT RAISE(ABORT,'controlled crash before task commit'); END")
 await assert.rejects(createAutonomyWorker(db,{now,provider,spreadMs:0}).tick(),/controlled crash/)
 assert.equal(db.prepare('SELECT count(*) n FROM trip').get().n,0)
 assert.equal(db.prepare('SELECT count(*) n FROM trip_task').get().n,0)
 assert.equal(db.prepare('SELECT last_slot FROM autonomy_plan').get().last_slot,null)
 db.exec('DROP TRIGGER injected_task_crash')
 assert.equal((await createAutonomyWorker(db,{now,provider,spreadMs:0}).tick()).departures,1)
 assert.equal(db.prepare('SELECT status FROM trip').get().status,'running')
 assert.equal(db.prepare('SELECT count(*) n FROM trip_task').get().n,1)
})

test('single-trip background capability rejects omitted/foreign trip and create/schedule before mutation',async t=>{
 const f=setup(t),{db,owner,service,now,provider}=f
 const trip=service.start(service.create(owner.id,owner.sessionId,'auto').id,owner.sessionId).trip
 db.prepare("UPDATE trip_task SET state='working',lease_token='exact-scope',lease_until=?").run(new Date(Date.now()+100000).toISOString())
 const capability=createBackgroundTripScope(db,{tripId:trip.id,dogId:owner.id,ownerId:owner.sessionId,leaseToken:'exact-scope'})
 service.finish(trip.id,owner.sessionId,'timeout')
 assert.equal(resolveTripOwnerContext(capability,db),null)
 assert.equal(resolveTripOwnerContext(capability,db,'another-trip'),null)
 await assert.rejects(createTripExecutor(db,{now,provider}).owner({action:'create',dogId:owner.id,request:capability}),{code:'NOT_FOUND'})
 await assert.rejects(createTripScheduler(db,{now}).owner({dogId:owner.id,intentId:'forbidden-new',request:capability}),{code:'NOT_FOUND'})
 assert.equal(db.prepare('SELECT count(*) n FROM trip').get().n,1)
 assert.equal(db.prepare('SELECT count(*) n FROM trip_task').get().n,1)
})

for(const status of ['failed','timeout'])test(`public ${status} finish never returns prepared private finds`,async t=>{
 const f=setup(t),{db,owner,service,now,provider}=f
 const trip=service.start(service.create(owner.id,owner.sessionId,'auto').id,owner.sessionId).trip
 await createAutonomyWorker(db,{now,provider,spreadMs:0}).tick()
 assert.ok(db.prepare('SELECT count(*) n FROM find').get().n>=3)
 const response=await handleTripRequest(request(owner,{status}),'finish',trip.id,()=>db)
 assert.equal(response.status,200)
 const body=await response.json()
 assert.equal(body.trip.status,status);assert.deepEqual(body.finds,[])
 assert.equal(body.message,null)
})

test('v13 public manual create/start/task commits atomically; failed registration creates no orphan and same UUID retries',async t=>{
 const {db,owner}=setup(t),key=randomUUID()
 db.exec("CREATE TRIGGER injected_manual_task BEFORE INSERT ON trip_task BEGIN SELECT RAISE(ABORT,'controlled registration fault'); END")
 assert.equal((await handleTripRequest(request(owner,{trigger:'auto',requestId:key}),'create',owner.id,()=>db)).status,503)
 assert.equal(db.prepare('SELECT count(*) n FROM trip').get().n,0)
 assert.equal(db.prepare('SELECT count(*) n FROM trip_task').get().n,0)
 assert.equal(db.prepare('SELECT count(*) n FROM trip_snapshot').get().n,0)
 db.exec('DROP TRIGGER injected_manual_task')
 const response=await handleTripRequest(request(owner,{trigger:'auto',requestId:key}),'create',owner.id,()=>db)
 assert.equal(response.status,200);assert.equal((await response.json()).trip.status,'running')
 assert.equal(db.prepare('SELECT count(*) n FROM trip').get().n,1)
 assert.equal(db.prepare('SELECT count(*) n FROM trip_task').get().n,1)
})

test('actual standalone worker CLI resolves protocol core under default Node conditions and prepares controlled upstream results',t=>{
 const root=resolve('.local/autonomy-cli');mkdirSync(root,{recursive:true})
 const folder=mkdtempSync(join(root,'cli-')),path=join(folder,'a5-development-autonomy-cli.sqlite'),hook=join(folder,'controlled-fetch.mjs')
 const keys=['NODE_ENV','APP_IDENTITY_PROVIDER','APP_DATABASE_MODE','DATABASE_PATH']
 const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]))
 const env={NODE_ENV:'development',APP_IDENTITY_PROVIDER:'development',APP_DATABASE_MODE:'autonomy-v13',DATABASE_PATH:path}
 Object.assign(process.env,env)
 const db=openAutonomyDatabase(path)
 t.after(()=>{db.close();for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key]};rmSync(folder,{recursive:true,force:true})})
 const session=issueOwnerSession(db,{provider:'development',subject:'cli-user'})
 insertDog(db,'cli-dog',session.ownerId)
 const service=createTripService(db)
 const trip=service.start(service.create('cli-dog',session.ownerId,'auto').id,session.ownerId).trip
 writeFileSync(hook,`globalThis.fetch=async url=>{
  if(!String(url).startsWith('https://developer.zhihu.com/api/v1/content/zhihu_search?'))throw new Error('Unexpected upstream');
  return Response.json({Code:0,Data:{Items:[1,2,3].map(i=>({Title:'CLI controlled '+i,ContentText:'controlled source',Url:'https://www.zhihu.com/question/'+(99000+i)}))}})
 }`)
 const child=spawnSync(process.execPath,['--import',pathToFileURL(hook).href,'scripts/autonomy/worker.mjs','--once'],{
  cwd:resolve('.'),encoding:'utf8',timeout:20000,env:{...process.env,...env,ZHIHU_ACCESS_SECRET:'synthetic-cli-test-only',NODE_OPTIONS:''},
 })
 assert.equal(child.status,0,child.stderr)
 const output=JSON.parse(child.stdout.trim().split('\n').at(-1))
 assert.deepEqual(output.phases,['waiting'])
 assert.ok(db.prepare('SELECT count(*) n FROM find WHERE trip_id=?').get(trip.id).n>=3)
 assert.equal(db.prepare('SELECT count(*) n FROM message').get().n,0)
 assert.equal(db.prepare('SELECT last_error FROM trip_task WHERE trip_id=?').get(trip.id).last_error,null)
 assert.doesNotMatch(child.stdout+child.stderr,/synthetic-cli-test-only/)
})
