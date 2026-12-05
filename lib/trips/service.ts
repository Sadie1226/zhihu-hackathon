import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { TRIPS_PER_DAY_MAX } from '../../contracts/types.ts'
import { registerTripTask, assertReturnDue,autonomyAvailable } from './autonomy-state.ts'
import type { Trip, TripStatus, TripTrigger, Find, Exchange } from '../../contracts/types.ts'
import type { CloseoutTripPageResponse } from '../../contracts/closeout.ts'
import { deliverOnTripStart } from '../mailbox/deliver.mjs'
import { selectActiveWish } from '../wishes/contract.ts'
import { bindDepartureSnapshot } from './departure-snapshot.ts'
import { TripError } from './errors.ts'
import { seedIntentTripId } from './seed-event-scope.ts'
import { readBlockedTopics } from './find-scope.ts'
import { blockedBy } from './search-proof.ts'

const scheduledOwnerPrefix = 'trip_owner_schedule_v1_'
const serviceTransactions = new WeakSet<DatabaseSync>()
export function scheduledOwnerTripId(ownerId:string,dogId:string,intentId:string):string {
  return scheduledOwnerPrefix+createHash('sha256').update(JSON.stringify([ownerId,dogId,intentId])).digest('hex')
}

export { TripError } from './errors.ts'
const conflict = (detail: string): never => { throw new TripError('CONFLICT', detail) }
const missing = (): never => { throw new TripError('NOT_FOUND', '这条记录不在这里') }
export type TerminalStatus = Extract<TripStatus, 'done' | 'failed' | 'timeout'>
export const isTerminal = (status: string): status is TerminalStatus =>
  status === 'done' || status === 'failed' || status === 'timeout'

type TripRow = {
  id: string; dog_id: string; seq: number; status: TripStatus; trigger: TripTrigger
  created_at: string; started_at: string | null; ended_at: string | null; wish_id: string | null
}
function tripDto(row: TripRow): Trip {
  return { id: row.id, dogId: row.dog_id, seq: row.seq, status: row.status, trigger: row.trigger,
    createdAt: row.created_at, startedAt: row.started_at, endedAt: row.ended_at, wishId: row.wish_id }
}

/** Synchronous callbacks only: the write lock spans ownership, policy, state and delivery. */
function transaction<T>(db: DatabaseSync, action: () => T): T {
  // Only an outer transaction started by this module may compose lifecycle calls.
  // Caller-owned transactions still fail closed instead of being committed here.
  if(db.isTransaction && serviceTransactions.has(db))return action()
  db.exec('BEGIN IMMEDIATE')
  serviceTransactions.add(db)
  try {
    const value = action()
    db.exec('COMMIT')
    return value
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  } finally {serviceTransactions.delete(db)}
}

/** Asia/Shanghai calendar day. Pending does not consume quota; every actual start does. */
export function startsOnShanghaiDay(db: DatabaseSync, dogId: string, at: string): number {
  return Number(db.prepare(`SELECT COUNT(*) n FROM trip WHERE dog_id = ?
    AND started_at IS NOT NULL AND date(started_at, '+8 hours') = date(?, '+8 hours')`).get(dogId, at)!.n)
}

type TripOptions = {
  /** Trusted producer only. Browser create handlers always use the manual default. */
  taskOrigin?: 'manual'|'autonomous'
  taskNotBefore?: string
  now?: () => Date
  newId?: () => string
  authorizeOwner?: (dogId: string, ownerId: string) => void
}
type OwnerScope = { kind: 'owner'; sessionId: string }
type SampleScope = { kind: 'sample'; dogId: string; tripId: string }
type TripScope = OwnerScope | SampleScope
type FinishAction<T> = (trip: Trip, transition: (status: TerminalStatus) => Trip) => T

