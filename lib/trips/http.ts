import type { DatabaseSync } from 'node:sqlite'
import type { TripTrigger } from '../../contracts/types.ts'
import { assertOwnedDog, assertOwnedTrip, OwnershipError, resolveAuthContext } from '../auth/session.ts'
import { createTripService, isTerminal, TripError } from './service.ts'
import { autonomyAvailable } from './autonomy-state.ts'

type Action = 'create' | 'start' | 'finish' | 'get' | 'list'
const headers = { 'Cache-Control': 'no-store', Vary: 'Cookie' }
const invalid = (detail: string): never => { throw new TripError('CONFLICT', detail) }

export async function handleTripRequest(request: Request, action: Action, id: string,
  getDatabase: () => DatabaseSync): Promise<Response> {
  try {
    const db = getDatabase()
    if(process.env.APP_DATABASE_MODE==='production-v12' && !['get','list'].includes(action)) invalid('此版本需先完成离线旅途升级，已有记录仍可查看。')
    const auth = resolveAuthContext(request, db)
    if (!auth) throw new TripError('NOT_FOUND', '这条记录不在这里')
    const url = new URL(request.url)
    const query = [...url.searchParams.keys()]
    if (query.some(key => action !== 'list' || !['limit', 'beforeSeq'].includes(key)) ||
        ['limit', 'beforeSeq'].some(key => url.searchParams.getAll(key).length > 1)) {
      invalid('请求参数不符合出行接口')
    }
    let body: Record<string, unknown> = {}
    if (action === 'create' || action === 'start' || action === 'finish') {
      const host = request.headers.get('host')
      const origin = host ? `${url.protocol}//${host}` : url.origin
      if (request.headers.get('sec-fetch-site') === 'cross-site' ||
        (request.headers.has('origin') && request.headers.get('origin') !== origin)) invalid('请求来源不匹配')
      if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        invalid('请求需要 JSON 内容')
      }
      const value: unknown = await request.json().catch(() => invalid('JSON 内容格式不正确'))
      if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('请求需要 JSON 对象')
      body = value as Record<string, unknown>
      const a6 = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='trip_reply_material'").get()
      const allowed = action === 'create' ? a6 ? ['trigger', 'requestId'] : ['trigger'] : action === 'finish' ? ['status'] : []
      if (Object.keys(body).some(key => !allowed.includes(key))) invalid('请求包含未定义字段')
      if (!resolveAuthContext(request, db)) throw new TripError('NOT_FOUND', '这条记录不在这里')
    }
    if (action === 'create' || action === 'list') assertOwnedDog(db, id, auth)
    else assertOwnedTrip(db, id, auth)
    const session = auth.ownerId
    const service = createTripService(db, { authorizeOwner(dogId, ownerId) {
      const current = resolveAuthContext(request, db)
      if (!current || current.tokenHash !== auth.tokenHash || current.ownerId !== ownerId) {
        throw new TripError('NOT_FOUND', '这条记录不在这里')
      }
      assertOwnedDog(db, dogId, current)
    } })
    let result: unknown
    switch (action) {
      case 'get': result = { trip: service.get(id, session) }; break
      case 'list': {
        const raw = url.searchParams.get('limit') ?? '10'
        if (!/^[1-9]\d{0,2}$/.test(raw)) invalid('limit 应为 1 到 100 的整数')
        const cursor = url.searchParams.get('beforeSeq')
        if (cursor !== null && (!/^[1-9]\d*$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) {
          invalid('beforeSeq 应为正整数')
        }
        result = service.listPage(id, session, Number(raw), cursor === null ? undefined : Number(cursor)); break
      }
      case 'create':
        if (typeof body.trigger !== 'string' || !['auto', 'wish', 'friend'].includes(body.trigger)) invalid('trigger 不符合契约')
        if ('requestId' in body) {
          if (body.trigger !== 'auto' || typeof body.requestId !== 'string' ||
              !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.requestId)) {
            invalid('出行请求标识不符合约定')
          }
          result = { trip: autonomyAvailable(db)?service.scheduleAndStart(id, session, `ui:${body.requestId}`):service.schedule(id, session, `ui:${body.requestId}`) }
        } else result = { trip: autonomyAvailable(db)?service.createAndStart(id, session, body.trigger as TripTrigger):service.create(id, session, body.trigger as TripTrigger) }
        break
      case 'start': result = service.start(id, session); break
      case 'finish': {
        const status = body.status
        if (typeof status !== 'string' || !isTerminal(status)) return invalid('status 不符合契约')
        if(autonomyAvailable(db) && status==='done')return invalid('归来由服务端确认，不能直接结束旅途。')
        result = service.finish(id, session, status); break
      }
    }
    return Response.json(result, { headers })
  } catch (error) {
    if (error instanceof TripError || error instanceof OwnershipError) return Response.json({ code: error.code, detail: error.message, retriable: false },
      { status: error.code === 'NOT_FOUND' ? 404 : 409, headers })
    return Response.json({ code: 'NETWORK', detail: '这次没连上，可以再试一次', retriable: true }, { status: 503, headers })
  }
}
