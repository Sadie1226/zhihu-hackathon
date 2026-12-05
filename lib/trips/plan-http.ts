import type { DatabaseSync } from 'node:sqlite'
import { resolveAuthContext } from '../auth/session.ts'
import { autonomyAvailable } from './autonomy-state.ts'

/** Account's durable background permission is separate from browser-session lifetime. */
export async function handleAutonomyPlan(request:Request,db:DatabaseSync):Promise<Response>{
 const headers={'Cache-Control':'no-store',Vary:'Cookie'}
 const fail=(status:number)=>Response.json({code:status===404?'NOT_FOUND':'CONFLICT',detail:status===404?'这条记录不在这里':'自主计划请求不符合约定',retriable:false},{status,headers})
 if(!autonomyAvailable(db))return fail(404)
 const initial=resolveAuthContext(request,db)
 if(!initial)return fail(404)
 try{
  const url=new URL(request.url)
  if(url.search||!['GET','POST'].includes(request.method))return fail(409)
  const dog=db.prepare('SELECT id FROM dog WHERE owner_id=? AND is_sample=0').get(initial.ownerId)
  if(!dog)return fail(404)
  const view=()=>({enabled:db.prepare('SELECT enabled FROM autonomy_plan WHERE dog_id=? AND owner_id=?').get(String(dog.id),initial.ownerId)?.enabled!==0,
   schedule:['08:00','18:00'],timezone:'Asia/Shanghai',logoutStopsPlan:false})
  if(request.method==='GET')return Response.json(view(),{headers})
  const origin=request.headers.has('host')?`${url.protocol}//${request.headers.get('host')}`:url.origin
  if(request.headers.get('sec-fetch-site')==='cross-site'||
   (request.headers.has('origin')&&request.headers.get('origin')!==origin)||
   request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')return fail(409)
  const body:unknown=await request.json()
  if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).length!==1||!('enabled' in body)||typeof body.enabled!=='boolean')return fail(409)
  db.exec('BEGIN IMMEDIATE')
  try{
   const current=resolveAuthContext(request,db)
   if(!current||current.ownerId!==initial.ownerId||current.tokenHash!==initial.tokenHash||
    !db.prepare('SELECT 1 FROM dog WHERE id=? AND owner_id=? AND is_sample=0').get(String(dog.id),initial.ownerId)){
     db.exec('ROLLBACK');return fail(404)
   }
   const at=new Date().toISOString()
   db.prepare(`INSERT INTO autonomy_plan(dog_id,owner_id,enabled,created_at,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(dog_id) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at`)
    .run(String(dog.id),initial.ownerId,body.enabled?1:0,at,at)
   db.exec('COMMIT')
  }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error}
  return Response.json(view(),{headers})
 }catch{return fail(409)}
}
