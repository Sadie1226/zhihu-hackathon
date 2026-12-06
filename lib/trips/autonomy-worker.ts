import { finalizeDegradedReturn, runtimeRepairAvailable } from './degraded-return.ts'
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { createB5ReturnPorts } from '../messages/return-adapter.ts'
import { createTripExecutor } from './executor.ts'
import { createTripReturn } from './return.ts'
import { createTripService, isTerminal,scheduledOwnerTripId } from './service.ts'
import { createBackgroundTripScope,resolveTripOwnerContext } from './owner-context.ts'
import { autonomyAvailable, returnIsDue } from './autonomy-state.ts'

type Options = {
 now?:()=>Date
 provider?:NonNullable<Parameters<typeof createTripExecutor>[1]>['provider']
 returnPorts?:Omit<Parameters<typeof createTripReturn>[1],'now'>
 /** Defaults 5 minutes. Tests may set 0 without changing production schedule. */
 spreadMs?:number
 batchSize?:number
}
type Task = { trip_id:string;dog_id:string;owner_id:string;attempts:number;return_due_at:string;started_at:string;token:string }

function transaction<T>(db:DatabaseSync,fn:()=>T):T {
 db.exec('BEGIN IMMEDIATE')
 try {const result=fn();db.exec('COMMIT');return result}
 catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error}
}
function slotAt(now:Date) {
 const shanghai=new Date(now.getTime()+8*3600_000)
 const date=shanghai.toISOString().slice(0,10)
 const hour=shanghai.getUTCHours()
 if(hour<8)return null
 const hh=hour<18?'08':'18'
 const instant=Date.parse(`${date}T${hh}:00:00+08:00`)
 return {key:`${date}:${hh}:00`,instant}
}

