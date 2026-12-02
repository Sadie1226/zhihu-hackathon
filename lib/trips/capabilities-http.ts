import type { DatabaseSync } from 'node:sqlite'
import { resolveAuthContext } from '../auth/session.ts'

const headers = { 'Cache-Control': 'no-store', Vary: 'Cookie' }

/** UI availability only; every write still authorizes the original request independently. */
export function handleTripCapabilities(request: Request, db: DatabaseSync): Response {
  const auth = resolveAuthContext(request, db)
  if (!auth) return Response.json({ code: 'NOT_FOUND', detail: '这条记录不在这里', retriable: false }, { status: 404, headers })
  if (request.method !== 'GET' || new URL(request.url).search) {
    return Response.json({ code: 'CONFLICT', detail: '请求不符合约定', retriable: false }, { status: 409, headers })
  }
  const advance = Number(db.prepare('PRAGMA user_version').get()!.user_version) >= 12 &&
    !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='trip_reply_material'").get() &&
    !!db.prepare('SELECT 1 FROM dog WHERE owner_id=? AND is_sample=0').get(auth.ownerId)
  return Response.json({ advance }, { headers })
}
