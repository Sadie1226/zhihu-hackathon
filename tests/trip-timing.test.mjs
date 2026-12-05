import assert from 'node:assert/strict'
import test from 'node:test'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import { autonomyMigrations } from '../lib/db/migrations-autonomy.ts'
import { createTripService } from '../lib/trips/service.ts'
import { handleTripTiming } from '../lib/trips/timing-http.ts'
import { returnIsDue } from '../lib/trips/autonomy-state.ts'

test('waiting timer reads the persisted server boundary, never mutates or exposes a peer trip', t => {
  const { db } = mailboxDatabase(t, autonomyMigrations)
  const owner = ownedDog(db, 'timer-owner'), peer = ownedDog(db, 'timer-peer')
  const start = new Date(Date.now() - 600_000)
  const service = createTripService(db, { now: () => start })
  const trip = service.start(service.create(owner.id, owner.sessionId, 'auto').id, owner.sessionId).trip
  const request = actor => new Request(`http://local.test/api/trips/${trip.id}/timing`, { headers: { cookie: actor.cookie } })
  const before = db.prepare('SELECT * FROM trip_task').all()
  const response = handleTripTiming(request(owner), trip.id, db)
  assert.equal(response.status, 200)
  return response.json().then(value => {
    assert.equal(value.tripId, trip.id)
    assert.equal(value.returnDueAt, new Date(start.getTime() + 1_800_000).toISOString())
    assert.equal(value.remainingSeconds, Math.ceil((Date.parse(value.returnDueAt) - Date.parse(value.serverNow)) / 1000))
    assert.ok(value.remainingSeconds <= 1200 && value.remainingSeconds >= 1190)
    assert.equal(returnIsDue(db, trip.id, new Date(Date.parse(value.returnDueAt) - 1).toISOString()), false)
    assert.equal(returnIsDue(db, trip.id, value.returnDueAt), true)
    assert.deepEqual(db.prepare('SELECT * FROM trip_task').all(), before)
    assert.equal(handleTripTiming(request(peer), trip.id, db).status, 404)
    assert.equal(handleTripTiming(new Request('http://local.test/timing'), trip.id, db).status, 404)
  })
})
