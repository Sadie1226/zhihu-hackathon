import type { DatabaseSync } from 'node:sqlite'
import { TRIP_MIN_WAIT_MINUTES } from '../../contracts/types.ts'
import { TripError } from './errors.ts'

export const minimumWaitMs = TRIP_MIN_WAIT_MINUTES * 60_000
export function autonomyAvailable(db: DatabaseSync): boolean {
 return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='trip_task'").get()
}
export function registerTripTask(db: DatabaseSync, tripId:string, at:string,origin:'manual'|'autonomous'='manual',notBefore?:string) {
 if (!autonomyAvailable(db)) return
 const row=db.prepare(`SELECT t.started_at,d.owner_id,t.dog_id FROM trip t JOIN dog d ON d.id=t.dog_id
 WHERE t.id=? AND t.status='running' AND d.is_sample=0 AND d.owner_id IS NOT NULL`).get(tripId)
 if (!row || typeof row.started_at!=='string') return
 const due=new Date(Date.parse(row.started_at)+minimumWaitMs).toISOString()
 db.prepare(`INSERT OR IGNORE INTO autonomy_plan(dog_id,owner_id,created_at,updated_at) VALUES(?,?,?,?)`)
   .run(String(row.dog_id),String(row.owner_id),at,at)
 db.prepare(`INSERT OR IGNORE INTO trip_task(trip_id,owner_id,origin,return_due_at,next_attempt_at,created_at) VALUES(?,?,?,?,?,?)`)
   .run(tripId,String(row.owner_id),origin,due,notBefore??at,at)
}
export function returnIsDue(db:DatabaseSync,tripId:string,at:string):boolean {
 if (!autonomyAvailable(db)) return true
 const trip=db.prepare('SELECT started_at FROM trip WHERE id=?').get(tripId)
 if (!trip || typeof trip.started_at!=='string') return false
 const task=db.prepare('SELECT return_due_at,test_early_at FROM trip_task WHERE trip_id=?').get(tripId)
 if (task?.test_early_at && testEarlyReturnEnabled(db)) return true
 const due=tripReturnDueAt(db,tripId)
 return due!==null && Date.parse(at)>=Date.parse(due)
}
/** Same persisted due boundary for confirmation and the read-only waiting display. */
export function tripReturnDueAt(db:DatabaseSync,tripId:string):string|null {
 if(!autonomyAvailable(db))return null
 const trip=db.prepare('SELECT started_at FROM trip WHERE id=?').get(tripId)
 if(typeof trip?.started_at!=='string')return null
 const task=db.prepare('SELECT return_due_at FROM trip_task WHERE trip_id=?').get(tripId)
 const due=Math.max(Date.parse(String(task?.return_due_at??trip.started_at)),Date.parse(trip.started_at)+minimumWaitMs)
 return Number.isFinite(due)?new Date(due).toISOString():null
}
export function assertReturnDue(db:DatabaseSync,tripId:string,at:string) {
 if (!returnIsDue(db,tripId,at)) throw new TripError('CONFLICT','它还在路上，归来后再一起看发现。')
}
export function testEarlyReturnEnabled(db:DatabaseSync):boolean {
 const path=db.location()
 return process.env.NODE_ENV!=='production' && process.env.APP_IDENTITY_PROVIDER==='development' &&
 ['autonomy-v13','encounter-v14','program-gifts-v15','runtime-repair-v16'].includes(process.env.APP_DATABASE_MODE??'') && process.env.AUTONOMY_TEST_EARLY_RETURN==='1' &&
 !!path && /(?:^|[\\/])a5-development-autonomy-[a-z0-9-]+\.sqlite$/i.test(path) && autonomyAvailable(db)
}