/** One bounded tick. Durable SQLite leases also protect accidental overlapping invocations. */
export function createAutonomyWorker(db:DatabaseSync,options:Options={}) {
 if(!autonomyAvailable(db))throw new Error('Autonomy v13 is required')
 const now=options.now??(()=>new Date())
 const spreadMs=options.spreadMs??300_000
 if(!Number.isSafeInteger(spreadMs)||spreadMs<0||spreadMs>300_000)throw new Error('Invalid schedule spread')
 const batch=options.batchSize??20
 if(!Number.isSafeInteger(batch)||batch<1||batch>100)throw new Error('Invalid batch size')
 function prepareDepartures(at:string) {
   db.prepare(`INSERT OR IGNORE INTO autonomy_plan(dog_id,owner_id,created_at,updated_at)
    SELECT id,owner_id,?,? FROM dog WHERE is_sample=0 AND owner_id IS NOT NULL`).run(at,at)
   const slot=slotAt(new Date(at));if(!slot)return 0
   let departures=0
   const plans=db.prepare(`SELECT p.* FROM autonomy_plan p JOIN dog d ON d.id=p.dog_id AND d.owner_id=p.owner_id
    WHERE p.enabled=1 AND d.is_sample=0 AND (p.last_slot IS NULL OR p.last_slot<?) ORDER BY p.dog_id LIMIT ?`).all(slot.key,batch)
   for(const plan of plans){
    const dogId=String(plan.dog_id),ownerId=String(plan.owner_id)
    // Recover an already accepted old two-transaction scheduled intent, even
    // when its original slot has passed. Empty missed slots still never catch up.
    const pending=db.prepare("SELECT id,created_at FROM trip WHERE dog_id=? AND status='pending' AND trigger='auto'").get(dogId)
    if(pending){
      const date=new Date(Date.parse(String(pending.created_at))+8*3600_000).toISOString().slice(0,10)
      const acceptedSlot=['08','18'].map(h=>`${date}:${h}:00`).find(key=>
       scheduledOwnerTripId(ownerId,dogId,`auto:${key}`)===pending.id)
      if(acceptedSlot){
       const recovery=createTripService(db,{now,taskOrigin:'autonomous',authorizeOwner(targetDog,targetOwner){
        if(targetDog!==dogId||targetOwner!==ownerId||!db.prepare('SELECT 1 FROM autonomy_plan WHERE dog_id=? AND owner_id=? AND enabled=1').get(dogId,ownerId))throw new Error('Plan revoked')
       }})
       recovery.start(String(pending.id),ownerId)
       db.prepare('UPDATE autonomy_plan SET last_slot=?,updated_at=? WHERE dog_id=?').run(slot.key,at,dogId)
       departures++;continue
      }
    }
    const jitter=spreadMs?parseInt(createHash('sha256').update(`${dogId}:${slot.key}`).digest('hex').slice(0,8),16)%(spreadMs+1):0
    // Never catch up stale slots or slots preceding adoption/enrolment.
    if(Date.parse(at)-slot.instant>15*60_000 || Date.parse(String(plan.created_at))>slot.instant){
      db.prepare('UPDATE autonomy_plan SET last_slot=?,updated_at=? WHERE dog_id=? AND enabled=1').run(slot.key,at,dogId);continue
    }
    const authorizeOwner=(targetDog:string,targetOwner:string)=>{
      if(targetDog!==dogId||targetOwner!==ownerId||!db.prepare(`SELECT 1 FROM autonomy_plan p JOIN dog d ON d.id=p.dog_id
       WHERE p.dog_id=? AND p.owner_id=? AND p.enabled=1 AND d.owner_id=? AND d.is_sample=0`).get(dogId,ownerId,ownerId))throw new Error('Autonomous scope revoked')
    }
    try {
      // Depart at the approved nominal slot. Spread upstream search, not the departure time.
      const taskNotBefore=new Date(Math.max(Date.parse(at),slot.instant+jitter)).toISOString()
      const lifecycle=createTripService(db,{now,authorizeOwner,taskOrigin:'autonomous',taskNotBefore})
      lifecycle.scheduleAndStart(dogId,ownerId,`auto:${slot.key}`)
      departures++
      db.prepare('UPDATE autonomy_plan SET last_slot=?,updated_at=? WHERE dog_id=?').run(slot.key,at,dogId)
    }catch(error){
      // Active-trip/quota conflicts consume this slot, never queue a burst after return.
      if(typeof error==='object'&&error&&'code' in error&&error.code==='CONFLICT'){
       db.prepare('UPDATE autonomy_plan SET last_slot=?,updated_at=? WHERE dog_id=?').run(slot.key,at,dogId)
      }else throw error
    }
   }
   return departures
 }
 function claim(at:string) {
  return transaction(db,()=>{
   const realAt=new Date().toISOString()
   const row=db.prepare(`SELECT j.*,t.dog_id,t.status,t.started_at FROM trip_task j JOIN trip t ON t.id=j.trip_id
    JOIN autonomy_plan p ON p.dog_id=t.dog_id AND p.owner_id=j.owner_id
    WHERE j.state IN ('queued','working','waiting','retry') AND j.next_attempt_at<=?
    AND (j.lease_until IS NULL OR j.lease_until<=?) AND (j.origin='manual' OR p.enabled=1) ORDER BY j.next_attempt_at,j.trip_id LIMIT 1`).get(at,realAt)
   if(!row)return null
   const token=randomUUID(),until=new Date(Date.now()+180_000).toISOString()
   db.prepare(`UPDATE trip_task SET state='working',lease_token=?,lease_until=? WHERE trip_id=?`).run(token,until,String(row.trip_id))
   return {...row,token} as Task
  })
 }
 async function tick() {
  const at=now().toISOString(),departures=prepareDepartures(at)
  const results:{tripId:string;phase:string}[]=[]
  for(let i=0;i<batch;i++){
   const task=claim(at);if(!task)break
   const tripId=String(task.trip_id),dogId=String(task.dog_id),ownerId=String(task.owner_id)
   let phase='retry',next=new Date(Date.parse(at)+60_000).toISOString(),errorCode:string|null=null
   let attempts=Number(task.attempts)
   try{
    const request=createBackgroundTripScope(db,{tripId,dogId,ownerId,leaseToken:task.token})
    const discovery=await createTripExecutor(db,{provider:options.provider,now}).owner({action:'resume',tripId,dogId,request,retryDiscovery:true})
    if(isTerminal(discovery.trip.status)){phase='done'}
    else if(discovery.status==='complete'){
      if(!returnIsDue(db,tripId,at)){phase='waiting';next=String(task.return_due_at)}
      else{
       const ports=options.returnPorts??{...createB5ReturnPorts(db),generationTimeoutMs:15000}
       const result=await createTripReturn(db,{...ports,now}).owner({tripId,dogId,request})
       phase=isTerminal(result.trip.status)?'done':'retry'
      }
    }else{attempts++;errorCode=discovery.status
      if(runtimeRepairAvailable(db) && returnIsDue(db,tripId,at)){
       const ended=finalizeDegradedReturn(db,request,tripId,now);if(ended)phase='done'
      }
    }
    if(!runtimeRepairAvailable(db)&&phase==='retry'&&(attempts>=12||Date.parse(at)-Date.parse(String(task.started_at))>24*3600_000)){
      const lifecycle=createTripService(db,{now,authorizeOwner(){
       // Recheck task capability inside the final lock through the executor boundary.
       if(!resolveTripOwnerContext(request,db,tripId))throw new Error('Lease or background permission lost')
      }})
      lifecycle.finish(tripId,ownerId,'timeout');phase='done'
    }
   }catch(error){
    attempts++;errorCode=typeof error==='object'&&error&&'code' in error?String(error.code):'WORKER_ERROR'
    if(!runtimeRepairAvailable(db)&&attempts>=12){
      try{
       const request=createBackgroundTripScope(db,{tripId,dogId,ownerId,leaseToken:task.token})
       createTripService(db,{now,authorizeOwner(){if(!resolveTripOwnerContext(request,db,tripId))throw new Error('Scope revoked')}})
        .finish(tripId,ownerId,'timeout')
       phase='done'
      }catch{phase='stopped'}
    }
   }
   if(phase==='retry')next=new Date(Date.parse(at)+Math.min(900_000,60_000*2**Math.min(attempts,4))).toISOString()
   if(runtimeRepairAvailable(db) && phase==='retry' && !returnIsDue(db,tripId,at))next=new Date(Math.min(Date.parse(next),Date.parse(task.return_due_at))).toISOString()
   // Only the same lease can settle; a restarted successor owns its own state.
   db.prepare(`UPDATE trip_task SET state=?,attempts=?,next_attempt_at=?,lease_token=NULL,lease_until=NULL,last_error=?
     WHERE trip_id=? AND lease_token=?`).run(phase,attempts,next,errorCode,tripId,task.token)
   results.push({tripId,phase})
  }
  return {at,departures,results}
 }
 return {tick}
}
