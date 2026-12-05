/**
 * D-A6-04 丢包恢复（独立验收）
 *
 * 两种丢包都要覆盖，不能只造 pending：
 * ① 请求已落库、响应丢了，原趟还没做完；
 * ② 请求已落库、响应丢了，期间另一标签把原趟做完了（done）。
 * 重试必须复用原创建键，回到原趟，不开第二趟、不重复搜索/消费。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTripActionFlow } from '../components/app-shell/trip-action-flow.ts'
import {
  KEY, advanceCall, bindingRow, controlledProvider, counts, createCall, isolated, listCall,
  messageRowFor, receiptRow, seedMaterial, secondOwner, tripRow,
} from './helpers/a6-d-fixtures.mjs'

const signal = () => new AbortController().signal

test('D-A6-04 已落库但响应丢失（原趟 pending）：重试同键回原趟，不新建', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd04_pending')
  const first = await (await createCall(db, owner, 'd04_pending', { trigger: 'auto', requestId: KEY })).json()
  const before = counts(db)
  const retry = await createCall(db, owner, 'd04_pending', { trigger: 'auto', requestId: KEY })
  assert.equal(retry.status, 200)
  assert.equal((await retry.json()).trip.id, first.trip.id)
  assert.equal(tripRow(db, first.trip.id).status, 'pending')
  assert.deepEqual(counts(db), before)
})

test('D-A6-04 响应丢失后另一标签完成原趟：重试回原 done，不再搜索、不重复消费', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd04_done')
  secondOwner(db, 'd04_peer')
  const material = seedMaterial(db, { id: 'd04_done' }, { id: 'd04_peer' })
  const lost = await (await createCall(db, owner, 'd04_done', { trigger: 'auto', requestId: KEY })).json()
  const provider = controlledProvider()
  // 另一标签：拿到同一个 active 趟并推进完成。
  const worker = await advanceCall(db, owner, lost.trip.id, provider.provider)
  assert.equal(worker.status, 200)
  assert.equal((await worker.json()).trip.status, 'done')
  const consumedAt = receiptRow(db, material.materialId).consumed_at
  const messageId = messageRowFor(db, lost.trip.id).id
  const searches = provider.queries.length
  const afterDone = counts(db)

  // 原标签带着原键重试。
  const retry = await createCall(db, owner, 'd04_done', { trigger: 'auto', requestId: KEY })
  assert.equal(retry.status, 200)
  const payload = await retry.json()
  assert.equal(payload.trip.id, lost.trip.id)
  assert.equal(payload.trip.status, 'done', '必须回到原 done，不是新建一趟')
  assert.equal(counts(db).trips, 1)
  assert.equal(provider.queries.length, searches, '重试不得再触发搜索')
  assert.equal(receiptRow(db, material.materialId).consumed_at, consumedAt, '不得重复消费')
  assert.equal(messageRowFor(db, lost.trip.id).id, messageId)
  assert.deepEqual(counts(db), afterDone)
  assert.ok(bindingRow(db, lost.trip.id).message_id)
})

test('D-A6-04 产品动作流：丢响应 → 另一标签做完 → 原标签重试仍回原趟', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd04_flow')
  secondOwner(db, 'd04_flow_peer')
  seedMaterial(db, { id: 'd04_flow' }, { id: 'd04_flow_peer' })
  const provider = controlledProvider()
  let drop = true

  const ports = {
    list: async () => (await (await listCall(db, owner, 'd04_flow')).json()).trips,
    create: async (_signal, key) => {
      const res = await createCall(db, owner, 'd04_flow', { trigger: 'auto', requestId: key })
      if (res.status !== 200) throw Object.assign(new Error('create rejected'), { status: res.status })
      const { trip } = await res.json()
      if (drop) { drop = false; throw new Error('response lost') }
      return trip
    },
    advance: async id => {
      const res = await advanceCall(db, owner, id, provider.provider)
      if (res.status !== 200) throw Object.assign(new Error('advance rejected'), { status: res.status })
      const body = await res.json()
      return { trip: body.trip, phase: body.phase }
    },
  }

  const flow = createTripActionFlow(ports)
  await assert.rejects(flow.run(signal()), /response lost/)
  const created = db.prepare("SELECT * FROM trip WHERE dog_id='d04_flow'").get()
  assert.equal(created.status, 'pending', '响应丢了，但服务端已经落库')

  // 另一标签（同一 owner 的另一个页面实例）把这一趟做完。
  const other = createTripActionFlow(ports)
  const worker = await other.run(signal())
  assert.equal(worker.trip.id, created.id)
  assert.equal(worker.trip.status, 'done')

  const searches = provider.queries.length
  const retried = await flow.run(signal())
  assert.equal(retried.trip.id, created.id, '原标签必须回原趟')
  assert.equal(retried.trip.status, 'done')
  assert.equal(counts(db).trips, 1, '全过程只有一趟')
  assert.equal(provider.queries.length, searches, '重试不再搜索')
})
