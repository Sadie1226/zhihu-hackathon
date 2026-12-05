import type { DatabaseSync } from 'node:sqlite'
import { TripError } from '../trips/errors.ts'
import { readBlockedTopics } from '../trips/find-scope.ts'
import { blockedBy } from '../trips/search-proof.ts'
import { meet } from './meet.ts'
import { createSqliteStore } from './sqlite-store.ts'

type Dog = {
  id: string; ownerId: string | null; sessionId: string; namespace: string | null;
  isSample: number; personalityTags: string; blockedTopics: string
}
type Actor = Dog & { status: string; startedAt: string | null }
type Receipt = { dog_id: string; peer_dog_id: string | null; outcome: 'met' | 'empty'; created_at: string }
export type TripEncounterResult =
  | { status: 'unsupported' | 'terminal' }
  | { status: 'met' | 'empty'; peerDogId: string | null; createdAt: string; replayed: boolean }

const greetings = ['路上遇见你，打个招呼。', '你好呀，愿你今天自在。', '在这里向你问声好。']
const missing = () => new TripError('NOT_FOUND', '这条记录不在这里')
const dogProjection = `d.id,d.owner_id AS ownerId,d.session_id AS sessionId,o.namespace,
  d.is_sample AS isSample,d.personality_tags AS personalityTags,d.blocked_topics AS blockedTopics`

function tags(value: string): string[] {
  const parsed: unknown = JSON.parse(value)
  if (!Array.isArray(parsed) || parsed.some(tag => typeof tag !== 'string')) throw new Error('Invalid stored personality tags')
  return parsed
}

/** One durable choice per running trip; only the trusted executor supplies authorization. */
export function createTripEncounter(db: DatabaseSync, options: {
  authorizeOwner: (dogId: string, ownerId: string) => void
  now?: () => Date
  random?: () => number
}) {
  const store = createSqliteStore(db)
  const random = options.random ?? Math.random
  const actorQuery = db.prepare(`SELECT ${dogProjection},t.status,t.started_at AS startedAt
    FROM trip t JOIN dog d ON d.id=t.dog_id JOIN owner o ON o.id=d.owner_id
    WHERE t.id=? AND d.id=? AND d.owner_id=? AND d.is_sample=0`)
  const peersQuery = db.prepare(`SELECT ${dogProjection} FROM dog d LEFT JOIN owner o ON o.id=d.owner_id
    WHERE d.id<>? AND ((d.is_sample=0 AND d.owner_id IS NOT NULL AND o.namespace=?)
      OR (d.is_sample=1 AND d.owner_id IS NULL)) ORDER BY d.id`)
  const available = () => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='trip_encounter'").get()

  function authorize(tripId: string, dogId: string, ownerId: string): Actor {
    options.authorizeOwner(dogId, ownerId)
    const row = actorQuery.get(tripId, dogId, ownerId) as Actor | undefined
    if (!row || !['development', 'zhihu'].includes(row.namespace ?? '')) throw missing()
    return row
  }
  function eligible(actor: Actor, peer: Dog): boolean {
    return peer.id !== actor.id && peer.ownerId !== actor.ownerId && peer.sessionId !== actor.sessionId &&
      ((peer.isSample === 0 && peer.ownerId !== null && peer.namespace === actor.namespace) ||
        (peer.isSample === 1 && peer.ownerId === null)) && !store.isBlocked(actor.id, peer.id)
  }
  function greeting(actor: Actor, peer: Dog): string | undefined {
    const topics = [...readBlockedTopics(actor.blockedTopics), ...readBlockedTopics(peer.blockedTopics)]
    return greetings.find(line => !blockedBy(topics, line))
  }
  function result(receipt: Receipt, replayed: boolean): TripEncounterResult {
    return { status: receipt.outcome, peerDogId: receipt.peer_dog_id, createdAt: receipt.created_at, replayed }
  }

  return (tripId: string, dogId: string, ownerId: string): TripEncounterResult => {
    if (!available()) return { status: 'unsupported' }
    // This exact store instance also owns the nested meet/recordExchange savepoints.
    return store.transaction(() => {
      const actor = authorize(tripId, dogId, ownerId)
      const prior = db.prepare('SELECT dog_id,peer_dog_id,outcome,created_at FROM trip_encounter WHERE trip_id=?')
        .get(tripId) as Receipt | undefined
      if (prior) {
        if (prior.dog_id !== dogId) throw new Error('Encounter receipt has inconsistent trip ownership')
        return result(prior, true)
      }
      if (actor.status !== 'running') return { status: 'terminal' }
      const at = (options.now?.() ?? new Date()).toISOString()
      if (!actor.startedAt || !Number.isFinite(Date.parse(actor.startedAt)) || Date.parse(at) < Date.parse(actor.startedAt)) {
        throw new TripError('CONFLICT', '相遇时间不能早于出发')
      }
      let peers = (peersQuery.all(dogId, actor.namespace!) as Dog[])
        .filter(peer => eligible(actor, peer) && greeting(actor, peer))
      // Real owners take precedence; sample partners are a clearly marked fallback.
      const real = peers.filter(peer => peer.isSample === 0)
      if (real.length) peers = real
      const fresh = peers.filter(peer => !db.prepare(`SELECT 1 FROM exchange
        WHERE (from_dog=? AND to_dog=?) OR (from_dog=? AND to_dog=?) LIMIT 1`)
        .get(dogId, peer.id, peer.id, dogId))
      if (fresh.length) peers = fresh
      const actorTags = new Set(tags(actor.personalityTags))
      const similar = peers.filter(peer => tags(peer.personalityTags).some(tag => actorTags.has(tag)))
      if (similar.length) peers = similar

      let peer: Dog | undefined
      if (peers.length) {
        const fraction = random()
        if (!Number.isFinite(fraction) || fraction < 0 || fraction >= 1) throw new Error('Invalid encounter random draw')
        peer = peers[Math.floor(fraction * peers.length)]
      }
      if (peer) {
        const peerId = peer.id
        meet({ store, dogId, otherDogId: peerId, tripId, now: at,
          outgoing: { kind: 'greeting', payload: { kind: 'greeting', line: greeting(actor, peer)!, weather: null } },
          gate() {
            const currentActor = authorize(tripId, dogId, ownerId)
            const currentPeer = (peersQuery.all(dogId, currentActor.namespace!) as Dog[]).find(row => row.id === peerId)
            if (currentActor.status !== 'running' || !currentPeer || !eligible(currentActor, currentPeer) ||
                blockedBy([...readBlockedTopics(currentActor.blockedTopics), ...readBlockedTopics(currentPeer.blockedTopics)],
                  greeting(actor, peer!)!)) return { ok: false, code: 'CONFLICT', reason: '相遇条件发生变化' }
            return { ok: true }
          },
        })
      }
      const receipt: Receipt = { dog_id: dogId, peer_dog_id: peer?.id ?? null,
        outcome: peer ? 'met' : 'empty', created_at: at }
      // Revalidate even the no-partner path after an injected selection callback.
      const finalActor = authorize(tripId, dogId, ownerId)
      if (finalActor.status !== 'running') throw new TripError('CONFLICT', '旅途已结束')
      db.prepare('INSERT INTO trip_encounter(trip_id,dog_id,peer_dog_id,outcome,created_at) VALUES(?,?,?,?,?)')
        .run(tripId, dogId, receipt.peer_dog_id, receipt.outcome, at)
      return result(receipt, false)
    })
  }
}
