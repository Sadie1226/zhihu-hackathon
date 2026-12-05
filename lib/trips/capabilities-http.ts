import type { DatabaseSync } from 'node:sqlite'
import { resolveAuthContext } from '../auth/session.ts'
import { autonomyAvailable,testEarlyReturnEnabled } from './autonomy-state.ts'
import { startsOnShanghaiDay } from './service.ts'

const headers = { 'Cache-Control': 'no-store', Vary: 'Cookie' }

/** UI availability only; every write still authorizes the original request independently. */
export function handleTripCapabilities(request: Request, db: DatabaseSync): Response {
  const auth = resolveAuthContext(request, db)
  if (!auth) return Response.json({ code: 'NOT_FOUND', detail: '这条记录不在这里', retriable: false }, { status: 404, headers })
  if (request.method !== 'GET' || new URL(request.url).search) {
    return Response.json({ code: 'CONFLICT', detail: '请求不符合约定', retriable: false }, { status: 409, headers })
  }
  const advance = process.env.APP_DATABASE_MODE!=='production-v12' && Number(db.prepare('PRAGMA user_version').get()!.user_version) >= 12 &&
    !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='trip_reply_material'").get() &&
    !!db.prepare('SELECT 1 FROM dog WHERE owner_id=? AND is_sample=0').get(auth.ownerId)
  const autonomy=autonomyAvailable(db)
  const dog=autonomy&&db.prepare('SELECT id FROM dog WHERE owner_id=? AND is_sample=0').get(auth.ownerId)
  const remainingToday=dog?Math.max(0,5-startsOnShanghaiDay(db,String(dog.id),new Date().toISOString())):0
  const plan=dog?db.prepare('SELECT enabled FROM autonomy_plan WHERE dog_id=? AND owner_id=?').get(String(dog.id),auth.ownerId):null
  return Response.json({ advance, ...(autonomy ? {autonomy:true,testEarlyReturn:testEarlyReturnEnabled(db),
    dailyLimit:5,minWaitMinutes:30,schedule:['08:00','18:00'],remainingToday,planEnabled:plan?plan.enabled===1:true} : {}) }, { headers })
}
