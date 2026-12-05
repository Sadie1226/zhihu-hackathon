import type { DatabaseSync } from 'node:sqlite'
import { readBlockedTopics } from '../trips/find-scope.ts'
import { blockedBy } from '../trips/search-proof.ts'
import { programItem } from '../trips/program-item-catalog.ts'

/** Current topic privacy applies consistently to every v15 gift read surface. */
export function giftHiddenByTopics(db: DatabaseSync, exchange: {
  id: string; kind: string; payload: string; fromDog: string; toDog: string
}): boolean {
  if (exchange.kind !== 'gift' || Number(db.prepare('PRAGMA user_version').get()?.user_version) < 15) return false
  const dogs = db.prepare('SELECT blocked_topics FROM dog WHERE id IN (?,?)').all(exchange.fromDog, exchange.toDog)
  const topics = dogs.flatMap(dog => readBlockedTopics(dog.blocked_topics))
  const payload = JSON.parse(exchange.payload) as { giftName?: unknown; note?: unknown }
  const source = db.prepare(`SELECT j.item_id FROM trip_gift_receipt r
    JOIN trip_program_journey j ON j.trip_id=r.trip_id WHERE r.exchange_id=? AND r.outcome='sent'`).get(exchange.id)
  const item = programItem(typeof source?.item_id === 'string' ? source.item_id : null)
  return blockedBy(topics, typeof payload.giftName === 'string' ? payload.giftName : '',
    typeof payload.note === 'string' ? payload.note : '', ...(item ? [...item.topics, item.acquisition, item.condition] : []))
}
