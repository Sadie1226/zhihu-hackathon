import { finalizeDegradedReturn, runtimeRepairAvailable } from './degraded-return.ts'
import type { DatabaseSync } from 'node:sqlite'
import { resolveAuthContext, assertOwnedTrip } from '../auth/session.ts'
import { createB5ReturnPorts } from '../messages/return-adapter.ts'
import { createTripExecutor } from './executor.ts'
import { createTripReturn } from './return.ts'
import { TripError } from './errors.ts'
import type { SearchProvider } from './search-proof.ts'
import { returnIsDue, autonomyAvailable } from './autonomy-state.ts'

const headers = { 'Cache-Control': 'no-store', Vary: 'Cookie' }
type Options = { provider?: SearchProvider; now?: () => Date }

/** Trusted server options only; HTTP callers cannot supply observations, search results or material IDs. */
export function createTripAdvanceHandler(db: DatabaseSync, options: Options = {}) {
  return async (request: Request, tripId: string): Promise<Response> => {
    try {
      if(process.env.APP_DATABASE_MODE==='production-v12')throw new TripError('CONFLICT','需先完成离线旅途升级。')
      const url = new URL(request.url)
      const origin = request.headers.has('host') ? `${url.protocol}//${request.headers.get('host')}` : url.origin
      if (request.method !== 'POST' || url.search || request.headers.get('sec-fetch-site') === 'cross-site' ||
          (request.headers.has('origin') && request.headers.get('origin') !== origin) ||
          request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        throw new TripError('CONFLICT', '出行请求不符合约定')
      }
      const initial = resolveAuthContext(request, db)
      if (!initial) throw new TripError('NOT_FOUND', '这条记录不在这里')
      const body: unknown = await request.json()
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) {
        throw new TripError('CONFLICT', '出行请求不接受客户端选择依据')
      }
      const current = resolveAuthContext(request, db)
      if (!current || current.tokenHash !== initial.tokenHash) throw new TripError('NOT_FOUND', '这条记录不在这里')
      assertOwnedTrip(db, tripId, current)
      const currentTrip = db.prepare('SELECT status,started_at FROM trip WHERE id=?').get(tripId)!
      if (autonomyAvailable(db) && currentTrip.status==='running' &&
          !returnIsDue(db,tripId,(options.now?.()??new Date()).toISOString())) {
        // Background preparation owns discovery; an impatient browser cannot force a return.
        const { createTripService } = await import('./service.ts')
        return Response.json({trip:createTripService(db).get(tripId,current.ownerId),phase:'waiting'},{headers})
      }
      const trip = db.prepare('SELECT dog_id FROM trip WHERE id=?').get(tripId)!
      const executor = createTripExecutor(db, options)
      const discovery = await executor.owner({ action: 'resume', tripId, dogId: String(trip.dog_id), request, retryDiscovery: true })
      if(runtimeRepairAvailable(db) && discovery.status!=='complete' && discovery.trip.status==='running'){
        const ended=finalizeDegradedReturn(db,request,tripId,options.now??(()=>new Date()))
        if(ended)return Response.json({trip:ended,phase:'degraded-return'},{headers})
      }
      if (discovery.status === 'search-error') {
        return Response.json({ code: discovery.error.code, detail: '路上的发现暂时没读到，可以重新读取。', retriable: true }, { status: 503, headers })
      }
      if (discovery.status !== 'complete' && discovery.trip.status !== 'done') {
        return Response.json({ trip: discovery.trip, phase: discovery.status }, { headers })
      }
      const ports = createB5ReturnPorts(db)
      const returned = await createTripReturn(db, { ...ports, now: options.now, generationTimeoutMs: 15000 })
        .owner({ tripId, dogId: discovery.trip.dogId, request })
      return Response.json({ trip: returned.trip, phase: returned.status }, { headers })
    } catch (error) {
      const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : 'NETWORK'
      const status = code === 'NOT_FOUND' ? 404 : code === 'CONFLICT' || error instanceof SyntaxError ? 409 : 503
      return Response.json({ code: status === 409 ? 'CONFLICT' : status === 404 ? 'NOT_FOUND' : 'NETWORK',
        detail: status === 404 ? '这条记录不在这里' : '这次出行暂时没完成，可以重新读取。', retriable: status === 503 }, { status, headers })
    }
  }
}
