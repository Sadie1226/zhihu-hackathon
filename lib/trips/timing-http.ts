import type { DatabaseSync } from 'node:sqlite'
import { resolveAuthContext, assertOwnedTrip } from '../auth/session.ts'
import { tripReturnDueAt } from './autonomy-state.ts'

export function handleTripTiming(request: Request, tripId: string, db: DatabaseSync): Response {
  const headers = { 'Cache-Control': 'no-store', Vary: 'Cookie' }
  const error = (status: number) => Response.json({ code: status === 404 ? 'NOT_FOUND' : 'CONFLICT',
    detail: status === 404 ? '这条记录不在这里' : '请求不符合约定', retriable: false }, { status, headers })
  if (request.method !== 'GET' || new URL(request.url).search) return error(409)
  const auth = resolveAuthContext(request, db)
  if (!auth) return error(404)
  try { assertOwnedTrip(db, tripId, auth) } catch { return error(404) }
  const row = db.prepare('SELECT status FROM trip WHERE id=?').get(tripId)!
  const serverNow = new Date().toISOString()
  const returnDueAt = tripReturnDueAt(db, tripId)
  const current = resolveAuthContext(request, db)
  if (!current || current.tokenHash !== auth.tokenHash || current.ownerId !== auth.ownerId || current.namespace !== auth.namespace) return error(404)
  try { assertOwnedTrip(db, tripId, current) } catch { return error(404) }
  return Response.json({ tripId, status: row.status, serverNow, returnDueAt,
    remainingSeconds: row.status === 'running' && returnDueAt ? Math.max(0, Math.ceil((Date.parse(returnDueAt) - Date.parse(serverNow)) / 1000)) : 0 }, { headers })
}
