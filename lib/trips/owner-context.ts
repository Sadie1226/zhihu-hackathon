import type { DatabaseSync } from 'node:sqlite'
import { resolveAuthContext } from '../auth/session.ts'
import type { AuthContext } from '../auth/session.ts'

type Capability = { db:DatabaseSync; dogId:string; tripId:string; ownerId:string; leaseToken:string }
const backgroundScopes = new WeakMap<Request,Capability>()
export const isBackgroundTripScope=(request:Request):boolean=>backgroundScopes.has(request)

/** Only a worker holding this task's current lease can mint an in-process scope.
 * No cookie, HTTP header, body or owner ID is accepted as a worker credential. */
export function createBackgroundTripScope(db:DatabaseSync, input:Omit<Capability,'db'>):Request {
 const request=new Request('http://internal.invalid/autonomy')
 backgroundScopes.set(request,{db,...input})
 if (!resolveTripOwnerContext(request,db,input.tripId)) throw new Error('Inactive background task capability')
 return request
}

export function resolveTripOwnerContext(request:Request,database:DatabaseSync|(()=>DatabaseSync),tripId?:string):AuthContext|null {
 const capability=backgroundScopes.get(request)
 if (!capability) return resolveAuthContext(request,database)
 const db=typeof database==='function'?database():database
 if (db!==capability.db) return null
 if(tripId===undefined || capability.tripId!==tripId)return null
 const row=db.prepare(`SELECT o.namespace FROM trip_task j JOIN trip t ON t.id=j.trip_id
 JOIN dog d ON d.id=t.dog_id JOIN owner o ON o.id=d.owner_id
 JOIN autonomy_plan p ON p.dog_id=d.id AND p.owner_id=o.id
 WHERE j.trip_id=? AND t.dog_id=? AND j.owner_id=? AND d.owner_id=? AND d.is_sample=0
 AND (j.origin='manual' OR p.enabled=1) AND j.lease_token=? AND j.state='working' AND j.lease_until>?`)
 .get(capability.tripId,capability.dogId,capability.ownerId,capability.ownerId,capability.leaseToken,new Date().toISOString())
 if (!row || !['development','zhihu'].includes(String(row.namespace))) return null
 return {ownerId:capability.ownerId,namespace:row.namespace as AuthContext['namespace'],tokenHash:`worker:${capability.leaseToken}`}
}
