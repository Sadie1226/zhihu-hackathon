import assert from 'node:assert/strict'
import test from 'node:test'
import { planJourneyInput } from '../scripts/program-gifts/journey-input.mjs'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import { programGiftMigrations } from '../lib/db/migrations-program-gifts.ts'
import { createTripService } from '../lib/trips/service.ts'
import { createProgramJourney } from '../lib/trips/program-items.ts'
import { PROGRAM_ITEM_CATALOG } from '../lib/trips/program-item-catalog.ts'

test('planned normal request IDs repeatably exercise every real catalog bucket without changing the producer', t => {
  const { db } = mailboxDatabase(t, programGiftMigrations)
  const actor = ownedDog(db, 'browser-input-owner')
  const now = () => new Date('2026-12-05T01:00:00.000Z')
  const authorizeOwner = (dogId, ownerId) => {
    assert.equal(dogId,actor.id)
    assert.equal(ownerId,actor.sessionId)
  }
  const service = createTripService(db,{now,authorizeOwner})
  const producer = createProgramJourney(db,{now,authorizeOwner})
  const plans = []
  for (const bucket of [0,1,2,3]) {
    const planned = planJourneyInput(actor.sessionId,actor.id,bucket)
    assert.deepEqual(planJourneyInput(actor.sessionId,actor.id,bucket),planned,'request input is reproducible')
    assert.match(planned.requestId,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const trip = service.scheduleAndStart(actor.id,actor.sessionId,`ui:${planned.requestId}`)
    assert.equal(trip.id,planned.tripId)
    const facts = producer.observations(trip.id,actor.id,actor.sessionId)
    const stored = db.prepare('SELECT * FROM trip_program_journey WHERE trip_id=?').get(trip.id)
    const item = PROGRAM_ITEM_CATALOG[bucket-1]
    assert.equal(stored.item_id,item?.itemId??null)
    assert.equal(stored.route_id,item?.routeId??'virtual-meadow')
    assert.equal(facts.length,1)
    assert.equal(facts[0].title,item?.acquisition??'程序虚拟旅途：在草地散步，没有取走物品')
    assert.deepEqual(producer.observations(trip.id,actor.id,actor.sessionId),facts,'normal retry retains actual facts')
    plans.push(planned)
    service.finish(trip.id,actor.sessionId,'failed')
  }
  assert.equal(new Set(plans.map(plan=>plan.tripId)).size,4)
  assert.equal(db.prepare('SELECT count(*) n FROM trip WHERE dog_id=? AND started_at IS NOT NULL').get(actor.id).n,4)
  assert.equal(db.prepare('SELECT count(*) n FROM trip_program_journey WHERE item_id IS NULL').get().n,1)
  assert.equal(db.prepare('SELECT count(*) n FROM trip_program_journey WHERE item_id IS NOT NULL').get().n,3)
})
