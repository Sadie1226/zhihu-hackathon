/**
 * D-A6-05 明确冲突恢复（独立验收）
 *
 * 与 D-A6-04 的分界：**明确的 409** 表示本次意图没落库，可以释放键、重新读权威状态；
 * **未知结果/网络丢包** 不能释放键（那条在 D-A6-04 验）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTripActionFlow } from '../components/app-shell/trip-action-flow.ts'
import {
  KEY, KEY2, advanceCall, controlledProvider, counts, createCall, isolated, listCall,
  seedMaterial, secondOwner, tripRow,
} from './helpers/a6-d-fixtures.mjs'

const signal = () => new AbortController().signal

test('D-A6-05 两标签都先读到空：后写者 409，重新读权威 active 后推进同一趟', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd05_race')
  secondOwner(db, 'd05_race_peer')
  seedMaterial(db, { id: 'd05_race' }, { id: 'd05_race_peer' })
  const provider = controlledProvider()

  // 两个标签都先读：都是空。
  assert.deepEqual((await (await listCall(db, owner, 'd05_race')).json()).trips, [])
  assert.deepEqual((await (await listCall(db, owner, 'd05_race')).json()).trips, [])

  const tabA = await createCall(db, owner, 'd05_race', { trigger: 'auto', requestId: KEY })
  assert.equal(tabA.status, 200)
  const winner = (await tabA.json()).trip
  const tabB = await createCall(db, owner, 'd05_race', { trigger: 'auto', requestId: KEY2 })
  assert.equal(tabB.status, 409, '后写者必须拿到明确 409，而不是又开一趟')
  assert.equal((await tabB.json()).code, 'CONFLICT')
  assert.equal(counts(db).trips, 1)

  // 重新做一次权威读取（页面恢复路径），推进已有的 active。
  const refreshed = (await (await listCall(db, owner, 'd05_race')).json()).trips
  assert.equal(refreshed.length, 1)
  assert.equal(refreshed[0].id, winner.id)
  const advanced = await advanceCall(db, owner, refreshed[0].id, provider.provider)
  assert.equal(advanced.status, 200)
  assert.equal((await advanced.json()).trip.status, 'done')
  assert.equal(counts(db).trips, 1, '恢复后仍然只有一趟')
})

test('D-A6-05 产品动作流：读到过期空列表 → create 409 → 下次点击恢复并推进，不重发失败键', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd05_flow')
  secondOwner(db, 'd05_flow_peer')
  seedMaterial(db, { id: 'd05_flow' }, { id: 'd05_flow_peer' })
  const provider = controlledProvider()

  // 竞争标签先建好一趟，但本标签读到的仍是过期空列表。
  const competitor = await (await createCall(db, owner, 'd05_flow', { trigger: 'auto', requestId: KEY })).json()
  let stale = true
  const keys = []
  let creates = 0
  const ports = {
    list: async () => stale ? [] : (await (await listCall(db, owner, 'd05_flow')).json()).trips,
    create: async (_signal, key) => {
      creates += 1
      keys.push(key)
      const res = await createCall(db, owner, 'd05_flow', { trigger: 'auto', requestId: key })
      if (res.status !== 200) throw Object.assign(new Error('create rejected'), { status: res.status })
      return (await res.json()).trip
    },
    advance: async id => {
      const res = await advanceCall(db, owner, id, provider.provider)
      if (res.status !== 200) throw Object.assign(new Error('advance rejected'), { status: res.status })
      const body = await res.json()
      return { trip: body.trip, phase: body.phase }
    },
  }

  const flow = createTripActionFlow(ports)
  await assert.rejects(flow.run(signal()), /create rejected/)
  assert.equal(creates, 1)
  assert.equal(counts(db).trips, 1, '409 不得留下第二趟')

  stale = false
  const recovered = await flow.run(signal())
  assert.equal(recovered.trip.id, competitor.trip.id, '恢复的是竞争标签那一趟，不是新建')
  assert.equal(recovered.trip.status, 'done')
  assert.equal(creates, 1, '恢复路径不该再发 create（更不该重发失败键）')
  assert.equal(counts(db).trips, 1)
  assert.equal(tripRow(db, competitor.trip.id).status, 'done')
})