function tripService(db: DatabaseSync, options: TripOptions) {
  const timestamp = () => (options.now ?? (() => new Date()))().toISOString()
  function ownedDog(dogId: string, scope: TripScope) {
    if (scope.kind === 'owner') options.authorizeOwner?.(dogId, scope.sessionId)
    if (scope.kind === 'sample' && dogId !== scope.dogId) missing()
    const dog = scope.kind === 'sample'
      ? db.prepare('SELECT 1 FROM dog WHERE id = ? AND is_sample = 1 AND owner_id IS NULL').get(dogId)
      : db.prepare('SELECT 1 FROM dog WHERE id = ? AND session_id = ?').get(dogId, scope.sessionId)
    if (!dog) missing()
  }
  function ownedTrip(id: string, scope: TripScope): Trip {
    if (scope.kind === 'sample' && id !== scope.tripId) return missing()
    const row = (scope.kind === 'sample'
      ? db.prepare(`SELECT t.* FROM trip t JOIN dog d ON d.id = t.dog_id
          WHERE t.id = ? AND t.dog_id = ? AND t.trigger = 'auto' AND d.is_sample = 1 AND d.owner_id IS NULL`)
        .get(id, scope.dogId)
      : db.prepare(`SELECT t.* FROM trip t JOIN dog d ON d.id = t.dog_id
          WHERE t.id = ? AND d.session_id = ?`).get(id, scope.sessionId)) as TripRow | undefined
    if (!row) return missing()
    if (scope.kind === 'owner') options.authorizeOwner?.(row.dog_id, scope.sessionId)
    return tripDto(row)
  }
  function quota(dogId: string, at: string) {
    if (startsOnShanghaiDay(db, dogId, at) >= TRIPS_PER_DAY_MAX) conflict('今天已经出门五次，明天再出去看看。')
  }
  function departureEligibility(dogId: string, at: string) {
    quota(dogId, at)
  }
  function finishResult(trip: Trip): { trip: Trip; finds: Find[]; message: null } {
    if(autonomyAvailable(db) && trip.status!=='done')return {trip,finds:[],message:null}
    const finds = db.prepare(`SELECT id, trip_id AS tripId, kind, title, excerpt,
      source_url AS sourceUrl, source_mode AS sourceMode, authority_level AS authorityLevel,
      vote_up_count AS voteUpCount, asset_path AS assetPath, created_at AS createdAt
      FROM find WHERE trip_id = ? ORDER BY created_at, id`).all(trip.id) as unknown as Find[]
    return { trip, finds, message: null }
  }
  function finishInside(id: string, scope: TripScope, status: TerminalStatus, at: () => string) {
    const trip = ownedTrip(id, scope)
    if (trip.status === status) return trip
    if (trip.status !== 'running') conflict('这次出行的状态不能这样更改')
    const endedAt = at()
    if (status === 'done') assertReturnDue(db,id,endedAt)
    if (Date.parse(endedAt) < Date.parse(trip.startedAt!)) conflict('结束时间不能早于出发时间')
    db.prepare('UPDATE trip SET status = ?, ended_at = ? WHERE id = ?').run(status, endedAt, id)
    return ownedTrip(id, scope)
  }
  function listPage(dogId: string, scope: OwnerScope, limit = 10, beforeSeq?: number): CloseoutTripPageResponse {
    ownedDog(dogId, scope)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) conflict('limit 应为 1 到 100 的整数')
    if (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1)) {
      conflict('beforeSeq 应为正整数')
    }
    // seq is unique within a dog. A strict keyset boundary does not drift when a
    // newer trip is inserted, and one extra row proves whether another page exists.
    const rows = (beforeSeq === undefined
      ? db.prepare('SELECT * FROM trip WHERE dog_id = ? ORDER BY seq DESC LIMIT ?').all(dogId, limit + 1)
      : db.prepare('SELECT * FROM trip WHERE dog_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
        .all(dogId, beforeSeq, limit + 1)) as TripRow[]
    const trips = rows.slice(0, limit).map(tripDto)
    return { trips, nextBeforeSeq: rows.length > limit ? trips[trips.length - 1].seq : null }
  }
  return {
    get: ownedTrip,
    list(dogId: string, scope: OwnerScope, limit = 10): Trip[] {
      return listPage(dogId, scope, limit).trips
    },
    listPage,
    create(dogId: string, scope: TripScope, trigger: TripTrigger, scheduledId?: string): Trip {
      return transaction(db, () => {
        ownedDog(dogId, scope)
        if (!['auto', 'wish', 'friend'].includes(trigger)) conflict('trigger 应为 auto、wish 或 friend')
        const stableId = scheduledId ?? (scope.kind === 'sample' ? scope.tripId : undefined)
        if (stableId && db.prepare('SELECT 1 FROM trip WHERE id = ?').get(stableId)) {
          const existing = ownedTrip(stableId, scope)
          if (existing.dogId !== dogId || existing.trigger === 'friend' ||
              (existing.status === 'pending' && existing.trigger !== 'auto')) conflict('调度标识已被占用')
          return existing
        }
        if (db.prepare("SELECT 1 FROM trip WHERE dog_id = ? AND status IN ('pending','running')").get(dogId)) {
          conflict('上一次出行还没有结束')
        }
        const at = timestamp()
        if (scheduledId) {
          departureEligibility(dogId, at)
          if (db.prepare(`SELECT 1 FROM trip WHERE dog_id=? AND
            (julianday(created_at)>julianday(?) OR julianday(ended_at)>julianday(?))`).get(dogId, at, at)) {
            conflict('调度时间不能早于已有出行')
          }
        } else quota(dogId, at)
        const seq = Number(db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 n FROM trip WHERE dog_id = ?').get(dogId)!.n)
        const id = stableId ?? options.newId?.() ?? `trip_${randomUUID()}`
        if (!stableId && id.startsWith(scheduledOwnerPrefix)) conflict('调度标识已被占用')
        db.prepare(`INSERT INTO trip(id,dog_id,seq,status,trigger,created_at)
          VALUES(?,?,?,'pending',?,?)`).run(id, dogId, seq, trigger, at)
        return ownedTrip(id, scope)
      })
    },
    start(id: string, scope: TripScope): { trip: Trip; delivered: Exchange[] } {
      return transaction(db, () => {
        const trip = ownedTrip(id, scope)
        if (trip.status === 'running' || (scope.kind === 'sample' && isTerminal(trip.status))) {
          return { trip, delivered: [] }
        }
        if (trip.status !== 'pending') conflict('只有待出发的任务可以开始')
        const at = timestamp()
        if (Date.parse(at) < Date.parse(trip.createdAt)) conflict('出发时间不能早于创建时间')
        departureEligibility(trip.dogId, at)
        bindDepartureSnapshot(db, trip, at)
        // Resolve at actual departure, under this write lock, so a wish revoked
        // while pending cannot become the provenance of a future trip.
        const scheduledOwner = scope.kind === 'owner' && id.startsWith(scheduledOwnerPrefix)
        const a4Auto = scope.kind === 'owner' && trip.trigger === 'auto' &&
          !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='trip_reply_material'").get()
        const prioritize = scheduledOwner || a4Auto
        const topics = prioritize ? readBlockedTopics(
          db.prepare('SELECT blocked_topics FROM dog WHERE id=?').get(trip.dogId)?.blocked_topics,
        ) : []
        const wish = scope.kind === 'owner' && (prioritize || trip.trigger === 'wish')
          ? selectActiveWish(db, trip.dogId, scope.sessionId, candidate =>
            !prioritize || (!blockedBy(topics, candidate.text, candidate.category) &&
              ['owner', 'collection'].includes(candidate.source))) : null
        const trigger = prioritize && wish ? 'wish' : trip.trigger
        db.prepare("UPDATE trip SET status = 'running', started_at = ?, wish_id = ?, trigger = ? WHERE id = ?")
          .run(at, wish?.id ?? null, trigger, id)
        registerTripTask(db,id,at,options.taskOrigin,options.taskNotBefore)
        const { deliveredIds } = deliverOnTripStart(db, trip.dogId, trip.seq, at)
        const delivered = deliveredIds.map(exchangeId => {
          const row = db.prepare(`SELECT id, from_dog AS fromDog, to_dog AS toDog, kind, payload,
            deliver_after_trip_seq AS deliverAfterTripSeq, created_at AS createdAt,
            delivered_at AS deliveredAt, replied_at AS repliedAt, read_at AS readAt
            FROM exchange WHERE id = ?`).get(exchangeId)!
          return { ...row, payload: JSON.parse(String(row.payload)) } as unknown as Exchange
        })
        return { trip: ownedTrip(id, scope), delivered }
      })
    },
    finish(id: string, scope: TripScope, status: TerminalStatus) {
      if (!isTerminal(status)) conflict('status 应为 done、failed 或 timeout')
      return transaction(db, () => finishResult(finishInside(id, scope, status, timestamp)))
    },
    /** Trusted, synchronous automatic-return composition point. */
    withFinishTransaction<T>(id: string, scope: TripScope, action: FinishAction<T>): T {
      return transaction(db, () => action(ownedTrip(id, scope), status => {
        if (!isTerminal(status)) throw new Error('Invalid terminal status')
        return finishInside(id, scope, status, timestamp)
      }))
    },
    /** Internal executor hook. Undefined duration disables elapsed-time termination; no scheduler here. */
    timeoutIfDue(id: string, scope: OwnerScope, timeoutMs?: number) {
      if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) {
        throw new Error('timeoutMs must be a positive integer')
      }
      return transaction(db, () => {
        const trip = ownedTrip(id, scope)
        if (timeoutMs === undefined || trip.status !== 'running') return null
        const at = timestamp()
        if (Date.parse(at) - Date.parse(trip.startedAt!) < timeoutMs) return null
        return finishResult(finishInside(id, scope, 'timeout', () => at))
      })
    },
  }
}

