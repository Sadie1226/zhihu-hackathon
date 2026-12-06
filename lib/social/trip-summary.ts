import type { DatabaseSync } from 'node:sqlite'
import { assertOwnedTrip } from '../auth/session.ts'
import { currentAuth,readSnapshot,privateHeaders,privateFailure,unavailable,blockedPair,sameAuth } from '../closeout/access.ts'
import { readCloseoutInbox,readCloseoutOutbox } from '../closeout/read.ts'

export type TripSummary = {
 tripId:string; routeId:string|null; degradedReason:string|null;
 encounter: {status:'met';name:string}|{status:'empty'|'pending'|'hidden'};
 gift: {status:'waiting'|'delivered';name:string}|{status:'none'|'hidden'};
 unread:number; preparation:'retry'|'ready'|'pending'
}
export function handleTripSummary(request:Request,tripId:string,db:DatabaseSync):Response {
 try{
  if(request.method!=='GET'||new URL(request.url).search)unavailable()
  const summary=readSnapshot(db,():TripSummary=>{
   const auth=currentAuth(db,request)
   try{assertOwnedTrip(db,tripId,auth)}catch{unavailable()}
   const trip=db.prepare('SELECT dog_id FROM trip WHERE id=?').get(tripId)!
   const dogId=String(trip.dog_id)
   const has=(name:string)=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
   const enc=has('trip_encounter')?db.prepare('SELECT outcome,peer_dog_id FROM trip_encounter WHERE trip_id=?').get(tripId):undefined
   let encounter:TripSummary['encounter']={status:enc?'empty':'pending'}
   if(enc?.outcome==='met'){
    const peer=db.prepare(`SELECT d.name,d.id FROM dog d LEFT JOIN owner o ON o.id=d.owner_id WHERE d.id=?
     AND ((d.is_sample=0 AND o.namespace=?) OR (d.is_sample=1 AND d.owner_id IS NULL))`).get(String(enc.peer_dog_id),auth.namespace)
    encounter=peer&&!blockedPair(db,dogId,String(peer.id))?{status:'met',name:String(peer.name)}:{status:'hidden'}
   }
   const route=has('trip_program_journey')?db.prepare('SELECT route_id FROM trip_program_journey WHERE trip_id=?').get(tripId):undefined
   const degraded=has('trip_degraded_return')?db.prepare('SELECT reason FROM trip_degraded_return WHERE trip_id=?').get(tripId):undefined
   const receipt=has('trip_gift_receipt')?db.prepare('SELECT exchange_id FROM trip_gift_receipt WHERE trip_id=?').get(tripId):undefined
   const outbox=readCloseoutOutbox(db,request,dogId)
   const giftRow=receipt?.exchange_id?outbox.exchanges.find(x=>x.id===receipt.exchange_id):undefined
   let gift:TripSummary['gift']={status:receipt?.exchange_id?'hidden':'none'}
   if(giftRow && giftRow.visibility!=='sealed' && giftRow.payload.kind==='gift')gift={status:giftRow.deliveredAt?'delivered':'waiting',name:giftRow.payload.giftName}
   const task=has('trip_task')?db.prepare('SELECT state FROM trip_task WHERE trip_id=?').get(tripId):undefined
   if(!sameAuth(auth,currentAuth(db,request)))unavailable()
   return {tripId,routeId:typeof route?.route_id==='string'?route.route_id:null,
    degradedReason:typeof degraded?.reason==='string'?degraded.reason:null,encounter,gift,
    unread:readCloseoutInbox(db,request,dogId,'arrived').unread.unread,
    preparation:task?.state==='retry'?'retry':task?.state==='waiting'||task?.state==='done'?'ready':'pending'}
  })
  return Response.json(summary,{headers:privateHeaders})
 }catch(error){return privateFailure(error)}
}
