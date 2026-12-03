/**
 * D-A6-08 持久回执与重启（独立验收）
 *
 * 「重启」在这里是**关掉连接、用同一隔离 12 库重新开**（真进程重启由 HTTP runner 另行验）；
 * 回执的判据不是「又返回 200」，而是 trip/Message/消费时间一个都不许变。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDatabase } from '../lib/db/bootstrap.ts'
import { a4Migrations } from '../lib/db/migrations-a4.ts'
import { handleTripRequest } from '../lib/trips/http.ts'
import {
  KEY, KEY2, advanceCall, bindingRow, controlledProvider, counts, createCall, isolated,
  messageRowFor, receiptRow, secondOwner, seedMaterial, tripRow,
} from './helpers/a6-d-fixtures.mjs'

const readGet = (db, owner, path, action, id) => handleTripRequest(
  new Request(`http://local.test${path}`, { method: 'GET', headers: { cookie: owner.cookie } }), action, id, () => db,
)

test('D-A6-08 首次成功后重放 advance：confirmed + 回执时间不动 + 不再搜索', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd08_replay')
  secondOwner(db, 'd08_replay_peer')
  const material = seedMaterial(db, { id: 'd08_replay' }, { id: 'd08_replay_peer' })
  const trip = (await (await createCall(db, owner, 'd08_replay', { trigger: 'auto', requestId: KEY })).json()).trip
  const provider = controlledProvider()
  assert.equal((await advanceCall(db, owner, trip.id, provider.provider)).status, 200)
  const first = {
    trip: tripRow(db, trip.id), message: messageRowFor(db, trip.id),
    material: receiptRow(db, material.materialId), binding: bindingRow(db, trip.id),
  }
  assert.equal(first.trip.status, 'done')
  assert.equal(first.material.consumed_trip_id, trip.id)
  assert.equal(provider.queries.length, 1)

  const replay = await advanceCall(db, owner, trip.id, provider.provider)
  assert.equal(replay.status, 200)
  const body = await replay.json()
  assert.equal(body.phase, 'confirmed')
  assert.deepEqual({
    trip: tripRow(db, trip.id), message: messageRowFor(db, trip.id),
    material: receiptRow(db, material.materialId), binding: bindingRow(db, trip.id),
  }, first, '重放不得改动任何回执字段')
  assert.equal(provider.queries.length, 1, '重放不得再搜索')
})

test('D-A6-08 只读接口不推进：GET 多次后状态/回执/搜索次数都不变', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd08_read')
  secondOwner(db, 'd08_read_peer')
  const material = seedMaterial(db, { id: 'd08_read' }, { id: 'd08_read_peer' })
  const trip = (await (await createCall(db, owner, 'd08_read', { trigger: 'auto', requestId: KEY })).json()).trip
  const provider = controlledProvider()
  await advanceCall(db, owner, trip.id, provider.provider)
  const before = counts(db)
  const rowBefore = tripRow(db, trip.id)
  const consumed = receiptRow(db, material.materialId).consumed_at
  for (let i = 0; i < 3; i++) {
    assert.equal((await readGet(db, owner, '/api/dogs/d08_read/trips', 'list', 'd08_read')).status, 200)
    assert.equal((await readGet(db, owner, `/api/trips/${trip.id}`, 'get', trip.id)).status, 200)
  }
  assert.deepEqual(counts(db), before)
  assert.deepEqual(tripRow(db, trip.id), rowBefore)
  assert.equal(receiptRow(db, material.materialId).consumed_at, consumed)
  assert.equal(provider.queries.length, 1)
})

test('D-A6-08 关闭连接后用同一 12 库重开：回执与首次时间不变，重放不搜索', async t => {
  const { db, path } = isolated(t)
  const owner = secondOwner(db, 'd08_restart')
  secondOwner(db, 'd08_restart_peer')
  const material = seedMaterial(db, { id: 'd08_restart' }, { id: 'd08_restart_peer' })
  const trip = (await (await createCall(db, owner, 'd08_restart', { trigger: 'auto', requestId: KEY })).json()).trip
  const provider = controlledProvider()
  await advanceCall(db, owner, trip.id, provider.provider)
  const snapshot = {
    trip: tripRow(db, trip.id), message: messageRowFor(db, trip.id),
    material: receiptRow(db, material.materialId), binding: bindingRow(db, trip.id),
  }
  assert.ok(snapshot.binding.message_id)

  // 关源、重开：模拟新进程第一次打开同一个库。
  db.close()
  const reopened = openDatabase(path, a4Migrations)
  assert.deepEqual({
    trip: tripRow(reopened, trip.id), message: messageRowFor(reopened, trip.id),
    material: receiptRow(reopened, material.materialId), binding: bindingRow(reopened, trip.id),
  }, snapshot, '新连接读到的回执必须逐字段一致')

  const replay = await advanceCall(reopened, owner, trip.id, provider.provider)
  assert.equal(replay.status, 200)
  assert.equal((await replay.json()).phase, 'confirmed')
  assert.equal(provider.queries.length, 1, '新进程重放不得触发搜索')
  const persisted = receiptRow(reopened, material.materialId)
  for (const key of ['id', 'text', 'category', 'created_at', 'consumed_trip_id', 'consumed_at', 'revoked_at']) {
    assert.equal(persisted[key], snapshot.material[key], `重开后 ${key} 不一致`)
  }
  reopened.close()
})

test('D-A6-08 源材料撤销后重放：既有回执不被改写，也不二次消费', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd08_revoke')
  secondOwner(db, 'd08_revoke_peer')
  const material = seedMaterial(db, { id: 'd08_revoke' }, { id: 'd08_revoke_peer' })
  const trip = (await (await createCall(db, owner, 'd08_revoke', { trigger: 'auto', requestId: KEY })).json()).trip
  const provider = controlledProvider()
  await advanceCall(db, owner, trip.id, provider.provider)
  const snapshot = { material: receiptRow(db, material.materialId), binding: bindingRow(db, trip.id) }

  // 撤销源材料（历史行保留，不是删除）。
  db.prepare('UPDATE reply_material SET revoked_at=? WHERE id=?').run(new Date().toISOString(), material.materialId)
  const replay = await advanceCall(db, owner, trip.id, provider.provider)
  assert.equal(replay.status, 200)
  assert.equal((await replay.json()).phase, 'confirmed')
  const afterRevoke = receiptRow(db, material.materialId)
  assert.equal(afterRevoke.consumed_trip_id, snapshot.material.consumed_trip_id, '撤销不得改写消费归属')
  assert.equal(afterRevoke.consumed_at, snapshot.material.consumed_at, '撤销不得刷新消费时间')
  assert.ok(afterRevoke.revoked_at, '自证撤销确实写进去了')
  for (const key of Object.keys(snapshot.binding)) {
    assert.equal(bindingRow(db, trip.id)[key], snapshot.binding[key], `回执字段 ${key} 被撤销改动`)
  }
  assert.equal(provider.queries.length, 1, '撤销后重放不得再搜索')
})

/**
 * 快照必须在第二趟**开跑之前**取：之前写成「第二趟推进后再读一次，然后自己跟自己比」，
 * 那条断言恒真 —— 第二趟真把 consumed_at 刷新了也照样绿。这里把快照钉在开跑前，
 * 第二趟创建、推进两个时点各比一次，并且逐字段比整行。
 */
