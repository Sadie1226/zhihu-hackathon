import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TripObservation } from './composer.ts'
import { TripError } from './errors.ts'
import { readBlockedTopics } from './find-scope.ts'
import { blockedBy } from './search-proof.ts'
import { PROGRAM_GIFT_REVISION, PROGRAM_ITEM_CATALOG, programItem } from './program-item-catalog.ts'
import { createSqliteStore } from '../social/sqlite-store.ts'
import { GiftError, sendGift } from '../social/gift.ts'
import { programFindId, programGiftExchangeId, programGiftsAvailable, programObservationId } from '../social/program-gift-guard.ts'

type Journey = { trip_id: string; dog_id: string; route_id: string; item_id: string | null; catalog_revision: string; happened_at: string }
type Actor = { status: string; started_at: string | null; blocked_topics: string }

/** A small explicit virtual itinerary is the trusted producer; articles/chat never acquire objects. */
export function createProgramJourney(db: DatabaseSync, options: {
  now?: () => Date
  authorizeOwner: (dogId: string, ownerId: string) => void
}) {
  const store = createSqliteStore(db)
  const now = () => (options.now?.() ?? new Date()).toISOString()
  function authorize(tripId: string, dogId: string, ownerId: string): Actor {
    options.authorizeOwner(dogId, ownerId)
    const actor = db.prepare(`SELECT t.status,t.started_at,d.blocked_topics FROM trip t
      JOIN dog d ON d.id=t.dog_id JOIN owner o ON o.id=d.owner_id
      WHERE t.id=? AND d.id=? AND d.owner_id=? AND d.is_sample=0 AND o.namespace IN ('development','zhihu')`)
      .get(tripId, dogId, ownerId) as Actor | undefined
    if (!actor) throw new TripError('NOT_FOUND', '这条记录不在这里')
    return actor
  }
  const journey = (tripId: string) => db.prepare('SELECT * FROM trip_program_journey WHERE trip_id=?').get(tripId) as Journey | undefined
  function observations(tripId: string, dogId: string, ownerId: string): readonly TripObservation[] {
    if (!programGiftsAvailable(db)) return []
    return store.transaction(() => {
      const actor = authorize(tripId, dogId, ownerId)
      if (actor.status !== 'running') return []
      let fact = journey(tripId)
      if (!fact) {
        // Older confirmed batches are immutable. Do not pretend they contained an acquisition.
        if (db.prepare('SELECT 1 FROM trip_discovery_receipt WHERE trip_id=?').get(tripId)) return []
        const draw = createHash('sha256').update(`virtual-journey:${tripId}`).digest()[0] % 4
        const item = PROGRAM_ITEM_CATALOG[draw - 1]
        const at = now()
        if (!actor.started_at || Date.parse(at) < Date.parse(actor.started_at)) throw new TripError('CONFLICT', '旅途事实不能早于出发')
        db.prepare(`INSERT INTO trip_program_journey(trip_id,dog_id,route_id,item_id,catalog_revision,happened_at)
          VALUES(?,?,?,?,?,?)`).run(tripId, dogId, item?.routeId ?? 'virtual-meadow', item?.itemId ?? null, PROGRAM_GIFT_REVISION, at)
        fact = journey(tripId)!
      }
      if (fact.dog_id !== dogId || fact.catalog_revision !== PROGRAM_GIFT_REVISION) throw new Error('Unsupported program journey revision')
      const item = programItem(fact.item_id)
      return [{ id: programObservationId(tripId), tripId, dogId, kind: 'moment', happenedAt: fact.happened_at,
        title: item?.acquisition ?? '程序虚拟旅途：在草地散步，没有取走物品',
        excerpt: item?.condition ?? '这是程序安排的虚拟散步片段，不代表真实位置或天气。',
        assetPath: null, topics: item ? [...item.topics] : ['散步'] }]
    })
  }
  function settle(tripId: string, dogId: string, ownerId: string) {
    if (!programGiftsAvailable(db)) return { status: 'unsupported' }
    return store.transaction(() => {
      const actor = authorize(tripId, dogId, ownerId)
      const prior = db.prepare('SELECT * FROM trip_gift_receipt WHERE trip_id=?').get(tripId)
      if (prior) return { ...prior, replayed: true }
      if (actor.status !== 'running') return { status: 'terminal' }
      const fact = journey(tripId)
      const confirmed = !!db.prepare('SELECT 1 FROM trip_discovery_receipt WHERE trip_id=?').get(tripId)
      const encounter = db.prepare('SELECT peer_dog_id,outcome FROM trip_encounter WHERE trip_id=?').get(tripId)
      const peer = encounter?.outcome === 'met' ? String(encounter.peer_dog_id) : null
      const item = fact && programItem(fact.item_id)
      const sourceId = fact && item ? programFindId(tripId) : null
      const source = sourceId && db.prepare('SELECT id FROM find WHERE id=? AND trip_id=?').get(sourceId, tripId)
      const receipt = (reason: string, exchangeId: string | null = null) => {
        db.prepare(`INSERT INTO trip_gift_receipt(trip_id,dog_id,peer_dog_id,source_find_id,catalog_revision,outcome,reason,exchange_id,created_at)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(tripId, dogId, peer, source ? sourceId : null, PROGRAM_GIFT_REVISION,
            exchangeId ? 'sent' : 'skipped', reason, exchangeId, now())
        return db.prepare('SELECT * FROM trip_gift_receipt WHERE trip_id=?').get(tripId)!
      }
      if (!fact) return confirmed ? receipt('NO_TRUSTED_JOURNEY') : { status: 'awaiting-journey' }
      if (!item) return receipt(fact.item_id === null ? 'NO_ACQUIRED_ITEM' : 'UNKNOWN_ITEM')
      if (!encounter) return { status: 'awaiting-encounter' }
      if (!peer) return receipt('NO_ENCOUNTER')
      const partner = db.prepare('SELECT blocked_topics FROM dog WHERE id=?').get(peer)
      if (!partner) return receipt('PARTNER_UNAVAILABLE')
      if (blockedBy([...readBlockedTopics(actor.blocked_topics), ...readBlockedTopics(partner.blocked_topics)],
        ...item.topics, item.name, item.acquisition, item.condition, item.note)) return receipt('BLOCKED_TOPICS')
      if (!source) return confirmed ? receipt('NO_ACQUISITION_FIND') : { status: 'awaiting-source' }
      try {
        const result = sendGift({ store, fromDog: dogId, toDog: peer,
          id: programGiftExchangeId(dogId, peer, tripId), now: now(), giftName: item.name,
          note: item.note, imagePath: item.imagePath, sourceFindId: sourceId, sourceMode: null })
        // Revalidate within the SAME store transaction before committing source/exchange receipt.
        authorize(tripId, dogId, ownerId)
        return receipt('SENT', result.id)
      } catch (error) {
        if (error instanceof GiftError && ['BLOCKED_RELATION','BLOCKED_TOPICS','CAPACITY_FULL','OWNER_MISMATCH','GIFT_SOURCE_REQUIRED'].includes(error.code)) {
          return receipt(error.code)
        }
        // SQLITE_BUSY, I/O and other transient failures roll back and are retried; never mark skipped.
        throw error
      }
    })
  }
  return { observations, settle }
}
