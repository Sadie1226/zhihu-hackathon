import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers'
import { createTripActionFlow } from '../components/app-shell/trip-action-flow.ts'

const trip = (id, status = 'running') => ({ id, dogId: 'dog_a', seq: 1, status,
  trigger: 'auto', createdAt: '2026-12-05T00:00:00.000Z', startedAt: '2026-12-05T00:00:00.000Z', endedAt: null, wishId: null })
const signal = () => new AbortController().signal

test('timed departure accepts the stored running trip without starting discovery or returning in the browser', async () => {
  let advanced = 0
  const flow = createTripActionFlow({ list: async () => [], create: async () => trip('accepted'),
    advance: async () => { advanced++; throw new Error('must not run on departure') } })
  const result = await flow.run(signal(), true)
  assert.equal(result.phase, 'accepted')
  assert.equal(result.trip.id, 'accepted')
  assert.equal(result.trip.status, 'running')
  assert.equal(advanced, 0)
})

test('lost timed departure reply retains the original create key even after the worker finishes', async () => {
  const keys = []
  let rows = [], advanced = 0
  const flow = createTripActionFlow({ list: async () => rows,
    create: async (_signal, key) => {
      keys.push(key)
      if (keys.length === 1) { rows = [trip('saved', 'done')]; throw new Error('reply lost') }
      return trip('saved', 'done')
    }, advance: async () => { advanced++; throw new Error('must not run') } })
  await assert.rejects(flow.run(signal(), true), /reply lost/)
  const replay = await flow.run(signal(), true)
  assert.equal(replay.trip.id, 'saved')
  assert.equal(replay.trip.status, 'done')
  assert.equal(keys[1], keys[0])
  assert.equal(advanced, 0)
})

test('cancelling a timed departure preserves its create intent and ignores the late result', async () => {
  const controller = new AbortController()
  const keys = []
  let release
  const flow = createTripActionFlow({ list: async () => [],
    create: async (_signal, key) => {
      keys.push(key)
      if (keys.length === 1) await new Promise(done => { release = done })
      return trip('same')
    }, advance: async () => { throw new Error('must not run') } })
  const first = flow.run(controller.signal, true)
  await new Promise(done => setImmediate(done))
  controller.abort()
  release()
  await assert.rejects(first, { name: 'AbortError' })
  assert.equal((await flow.run(signal(), true)).trip.id, 'same')
  assert.equal(keys[0], keys[1])
})
