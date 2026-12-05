import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { GiftError } from './gift.ts'
import { deriveExchangeId } from './meet.ts'
import type { ExchangeRow } from './store.ts'
import { readPartnerBlock } from './block-contract.ts'
import { readBlockedTopics } from '../trips/find-scope.ts'
import { blockedBy } from '../trips/search-proof.ts'
import { PROGRAM_GIFT_REVISION, programItem } from '../trips/program-item-catalog.ts'

export function programObservationId(tripId: string) { return `program-journey:${tripId}` }
export function programFindId(tripId: string) {
  return 'find_' + createHash('sha256').update(JSON.stringify([
    'c6-find-v1', tripId, 'moment', `observation:${programObservationId(tripId)}`,
  ])).digest('hex')
}
export function programGiftExchangeId(dogId: string, peerId: string, tripId: string) {
  return deriveExchangeId(dogId, peerId, 'gift', `program-gift:${tripId}`)
}
export function programGiftsAvailable(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='trip_program_journey'").get()
}
const reject = (code: 'GIFT_SOURCE_REQUIRED' | 'BLOCKED_TOPICS' | 'CAPACITY_FULL' | 'OWNER_MISMATCH' | 'BLOCKED_RELATION', message: string): never => {
  throw new GiftError(code, message)
}

/** Called under the adapter's write lock, including direct low-level writes. */
export function guardProgramSend(db: DatabaseSync, row: ExchangeRow) {
  if (!programGiftsAvailable(db) || !['gift', 'co_owner_message'].includes(row.kind)) return
  const dogs = db.prepare(`SELECT d.id,d.owner_id,d.session_id,d.is_sample,d.blocked_topics,o.namespace
    FROM dog d LEFT JOIN owner o ON o.id=d.owner_id WHERE d.id IN (?,?)`).all(row.fromDog, row.toDog)
  const from = dogs.find(d => d.id === row.fromDog), to = dogs.find(d => d.id === row.toDog)
  if (!from || !to || from.is_sample !== 0 || !from.owner_id || !['development','zhihu'].includes(String(from.namespace)) ||
      from.owner_id === to.owner_id || from.session_id === to.session_id ||
      !(to.is_sample === 1 && to.owner_id === null || to.is_sample === 0 && to.namespace === from.namespace)) {
    reject('OWNER_MISMATCH', '寄送伙伴不在允许的范围内')
  }
  if (readPartnerBlock(db, row.fromDog, row.toDog)) reject('BLOCKED_RELATION', '这一对已被拉黑，不再互寄')
  const topics = [...readBlockedTopics(from!.blocked_topics), ...readBlockedTopics(to!.blocked_topics)]
  let content = Object.values(row.payload).filter((v): v is string => typeof v === 'string')
  if (row.kind === 'gift') {
    const source = row.payload.sourceFindId
    const fact = typeof source === 'string' ? db.prepare(`SELECT j.*, f.title,f.excerpt,f.kind,f.source_mode,
      t.status,e.peer_dog_id,e.outcome FROM trip_program_journey j
      JOIN find f ON f.trip_id=j.trip_id JOIN trip t ON t.id=j.trip_id
      JOIN trip_encounter e ON e.trip_id=j.trip_id WHERE f.id=? AND j.dog_id=?`).get(source, row.fromDog) : undefined
    const item = fact && programItem(String(fact.item_id))
    if (!fact || !item || fact.status !== 'running' || fact.catalog_revision !== PROGRAM_GIFT_REVISION ||
        fact.route_id !== item.routeId || fact.kind !== 'moment' || fact.source_mode !== null ||
        source !== programFindId(String(fact.trip_id)) || fact.title !== item.acquisition ||
        fact.excerpt !== item.condition || fact.outcome !== 'met' || fact.peer_dog_id !== row.toDog ||
        row.id !== programGiftExchangeId(row.fromDog, row.toDog, String(fact.trip_id)) ||
        row.payload.giftName !== item.name || row.payload.note !== item.note ||
        row.payload.imagePath !== item.imagePath || row.payload.sourceMode !== null ||
        db.prepare('SELECT 1 FROM trip_gift_receipt WHERE trip_id=? OR source_find_id=?').get(fact.trip_id, source) ||
        db.prepare("SELECT 1 FROM exchange WHERE kind='gift' AND json_extract(payload,'$.sourceFindId')=?").get(source)) {
      reject('GIFT_SOURCE_REQUIRED', '礼物必须来自本趟程序取得的物品，并寄给本趟遇见的伙伴')
    }
    content = [...content, ...item!.topics, item!.condition, item!.acquisition]
  }
  if (blockedBy(topics, ...content)) reject('BLOCKED_TOPICS', '这件东西涉及你们屏蔽的话题')
  const count = db.prepare("SELECT count(*) AS n FROM exchange WHERE to_dog=? AND kind IN ('gift','co_owner_message') AND delivered_at IS NULL").get(row.toDog)!
  if (Number(count.n) >= 3) reject('CAPACITY_FULL', '伙伴路上的礼物和捎话已满三件')
}
