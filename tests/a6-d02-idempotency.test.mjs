/**
 * D-A6-02 创建与幂等（独立验收）
 *
 * 口径：同 owner + dog + requestId 永远回原 trip；键不是授权凭据；
 * 重放在 done 之后也不得刷新首次时间、不得多写 Message/消费。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { insertDog } from './helpers/mailbox-fixtures.mjs'
import { handleTripRequest } from '../lib/trips/http.ts'
import { fixtureSession } from './helpers/owner-session.mjs'
import {
  KEY, KEY2, advanceCall, assertNoWrites, bindingRow, controlledProvider, counts, createCall,
  isolated, messageRowFor, receiptRow, seedMaterial, tripRow,
} from './helpers/a6-d-fixtures.mjs'

const expectedId = (owner, dogId, key) =>
  'trip_owner_schedule_v1_' + createHash('sha256').update(JSON.stringify([owner, dogId, `ui:${key}`])).digest('hex')

/** 同一 owner 名下两只狗（ownedDog 每次会新建会话，这里按同一会话插两只）。 */
function ownerWithDogs(db, ids) {
  const { sessionId, setCookie } = fixtureSession(db)
  const cookie = setCookie.split(';', 1)[0]
  for (const id of ids) insertDog(db, id, sessionId)
  return { id: ids[0], sessionId, cookie }
}

test('D-A6-02 12 模式 auto + 合法 UUID：落到稳定 id 的 pending，且 id 可独立复算', async t => {
  const { db } = isolated(t)
  const owner = ownerWithDogs(db, ['d02_owner'])
  const res = await createCall(db, owner, 'd02_owner', { trigger: 'auto', requestId: KEY })
  assert.equal(res.status, 200)
  const { trip } = await res.json()
  assert.equal(trip.id, expectedId(owner.sessionId, 'd02_owner', KEY))
  assert.equal(trip.status, 'pending')
  assert.equal(trip.trigger, 'auto')
  assert.equal(counts(db).trips, 1)
})

test('D-A6-02 同键重复创建：回原 trip、首次时间不变、零新增行', async t => {
  const { db } = isolated(t)
  const owner = ownerWithDogs(db, ['d02_rep'])
  const first = await (await createCall(db, owner, 'd02_rep', { trigger: 'auto', requestId: KEY })).json()
  const baseline = counts(db)
  const rowBefore = tripRow(db, first.trip.id)
  for (let i = 0; i < 3; i++) {
    const again = await createCall(db, owner, 'd02_rep', { trigger: 'auto', requestId: KEY })
    assert.equal(again.status, 200)
    assert.equal((await again.json()).trip.id, first.trip.id)
  }
  const rowAfter = tripRow(db, first.trip.id)
  assert.equal(rowAfter.created_at, rowBefore.created_at, '重放不得刷新首次创建时间')
  assert.deepEqual(counts(db), baseline, '重放不得多写任何一行')
})

test('D-A6-02 原趟已 done 后同键重放：仍回原 done，不刷新消费时间、不再搜索', async t => {
  const { db } = isolated(t)
  const owner = ownerWithDogs(db, ['d02_done'])
  ownerWithDogs(db, ['d02_peer'])
  const material = seedMaterial(db, { id: 'd02_done' }, { id: 'd02_peer' })
  const created = await (await createCall(db, owner, 'd02_done', { trigger: 'auto', requestId: KEY })).json()
  const provider = controlledProvider()
  const advanced = await advanceCall(db, owner, created.trip.id, provider.provider)
  assert.equal(advanced.status, 200)
  assert.equal((await advanced.json()).trip.status, 'done')
  const consumedAt = receiptRow(db, material.materialId).consumed_at
  const messageId = messageRowFor(db, created.trip.id).id
  const afterDone = counts(db)

  const replay = await createCall(db, owner, 'd02_done', { trigger: 'auto', requestId: KEY })
  assert.equal(replay.status, 200)
  const payload = await replay.json()
  assert.equal(payload.trip.id, created.trip.id)
  assert.equal(payload.trip.status, 'done')
  assert.equal(payload.trip.endedAt, tripRow(db, created.trip.id).ended_at)
  assert.equal(receiptRow(db, material.materialId).consumed_at, consumedAt, '消费时间不得被刷新')
  assert.equal(messageRowFor(db, created.trip.id).id, messageId)
  assert.deepEqual(counts(db), afterDone, '重放不得多写 trip/Message/消费/回执')
  assert.equal(provider.queries.length, 1, '重放不得再触发搜索')
  assert.equal(bindingRow(db, created.trip.id).message_id, messageId)
})

test('D-A6-02 键不是授权凭据：别的 owner 用同一键拿不到、也写不进别人的狗', async t => {
  const { db } = isolated(t)
  const owner = ownerWithDogs(db, ['d02_cred_owner'])
  const other = ownerWithDogs(db, ['d02_cred_other'])
  const created = await (await createCall(db, owner, 'd02_cred_owner', { trigger: 'auto', requestId: KEY })).json()
  const baseline = counts(db)

  const sameKeyOtherDog = await createCall(db, other, 'd02_cred_other', { trigger: 'auto', requestId: KEY })
  assert.equal(sameKeyOtherDog.status, 200, '别的 owner 用同键只能创建自己的旅程')
  assert.notEqual((await sameKeyOtherDog.json()).trip.id, created.trip.id)

  const foreignDog = await createCall(db, other, 'd02_cred_owner', { trigger: 'auto', requestId: KEY2 })
  assert.equal(foreignDog.status, 404)
  assert.equal(counts(db).trips, baseline.trips + 1, '只有自己那只狗的旅程被创建')
  assert.equal(tripRow(db, created.trip.id).status, 'pending', '原 trip 不受影响')
})

test('D-A6-02 已有 active 时用新键创建：409 且不留额外 pending', async t => {
  const { db } = isolated(t)
  const owner = ownerWithDogs(db, ['d02_active'])
  await createCall(db, owner, 'd02_active', { trigger: 'auto', requestId: KEY })
  const before = counts(db)
  const res = await createCall(db, owner, 'd02_active', { trigger: 'auto', requestId: KEY2 })
  assert.equal(res.status, 409)
  assert.equal((await res.json()).code, 'CONFLICT')
  assertNoWrites(db, before, '被拒的新意图不得落 pending')
  assert.equal(db.prepare("SELECT count(*) n FROM trip WHERE dog_id='d02_active'").get().n, 1)
})

test('D-A6-02 非 done 的终态（failed）重放同键：仍回原趟，不新开第二趟', async t => {
  const { db } = isolated(t)
  const owner = ownerWithDogs(db, ['d02_failed'])
  const created = await (await createCall(db, owner, 'd02_failed', { trigger: 'auto', requestId: KEY })).json()
  const post = (path, body) => handleTripRequest(new Request(`http://local.test${path}`, {
    method: 'POST', headers: { cookie: owner.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), path.endsWith('/start') ? 'start' : 'finish', created.trip.id, () => db)
  assert.equal((await post(`/api/trips/${created.trip.id}/start`, {})).status, 200)
  assert.equal((await post(`/api/trips/${created.trip.id}/finish`, { status: 'failed' })).status, 200)
  assert.equal(tripRow(db, created.trip.id).status, 'failed')

  const before = counts(db)
  const replay = await createCall(db, owner, 'd02_failed', { trigger: 'auto', requestId: KEY })
  assert.equal(replay.status, 200)
  const replayed = await replay.json()
  assert.equal(replayed.trip.id, created.trip.id)
  assert.equal(replayed.trip.status, 'failed')
  assert.deepEqual(counts(db), before, '重放终态不得新建旅程')
})