export function createTripService(db: DatabaseSync, options: TripOptions = {}) {
  const service = tripService(db, options)
  const owner = (sessionId: string): OwnerScope => ({ kind: 'owner', sessionId })
  const api = {
    get: (id: string, sessionId: string) => service.get(id, owner(sessionId)),
    list: (dogId: string, sessionId: string, limit?: number) => service.list(dogId, owner(sessionId), limit),
    listPage: (dogId: string, sessionId: string, limit?: number, beforeSeq?: number) =>
      service.listPage(dogId, owner(sessionId), limit, beforeSeq),
    create: (dogId: string, sessionId: string, trigger: TripTrigger) => service.create(dogId, owner(sessionId), trigger),
    schedule(dogId: string, ownerId: string, intentId: string) {
      if (!options.authorizeOwner) throw new Error('Owner scheduling requires a trusted authorizer')
      if (typeof intentId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(intentId)) conflict('调度意图无效')
      return service.create(dogId, owner(ownerId), 'auto', scheduledOwnerTripId(ownerId,dogId,intentId))
    },
    start: (id: string, sessionId: string) => service.start(id, owner(sessionId)),
    finish: (id: string, sessionId: string, status: TerminalStatus) => service.finish(id, owner(sessionId), status),
    withFinishTransaction: <T>(id: string, sessionId: string, action: FinishAction<T>) =>
      service.withFinishTransaction(id, owner(sessionId), action),
    timeoutIfDue: (id: string, sessionId: string, timeoutMs?: number) => service.timeoutIfDue(id, owner(sessionId), timeoutMs),
  }
  return {...api,createAndStart(dogId:string,ownerId:string,trigger:TripTrigger){
    return transaction(db,()=>api.start(api.create(dogId,ownerId,trigger).id,ownerId).trip)
  },scheduleAndStart(dogId:string,ownerId:string,intentId:string){
    return transaction(db,()=>{
      const trip=api.schedule(dogId,ownerId,intentId)
      return trip.status==='pending'?api.start(trip.id,ownerId).trip:trip
    })
  }}
}

/** Internal C4 capability for a single sample dog and a single scheduled trip. */
export function sampleTripLifecycle(db: DatabaseSync, dogId: string, intentId: string, options: Pick<TripOptions, 'now'>) {
  const tripId = seedIntentTripId(dogId, intentId)
  const scope: SampleScope = { kind: 'sample', dogId, tripId }
  const service = tripService(db, options)
  return {
    get: () => service.get(tripId, scope),
    create: () => service.create(dogId, scope, 'auto'),
    schedule: () => service.create(dogId, scope, 'auto', tripId),
    start: () => service.start(tripId, scope),
    finish: (status: TerminalStatus) => service.finish(tripId, scope, status),
    withFinishTransaction: <T>(action: FinishAction<T>) => service.withFinishTransaction(tripId, scope, action),
  }
}
