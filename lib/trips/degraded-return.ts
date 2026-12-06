import type { DatabaseSync } from 'node:sqlite'
import { createTripService } from './service.ts'
import { resolveTripOwnerContext } from './owner-context.ts'
import { returnIsDue } from './autonomy-state.ts'
import { TripError } from './errors.ts'
import { findContentHash } from './discovery-receipt.ts'
import type { Find } from '../../contracts/types.ts'

export function runtimeRepairAvailable(db: DatabaseSync): boolean {
 return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='trip_degraded_return' AND type='table'").get()
}
export function quotaDay(at: string): string { return new Date(Date.parse(at)+8*3600_000).toISOString().slice(0,10) }
export function quotaHeld(db: DatabaseSync, at: string): boolean {
 return runtimeRepairAvailable(db) && !!db.prepare('SELECT 1 FROM search_quota_hold WHERE day=?').get(quotaDay(at))
}
/** Trusted executor only. HTTP callers cannot elect to bypass a normal receipt. */
export function finalizeDegradedReturn(db: DatabaseSync, request: Request, tripId: string, now:()=>Date) {
 if (!runtimeRepairAvailable(db)) return null
 const initial=resolveTripOwnerContext(request,db,tripId)
 if(!initial)throw new TripError('NOT_FOUND','这条记录不在这里')
 const authorizeOwner=(dogId:string,ownerId:string)=>{
  const auth=resolveTripOwnerContext(request,db,tripId)
  if(!auth || auth.ownerId!==initial.ownerId || auth.tokenHash!==initial.tokenHash || ownerId!==auth.ownerId ||
    !db.prepare('SELECT 1 FROM dog WHERE id=? AND owner_id=? AND is_sample=0').get(dogId,ownerId))throw new TripError('NOT_FOUND','这条记录不在这里')
 }
 return createTripService(db,{now,authorizeOwner}).withFinishTransaction(tripId,initial.ownerId,(trip,transition)=>{
  if(trip.status!=='running')return trip
  if(!returnIsDue(db,tripId,now().toISOString()))return null
  if(db.prepare('SELECT 1 FROM trip_discovery_receipt WHERE trip_id=?').get(tripId))return null
  // Private immutable audit hashes only; public reads still apply current visibility.
  const finds=db.prepare(`SELECT id,trip_id AS tripId,kind,title,excerpt,source_url AS sourceUrl,
   source_mode AS sourceMode,authority_level AS authorityLevel,vote_up_count AS voteUpCount,
   asset_path AS assetPath,created_at AS createdAt FROM find WHERE trip_id=? ORDER BY id`).all(tripId) as unknown as Find[]
  const ended=transition('done')
  db.prepare('INSERT INTO trip_degraded_return(trip_id,dog_id,owner_id,reason,ended_at,finds_json) VALUES(?,?,?,?,?,?)')
   .run(tripId,trip.dogId,initial.ownerId,quotaHeld(db,now().toISOString())?'QUOTA':'SEARCH_UNAVAILABLE',ended.endedAt!,
    JSON.stringify(finds.map(find=>[find.id,findContentHash(find)])))
  return ended
 })
}
