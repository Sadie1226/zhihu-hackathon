/**
 * D-A6-07 配额与兼容（独立验收）
 *
 * 新入口不是绕阀门：requestId 只做幂等，次数/间隔/active 三道原有约束一条都不许松。
 * 旧模式的合法请求语义也不许回退。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { handleTripRequest } from '../lib/trips/http.ts'
import { migrations } from '../lib/db/migrations.ts'
import { b8Migrations } from '../lib/db/migrations-b8.ts'
import { closeoutMigrations } from '../lib/db/migrations-closeout.ts'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import {
  KEY, KEY2, assertNoWrites, counts, createCall, isolated, secondOwner, tripRow,
} from './helpers/a6-d-fixtures.mjs'

function action(db, owner, tripId, kind, body) {
  return handleTripRequest(new Request(`http://local.test/api/trips/${tripId}/${kind}`, {
    method: 'POST', headers: { cookie: owner.cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), kind, tripId, () => db)
}

test('D-A6-07 新 key 仍受 6 小时间隔：刚出发过就 409，且不留 pending', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd07_gap')
  const first = (await (await createCall(db, owner, 'd07_gap', { trigger: 'auto', requestId: KEY })).json()).trip
  assert.equal((await action(db, owner, first.id, 'start', {})).status, 200)
  assert.equal(tripRow(db, first.id).status, 'running')

  const before = counts(db)
  const res = await createCall(db, owner, 'd07_gap', { trigger: 'auto', requestId: KEY2 })
  assert.equal(res.status, 409)
  assertNoWrites(db, before, '间隔不足时新意图不得落 pending')
})

/**
 * 反例：只证「间隔不足就 409」是半边证据 —— 判据若写成「一律拒绝」也能全绿。
 * 这里用同一判据的两侧各打一发：差 90 秒满 6 小时仍拒，过了 6 小时 90 秒必须放行。
 * 时间戳直接落在库里的 started_at 上，用真实时钟判，不注水时钟。
 */
test('D-A6-07 6 小时间隔反例：未满 6 小时 409，满 6 小时即放行并真落 pending', async t => {
  const { db } = isolated(t)
  const seedDone = (dogId, hoursAgo) => {
    const started = new Date(Date.now() - hoursAgo * 3600_000).toISOString()
    db.prepare(`INSERT INTO trip(id,dog_id,seq,status,trigger,created_at,started_at,ended_at)
      VALUES(?,?,1,'done','auto',?,?,?)`).run(`seed_${dogId}`, dogId, started, started, started)
  }

  // ① 窗内：差 90 秒才满 6 小时。
  const short = secondOwner(db, 'd07_gap_short')
  seedDone('d07_gap_short', 6 - 90 / 3600)
  const shortBefore = counts(db)
  const blocked = await createCall(db, short, 'd07_gap_short', { trigger: 'auto', requestId: KEY })
  assert.equal(blocked.status, 409)
  assert.equal((await blocked.json()).code, 'CONFLICT')
  assertNoWrites(db, shortBefore, '未满 6 小时不得落 pending')

  // ② 窗外：已过 6 小时 90 秒 —— 同一条判据必须放行。
  const ready = secondOwner(db, 'd07_gap_ready')
  seedDone('d07_gap_ready', 6 + 90 / 3600)
  const readyBefore = counts(db)
  const allowed = await createCall(db, ready, 'd07_gap_ready', { trigger: 'auto', requestId: KEY })
  assert.equal(allowed.status, 200, '间隔已满足时必须放行，不能一律拒绝')
  const created = (await allowed.json()).trip
  assert.equal(created.status, 'pending')
  assert.deepEqual(counts(db), { ...readyBefore, trips: readyBefore.trips + 1 }, '放行时才允许新增一行')
  assert.equal(tripRow(db, created.id).dog_id, 'd07_gap_ready')
})

test('D-A6-07 新 key 仍受每日次数：当天已两次出发后 409，且不留 pending', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd07_quota')
  const at = new Date().toISOString()
  for (const [i, status] of [[1, 'done'], [2, 'done']]) {
    db.prepare(`INSERT INTO trip(id,dog_id,seq,status,trigger,created_at,started_at,ended_at)
      VALUES(?,?,?,?, 'auto', ?, ?, ?)`).run(`d07_seed_${i}`, 'd07_quota', i, status,
      new Date(Date.now() - 3600_000 * (3 - i)).toISOString(), new Date(Date.now() - 3500_000 * (3 - i)).toISOString(), at)
  }
  const before = counts(db)
  const res = await createCall(db, owner, 'd07_quota', { trigger: 'auto', requestId: KEY })
  assert.equal(res.status, 409)
  assert.equal((await res.json()).code, 'CONFLICT')
  assertNoWrites(db, before, '超过当日次数不得落 pending')
})

test('D-A6-07 已有 active 时新 key：409，active 不被改写', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd07_active')
  const first = (await (await createCall(db, owner, 'd07_active', { trigger: 'auto', requestId: KEY })).json()).trip
  const before = tripRow(db, first.id)
  const res = await createCall(db, owner, 'd07_active', { trigger: 'auto', requestId: KEY2 })
  assert.equal(res.status, 409)
  assert.deepEqual(tripRow(db, first.id), before, '既有 active 不得被新意图改写')
  assert.equal(counts(db).trips, 1)
})

for (const [name, versions] of [['8', migrations], ['10', b8Migrations], ['11', closeoutMigrations]]) {
  test(`D-A6-07 旧模式 ${name}：requestId 409，原合法 create 仍 200`, async t => {
    const { db } = mailboxDatabase(t, versions)
    const owner = ownedDog(db, `d07_old_${name}`)
    const before = counts(db)
    const rejected = await createCall(db, owner, `d07_old_${name}`, { trigger: 'auto', requestId: KEY })
    assert.equal(rejected.status, 409)
    assertNoWrites(db, before, `旧模式 ${name} 拒新字段时不得留行`)
    const legacy = await createCall(db, owner, `d07_old_${name}`, { trigger: 'auto' })
    assert.equal(legacy.status, 200)
    assert.equal((await legacy.json()).trip.status, 'pending')
    assert.equal(counts(db).trips, 1)
  })
}

test('D-A6-07 12 模式不带 requestId：仍走原有随机 id 路径，不伪装成调度键', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd07_plain')
  const res = await createCall(db, owner, 'd07_plain', { trigger: 'auto' })
  assert.equal(res.status, 200)
  const trip = (await res.json()).trip
  assert.ok(!trip.id.startsWith('trip_owner_schedule_v1_'), '无键请求不得落调度前缀 id')
  assert.equal(trip.trigger, 'auto')
})
