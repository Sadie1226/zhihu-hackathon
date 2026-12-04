/* global setTimeout */
/**
 * D-A6-06 重入与晚回包（独立验收）
 *
 * 三个不许：不许并发重复创建；未 done 不许当归来；取消/晚包不许污染新身份。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTripActionFlow } from '../components/app-shell/trip-action-flow.ts'
import {
  KEY, advanceCall, controlledProvider, counts, createCall, isolated, listCall,
  receiptRow, secondOwner, seedMaterial, tripRow,
} from './helpers/a6-d-fixtures.mjs'

const signal = () => new AbortController().signal

test('D-A6-06 同帧双击：第二次直接返回 null，只创建一趟、只推进一次', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd06_double')
  secondOwner(db, 'd06_double_peer')
  seedMaterial(db, { id: 'd06_double' }, { id: 'd06_double_peer' })
  const provider = controlledProvider()
  let creates = 0
  let advances = 0
  const ports = {
    list: async () => (await (await listCall(db, owner, 'd06_double')).json()).trips,
    create: async (_signal, key) => {
      creates += 1
      const res = await createCall(db, owner, 'd06_double', { trigger: 'auto', requestId: key })
      return (await res.json()).trip
    },
    advance: async id => {
      advances += 1
      // 拉开窗口，双击若没被 busy 挡住就会在这里并发第二次。
      await new Promise(resolve => setTimeout(resolve, 30))
      const res = await advanceCall(db, owner, id, provider.provider)
      const body = await res.json()
      return { trip: body.trip, phase: body.phase }
    },
  }
  const flow = createTripActionFlow(ports)
  const first = flow.run(signal())
  assert.equal(await flow.run(signal()), null, '同一帧第二次点击必须被 busy 挡掉')
  const done = await first
  assert.equal(done.trip.status, 'done')
  assert.equal(creates, 1)
  assert.equal(advances, 1)
  assert.equal(counts(db).trips, 1)
})

test('D-A6-06 非完成阶段（partial）：保留同一趟，下一击不创建新趟、也不假称归来', async () => {
  let creates = 0
  const advances = []
  let phase = 'partial'
  const flow = createTripActionFlow({
    list: async () => [],
    create: async () => { creates += 1; return { id: 'same', status: 'pending' } },
    advance: async id => {
      advances.push(id)
      return { trip: { id, status: phase === 'partial' ? 'running' : 'done' }, phase }
    },
  })
  const first = await flow.run(signal())
  assert.equal(first.phase, 'partial')
  assert.equal(first.trip.status, 'running', '未 done 不能当归来')
  phase = 'confirmed'
  const second = await flow.run(signal())
  assert.equal(second.trip.status, 'done')
  assert.equal(creates, 1, 'partial 之后仍是同一趟')
  assert.deepEqual(advances, ['same', 'same'])
})

test('D-A6-06 真实 503：本趟保持 running，重试复用同一趟而不是新建', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd06_503')
  secondOwner(db, 'd06_503_peer')
  seedMaterial(db, { id: 'd06_503' }, { id: 'd06_503_peer' })
  const provider = controlledProvider()
  provider.failNext(1)
  let creates = 0
  const ports = {
    list: async () => (await (await listCall(db, owner, 'd06_503')).json()).trips,
    create: async (_signal, key) => { creates += 1; return (await (await createCall(db, owner, 'd06_503', { trigger: 'auto', requestId: key })).json()).trip },
    advance: async id => {
      const res = await advanceCall(db, owner, id, provider.provider)
      if (res.status !== 200) throw Object.assign(new Error('advance failed'), { status: res.status })
      const body = await res.json()
      return { trip: body.trip, phase: body.phase }
    },
  }
  const flow = createTripActionFlow(ports)
  await assert.rejects(flow.run(signal()), /advance failed/)
  const running = db.prepare("SELECT * FROM trip WHERE dog_id='d06_503'").get()
  assert.equal(running.status, 'running', '搜索失败不得把趟结束掉')
  assert.equal(counts(db).trips, 1)
  const resumed = await flow.run(signal())
  assert.equal(resumed.trip.id, running.id)
  assert.equal(resumed.trip.status, 'done')
  assert.equal(creates, 1, '重试不得新建')
})

test('D-A6-06 取消只作用于客户端：服务端已落库的 pending 不会被「撤销」', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd06_abort')
  secondOwner(db, 'd06_abort_peer')
  seedMaterial(db, { id: 'd06_abort' }, { id: 'd06_abort_peer' })
  const controller = new AbortController()
  const ports = {
    list: async () => [],
    create: async (_signal, key) => {
      const trip = (await (await createCall(db, owner, 'd06_abort', { trigger: 'auto', requestId: key })).json()).trip
      controller.abort() // 服务端已经写入，客户端此时取消
      return trip
    },
    advance: async id => ({ trip: { id, status: 'done' }, phase: 'confirmed' }),
  }
  const flow = createTripActionFlow(ports)
  await assert.rejects(flow.run(controller.signal), /aborted|AbortError/i)
  const row = db.prepare("SELECT * FROM trip WHERE dog_id='d06_abort'").get()
  assert.equal(row.status, 'pending', '取消不是服务端撤销：趟仍在')
  // 服务端仍可推进，证明只是客户端放弃了这个回包。
  const provider = controlledProvider()
  const advanced = await advanceCall(db, owner, row.id, provider.provider)
  assert.equal(advanced.status, 200)
  assert.equal(tripRow(db, row.id).status, 'done')
})

test('D-A6-06 晚回包不串身份：旧身份的 trip 不能被新身份推进，新身份自建自己的趟', async t => {
  const { db } = isolated(t)
  const first = secondOwner(db, 'd06_id_a')
  const second = secondOwner(db, 'd06_id_b')
  secondOwner(db, 'd06_id_peer')
  seedMaterial(db, { id: 'd06_id_a' }, { id: 'd06_id_peer' })
  const oldTrip = (await (await createCall(db, first, 'd06_id_a', { trigger: 'auto', requestId: KEY })).json()).trip

  // 旧回包（属于 first）到达时，页面已经是 second 的身份。
  const provider = controlledProvider()
  const stolen = await advanceCall(db, second, oldTrip.id, provider.provider)
  assert.equal(stolen.status, 404, '新身份不能推进旧身份的趟')
  assert.equal(tripRow(db, oldTrip.id).status, 'pending')

  // 新身份自己的操作落在自己狗上，键相同也不冲突。
  const own = await createCall(db, second, 'd06_id_b', { trigger: 'auto', requestId: KEY })
  assert.equal(own.status, 200)
  assert.notEqual((await own.json()).trip.id, oldTrip.id)
  assert.equal(tripRow(db, oldTrip.id).status, 'pending', '旧趟不被新身份污染')
  assert.equal(counts(db).trips, 2)
  // 旧身份的消费回执也没被动过。
  assert.equal(receiptRow(db, 'mat_a6d').consumed_trip_id, null)
})
