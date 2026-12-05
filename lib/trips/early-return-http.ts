import type { DatabaseSync } from 'node:sqlite'
import { resolveAuthContext,assertOwnedTrip } from '../auth/session.ts'
import { testEarlyReturnEnabled } from './autonomy-state.ts'
import { createTripAdvanceHandler } from './advance-http.ts'

/** Explicit isolated development only. Production rejects before reading request body. */
export async function handleEarlyReturn(request:Request,tripId:string,db:DatabaseSync):Promise<Response> {
 const headers={'Cache-Control':'no-store',Vary:'Cookie'}
 if(!testEarlyReturnEnabled(db))return Response.json({code:'NOT_FOUND',detail:'这条记录不在这里',retriable:false},{status:404,headers})
 try{
  const url=new URL(request.url),origin=request.headers.has('host')?`${url.protocol}//${request.headers.get('host')}`:url.origin
  if(request.method!=='POST'||url.search||request.headers.get('sec-fetch-site')==='cross-site'||
   (request.headers.has('origin')&&request.headers.get('origin')!==origin)||
   request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')throw new Error('Invalid request')
  const auth=resolveAuthContext(request,db);if(!auth)throw new Error('Missing owner')
  const body:unknown=await request.json()
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length)throw new Error('Invalid body')
  db.exec('BEGIN IMMEDIATE')
  try{
   if(resolveAuthContext(request,db)?.tokenHash!==auth.tokenHash)throw new Error('Owner changed')
   assertOwnedTrip(db,tripId,auth)
   db.prepare(`UPDATE trip_task SET test_early_at=COALESCE(test_early_at,?),next_attempt_at=?
    WHERE trip_id=? AND owner_id=?`).run(new Date().toISOString(),new Date().toISOString(),tripId,auth.ownerId)
   db.exec('COMMIT')
  }catch(error){db.exec('ROLLBACK');throw error}
  const advance=new Request(request.url,{method:'POST',headers:request.headers,body:'{}'})
  return createTripAdvanceHandler(db)(advance,tripId)
 }catch{return Response.json({code:'CONFLICT',detail:'这次测试请求未完成。',retriable:false},{status:409,headers})}
}