test('D-A6-08 材料排他：第二趟开跑前的消费快照，创建与推进都不得改动它', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd08_exclusive')
  secondOwner(db, 'd08_exclusive_peer')
  const material = seedMaterial(db, { id: 'd08_exclusive' }, { id: 'd08_exclusive_peer' })
  const first = (await (await createCall(db, owner, 'd08_exclusive', { trigger: 'auto', requestId: KEY })).json()).trip
  const provider = controlledProvider()
  await advanceCall(db, owner, first.id, provider.provider)
  assert.equal(receiptRow(db, material.materialId).consumed_trip_id, first.id)

  // 第二份材料：证明第二趟确实会消费材料，不是「整条路径根本没跑」。
  const fresh = seedMaterial(db, { id: 'd08_exclusive' }, { id: 'd08_exclusive_peer' },
    { tag: '_2', seq: 2, at: '2026-12-02T01:00:00.000Z' })

  // 把第一趟推到 7 小时前，让间隔允许第二趟（只改时间列，不动回执语义）。
  const started = new Date(Date.now() - 7 * 3600_000).toISOString()
  const ended = new Date(Date.now() - 6.9 * 3600_000).toISOString()
  db.prepare('UPDATE trip SET started_at=?, ended_at=? WHERE id=?').run(started, ended, first.id)
  db.prepare('UPDATE message SET created_at=? WHERE trip_id=?').run(ended, first.id)

  // 第二趟开跑之前：把第一趟的回执整行固定下来。
  const beforeSecond = {
    receipt: receiptRow(db, material.materialId),
    binding: bindingRow(db, first.id),
    message: messageRowFor(db, first.id),
    queries: provider.queries.length,
  }
  assert.equal(beforeSecond.receipt.consumed_trip_id, first.id)
  assert.ok(beforeSecond.receipt.consumed_at, '自证第一趟确实写过消费时间')
  assert.ok(beforeSecond.binding.message_id, '自证第一趟确实绑过回执')
  assert.equal(beforeSecond.queries, 1)

  const second = await createCall(db, owner, 'd08_exclusive', { trigger: 'auto', requestId: KEY2 })
  assert.equal(second.status, 200, '间隔满足后新意图应当允许')
  const trip2 = (await second.json()).trip
  assert.deepEqual(receiptRow(db, material.materialId), beforeSecond.receipt, '创建第二趟不得改动第一趟的消费回执')
  assert.deepEqual(bindingRow(db, first.id), beforeSecond.binding, '创建第二趟不得改动第一趟的绑定')

  const advanced = await advanceCall(db, owner, trip2.id, provider.provider)
  assert.equal(advanced.status, 200)
  assert.equal(tripRow(db, trip2.id).status, 'done')

  // 推进之后逐字段比：消费归属/时间/撤销位一个都不许变。
  assert.deepEqual(receiptRow(db, material.materialId), beforeSecond.receipt,
    '第二趟不得改写已消费材料的任何字段（归属、消费时间、撤销位）')
  assert.deepEqual(bindingRow(db, first.id), beforeSecond.binding, '第二趟不得改写第一趟的绑定回执')
  assert.deepEqual(messageRowFor(db, first.id), beforeSecond.message, '第二趟不得改写第一趟的 Message')
  assert.equal(bindingRow(db, trip2.id).material_id, fresh.materialId, '第二趟应改用第二份材料，而不是已消费的那份')
  assert.equal(receiptRow(db, fresh.materialId).consumed_trip_id, trip2.id, '第二份材料归第二趟')
  assert.equal(counts(db).messages, 2, '两趟各一条 Message，第二趟不是没跑')
  assert.equal(provider.queries.length, 2, '第二趟确实重新搜过，不是整体空转')
})
