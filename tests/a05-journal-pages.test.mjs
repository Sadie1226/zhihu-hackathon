import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeTripPages, nextTripCursor, TripPageRequests } from '../components/closeout/trip-pages.ts'
import { accessDenied } from '../components/closeout/open-letter.ts'
import { journalClient } from '../components/e7/journal-client.ts'

const dogId = 'dog_history'
const trip = seq => ({ id: `trip_${seq}`, dogId, seq, status: 'done', trigger: 'auto',
  createdAt: '2026-12-01T00:00:00.000Z', startedAt: '2026-12-01T00:00:00.000Z', endedAt: '2026-12-01T01:00:00.000Z', wishId: null })

test('53 records merge in sequence order; retry overlap is unique and newest server state wins', () => {
  const first = Array.from({ length: 50 }, (_, i) => trip(53 - i))
  first[49] = { ...first[49], status: 'running', endedAt: null }
  const older = [trip(4), trip(3), trip(2), trip(1)]
  const rows = mergeTripPages(first, older, dogId)
  assert.equal(rows.length, 53)
  assert.deepEqual(rows.map(row => row.seq), Array.from({ length: 53 }, (_, i) => 53 - i))
  assert.equal(rows.find(row => row.seq === 4), older[0])
  assert.equal(rows.find(row => row.seq === 4).status, 'done')
  assert.deepEqual(mergeTripPages(rows, older, dogId), rows)
  assert.deepEqual(mergeTripPages([], [trip(1), trip(3), trip(2)], dogId).map(row => row.seq), [3, 2, 1])
  assert.equal(first.length, 50)
})

test('a trip from another owner scope is rejected instead of entering cached history', () => {
  assert.throws(() => mergeTripPages([trip(3)], [{ ...trip(2), dogId: 'dog_other' }], dogId), /当前伙伴/)
  for (const seq of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => mergeTripPages([], [{ ...trip(1), seq }], dogId), /当前伙伴/)
  }
})

test('cursor follows the last stored sequence and must make progress; missing fixture cursor means oldest page', () => {
  assert.equal(nextTripCursor({ trips: [trip(3), trip(2)], nextBeforeSeq: 2 }), 2)
  assert.equal(nextTripCursor({ trips: [trip(1)], nextBeforeSeq: null }, 2), null)
  assert.equal(nextTripCursor({ trips: [trip(1)] }), null)
  for (const page of [
    { trips: [], nextBeforeSeq: 2 },
    { trips: [trip(2)], nextBeforeSeq: 3 },
    { trips: [trip(2)], nextBeforeSeq: 2 },
    { trips: [trip(1)], nextBeforeSeq: 1.5 },
  ]) assert.throws(() => nextTripCursor(page, 2), /页码/)
})

test('two rapid earlier clicks share one request and a cancelled completion cannot unlock a refresh', () => {
  const requests = new TripPageRequests()
  const earlier = requests.begin()
  assert(earlier)
  assert.equal(requests.begin(), null)
  const refresh = requests.replace()
  assert.equal(earlier.signal.aborted, true)
  assert.equal(requests.isCurrent(earlier), false)
  requests.finish(earlier)
  assert.equal(requests.begin(), null)
  assert.equal(requests.isCurrent(refresh), true)
  requests.finish(refresh)
  assert(requests.begin())
  requests.cancel()
})

test('a late older-page reply after refresh or scope cleanup cannot publish stale history', async () => {
  const requests = new TripPageRequests()
  const earlier = requests.begin()
  let release
  const pending = new Promise(resolve => { release = resolve })
  let visible = [trip(53)]
  const response = pending.then(rows => {
    if (requests.isCurrent(earlier)) visible = mergeTripPages(visible, rows, dogId)
    requests.finish(earlier)
  })
  const refresh = requests.replace()
  visible = [trip(54)]
  release([trip(3), trip(2)])
  await response
  assert.deepEqual(visible.map(row => row.seq), [54])
  assert.equal(requests.isCurrent(refresh), true)
  requests.cancel()
  assert.equal(requests.isCurrent(refresh), false)
})

test('real journal client sends the cursor only for earlier requests and keeps no-store and cancellation', async () => {
  const previous = globalThis.fetch
  const requests = []
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init })
    return Response.json({ trips: [trip(3)], nextBeforeSeq: 3 })
  }
  try {
    const controller = new AbortController()
    await journalClient.trips('dog/one', controller.signal)
    const page = await journalClient.trips('dog/one', controller.signal, 4)
    assert.equal(page.nextBeforeSeq, 3)
    assert.equal(requests[0].url, '/api/dogs/dog%2Fone/trips?limit=50')
    assert.equal(requests[1].url, '/api/dogs/dog%2Fone/trips?limit=50&beforeSeq=4')
    for (const { init } of requests) {
      assert.equal(init.cache, 'no-store')
      assert.equal(init.credentials, 'same-origin')
      assert.equal(init.signal, controller.signal)
    }
  } finally { globalThis.fetch = previous }
})

test('journal HTTP denials retain their status so a stale private page can be cleared while network errors stay retryable', async () => {
  const previous = globalThis.fetch
  try {
    for (const status of [401, 403, 404, 503]) {
      globalThis.fetch = async () => new Response('{}', { status })
      await assert.rejects(journalClient.trips(dogId, new AbortController().signal), error =>
        error.status === status && accessDenied(error) === (status !== 503))
    }
    const failure = new TypeError('offline')
    globalThis.fetch = async () => { throw failure }
    await assert.rejects(journalClient.trips(dogId, new AbortController().signal), error => error === failure && !accessDenied(error))
  } finally { globalThis.fetch = previous }
})
