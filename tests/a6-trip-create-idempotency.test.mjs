import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import { migrations } from '../lib/db/migrations.ts'
import { b8Migrations } from '../lib/db/migrations-b8.ts'
import { closeoutMigrations } from '../lib/db/migrations-closeout.ts'
import { a4Migrations } from '../lib/db/migrations-a4.ts'
import { handleTripRequest } from '../lib/trips/http.ts'
import { createTripAdvanceHandler } from '../lib/trips/advance-http.ts'
import { revokeSession } from '../lib/auth/session.ts'

function request(actor, body) {
  return new Request('http://local.test/api/dogs/me/trips', { method: 'POST',
    headers: { cookie: actor.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}

for (const [name, versions] of [['8', migrations], ['10', b8Migrations], ['11', closeoutMigrations]]) {
  test(`A6 requestId cannot enable journey writes on old schema${name}`, async t => {
    const { db } = mailboxDatabase(t, versions), owner = ownedDog(db, 'a6_legacy')
    assert.equal((await handleTripRequest(request(owner, { trigger: 'auto', requestId: randomUUID() }), 'create', owner.id, () => db)).status, 409)
    assert.equal(db.prepare('SELECT count(*) n FROM trip').get().n, 0)
    assert.equal((await handleTripRequest(request(owner, { trigger: 'auto' }), 'create', owner.id, () => db)).status, 200)
  })
}

test('A6 lost create response key replays original completed journey and never bypasses departure quota', async t => {
  const { db } = mailboxDatabase(t, a4Migrations), owner = ownedDog(db, 'a6_create_owner'), other = ownedDog(db, 'a6_create_other')
  const requestId = randomUUID(), body = { trigger: 'auto', requestId }
  const create = async (actor = owner, data = body) => handleTripRequest(request(actor, data), 'create', owner.id, () => db)
  const created = await create(); assert.equal(created.status, 200)
  const trip = (await created.json()).trip
  assert.equal((await (await create()).json()).trip.id, trip.id)
  const provider = async query => ({ ok: true, httpStatus: 200, fetchedAt: new Date().toISOString(), items: [1, 2, 3].map(i => ({
    title: `受控资料${i}`, excerpt: query, sourceUrl: `https://www.zhihu.com/question/${99101 + i}`, sourceMode: 'live', authorityLevel: null, voteUpCount: null,
  })) })
  const advanced = await createTripAdvanceHandler(db, { provider })(request(owner, {}), trip.id)
  assert.equal(advanced.status, 200)
  assert.equal((await advanced.json()).trip.status, 'done')
  const replay = await create(); assert.equal(replay.status, 200)
  assert.equal((await replay.json()).trip.id, trip.id)
  assert.equal(db.prepare('SELECT count(*) n FROM trip').get().n, 1)
  assert.equal((await create(other)).status, 404)
  assert.equal((await create(owner, { trigger: 'auto', requestId: randomUUID() })).status, 200)
  assert.equal(db.prepare('SELECT count(*) n FROM trip').get().n, 2, 'new intent is allowed immediately after the previous trip ends')
  for (const bad of [{ trigger: 'wish', requestId }, { trigger: 'auto', requestId: 'bad' }, { ...body, materialId: 'no' }]) {
    assert.equal((await create(owner, bad)).status, 409)
  }
  revokeSession(request(owner, {}), db)
  assert.equal((await create()).status, 404)
})
