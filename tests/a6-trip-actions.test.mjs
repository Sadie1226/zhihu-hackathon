import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTripActionFlow } from '../components/app-shell/trip-action-flow.ts'

const trip = (id, status = 'pending') => ({ id, status })
const signal = () => new AbortController().signal

test('A6 explicit action creates once, advances empty server-selected journey and blocks concurrent clicks', async () => {
  let release, creates = 0, advances = 0
  const wait = new Promise(resolve => { release = resolve })
  const flow = createTripActionFlow({ list: async () => [], create: async () => { creates++; await wait; return trip('one') },
    advance: async id => { advances++; return { trip: trip(id, 'done'), phase: 'complete' } } })
  const first = flow.run(signal())
  assert.equal(await flow.run(signal()), null)
  release(); assert.equal((await first).trip.id, 'one')
  assert.equal(creates, 1); assert.equal(advances, 1)
})

test('A6 lost create response replays same creation key instead of creating another', async () => {
  let active = [], creates = 0, calls = 0
  const keys = []
  const flow = createTripActionFlow({ list: async () => active,
    create: async (_signal, key) => { keys.push(key); if (++calls === 1) { creates++; active = [trip('saved')]; throw new Error('response lost') } return active[0] },
    advance: async id => ({ trip: trip(id, 'done'), phase: 'returned' }) })
  await assert.rejects(flow.run(signal()), /response lost/)
  assert.equal((await flow.run(signal())).trip.id, 'saved'); assert.equal(creates, 1)
  assert.equal(keys[0], keys[1])
})

test('A6 lost create response after another worker finishes restores original done trip and only a new explicit action changes key', async () => {
  let rows = [], calls = 0
  const keys = [], advanced = []
  const flow = createTripActionFlow({ list: async () => rows,
    create: async (_signal, key) => {
      keys.push(key)
      if (++calls === 1) { rows = [trip('completed', 'done')]; throw Error('lost create response') }
      return trip(key === keys[0] ? 'completed' : 'next', 'done')
    },
    advance: async id => { advanced.push(id); return { trip: trip(id, 'done'), phase: 'confirmed' } },
  })
  await assert.rejects(flow.run(signal()), /lost create/)
  assert.equal((await flow.run(signal())).trip.id, 'completed')
  assert.equal(keys[0], keys[1]); assert.deepEqual(advanced, ['completed'])
  assert.equal((await flow.run(signal())).trip.id, 'next')
  assert.notEqual(keys[2], keys[0])
})

test('A6 lost advance response retries saved ID even after server completed it', async () => {
  let active = [], creates = 0, attempt = 0
  const ids = []
  const flow = createTripActionFlow({ list: async () => active,
    create: async () => { creates++; active = [trip('saved')]; return active[0] },
    advance: async id => { ids.push(id); if (++attempt === 1) { active = [trip(id, 'done')]; throw new Error('lost') }
      return { trip: trip(id, 'done'), phase: 'replayed' } } })
  await assert.rejects(flow.run(signal()), /lost/)
  assert.equal((await flow.run(signal())).phase, 'replayed')
  assert.equal(creates, 1); assert.deepEqual(ids, ['saved', 'saved'])
})

test('A6 partial stays same journey; next explicit action resumes without creating', async () => {
  let creates = 0
  const flow = createTripActionFlow({ list: async () => [], create: async () => { creates++; return trip('partial') },
    advance: async id => ({ trip: trip(id, 'running'), phase: 'partial' }) })
  assert.equal((await flow.run(signal())).trip.status, 'running')
  assert.equal((await flow.run(signal())).trip.id, 'partial'); assert.equal(creates, 1)
})

test('A6 aborted scope never creates or advances after a late list reply', async () => {
  let resolve, writes = 0
  const controller = new AbortController()
  const flow = createTripActionFlow({ list: () => new Promise(done => { resolve = done }),
    create: async () => { writes++; return trip('no') }, advance: async () => { writes++; throw new Error('no') } })
  const pending = flow.run(controller.signal); controller.abort(); resolve([])
  await assert.rejects(pending, { name: 'AbortError' }); assert.equal(writes, 0)
})

test('A6 multiple active journeys fail closed and do not advance a guessed ID', async () => {
  let writes = 0
  const flow = createTripActionFlow({ list: async () => [trip('a'), trip('b', 'running')],
    create: async () => { writes++; return trip('c') }, advance: async () => { writes++; throw new Error('no') } })
  await assert.rejects(flow.run(signal()), /重新核对/); assert.equal(writes, 0)
})

test('A6 definite create conflict recovers competing tabs active journey on next retry', async () => {
  let rows = [], creates = 0
  const advanced = []
  const flow = createTripActionFlow({ list: async () => rows,
    create: async () => { creates++; rows = [trip('other-tab', 'running')]; throw Object.assign(Error('active already exists'), { status: 409 }) },
    advance: async id => { advanced.push(id); return { trip: trip(id, 'done'), phase: 'confirmed' } },
  })
  await assert.rejects(flow.run(signal()), /active already exists/)
  assert.equal((await flow.run(signal())).trip.id, 'other-tab')
  assert.equal(creates, 1); assert.deepEqual(advanced, ['other-tab'])
})
