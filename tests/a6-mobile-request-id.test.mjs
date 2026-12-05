import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTripActionFlow, createTripRequestId } from '../components/app-shell/trip-action-flow.ts'

const signal = () => new AbortController().signal
const trip = (id, status = 'pending') => ({ id, status })
const done = id => ({ trip: trip(id, 'done'), phase: 'confirmed' })
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

async function withCrypto(source, run) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  Object.defineProperty(globalThis, 'crypto', { value: source, configurable: true })
  try { return await run() }
  finally {
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor)
    else delete globalThis.crypto
  }
}

function fallbackCrypto() {
  let calls = 0
  const source = {
    getRandomValues(bytes) {
      assert.equal(this, source, 'Web Crypto methods must keep their receiver')
      assert.ok(bytes instanceof Uint8Array)
      assert.equal(bytes.length, 16)
      const offset = calls++
      for (let i = 0; i < bytes.length; i++) bytes[i] = (offset + i) & 0xff
      return bytes
    },
  }
  return { source, calls: () => calls }
}

test('mobile request ID prefers native randomUUID without calling fallback', async () => {
  const native = '867342dc-d006-478b-9ee0-a112ed087ba6'
  const source = {
    randomUUID() { assert.equal(this, source); return native },
    getRandomValues() { assert.fail('native UUID should not consume fallback randomness') },
  }
  await withCrypto(source, () => assert.equal(createTripRequestId(), native))
})

test('mobile HTTP fallback uses 16 secure bytes and fixes UUIDv4 version and variant bits', async () => {
  const random = fallbackCrypto()
  await withCrypto(random.source, () => {
    assert.equal(createTripRequestId(), '00010203-0405-4607-8809-0a0b0c0d0e0f')
    assert.match(createTripRequestId(), uuidV4)
    assert.equal(random.calls(), 2)
  })
})

test('fallback clears existing high version and variant bits instead of only adding them', async () => {
  await withCrypto({ getRandomValues: bytes => bytes.fill(255) }, () => {
    assert.equal(createTripRequestId(), 'ffffffff-ffff-4fff-bfff-ffffffffffff')
  })
})

test('mobile browser with no secure randomness fails in Chinese before creating or advancing', async () => {
  for (const source of [undefined, {}]) {
    await withCrypto(source, async () => {
      let writes = 0
      const flow = createTripActionFlow({
        list: async () => [],
        create: async () => { writes++; return trip('unexpected') },
        advance: async id => { writes++; return done(id) },
      })
      await assert.rejects(flow.run(signal()), /当前浏览器无法安全创建出行记录/)
      assert.equal(writes, 0)
    })
  }
})

test('fallback key survives a lost create response after server completion; a new intent gets a new key', async () => {
  const random = fallbackCrypto()
  await withCrypto(random.source, async () => {
    let calls = 0
    const keys = [], advanced = []
    const flow = createTripActionFlow({
      list: async () => [],
      create: async (_signal, key) => {
        keys.push(key)
        if (++calls === 1) throw Error('lost create response')
        return trip(key === keys[0] ? 'original' : 'next', 'done')
      },
      advance: async id => { advanced.push(id); return done(id) },
    })
    await assert.rejects(flow.run(signal()), /lost create response/)
    assert.equal((await flow.run(signal())).trip.id, 'original')
    assert.deepEqual(keys.slice(0, 2), [keys[0], keys[0]])
    assert.equal(random.calls(), 1, 'unknown failure must retain the first intent key')
    assert.equal((await flow.run(signal())).trip.id, 'next')
    assert.notEqual(keys[2], keys[0])
    assert.deepEqual(advanced, ['original', 'next'])
    assert.equal(random.calls(), 2)
  })
})

test('fallback key survives cancellation after create and retries the original create intent', async () => {
  const random = fallbackCrypto()
  await withCrypto(random.source, async () => {
    const controller = new AbortController()
    const keys = []
    let release, advances = 0
    const flow = createTripActionFlow({
      list: async () => [],
      create: async (_signal, key) => {
        keys.push(key)
        if (keys.length === 1) await new Promise(resolve => { release = resolve })
        return trip('saved')
      },
      advance: async id => { advances++; return done(id) },
    })
    const pending = flow.run(controller.signal)
    // Let list/create reach the in-flight request before cancelling it.
    await Promise.resolve()
    controller.abort()
    release()
    await assert.rejects(pending, { name: 'AbortError' })
    assert.equal(advances, 0)
    assert.equal((await flow.run(signal())).trip.id, 'saved')
    assert.equal(keys[0], keys[1])
    assert.equal(random.calls(), 1)
    assert.equal(advances, 1)
  })
})

test('a definite create409 still clears fallback intent and recovers the competing saved journey', async () => {
  const random = fallbackCrypto()
  await withCrypto(random.source, async () => {
    let rows = [], creates = 0
    const flow = createTripActionFlow({
      list: async () => rows,
      create: async () => {
        creates++
        rows = [trip('other-tab', 'running')]
        throw Object.assign(Error('already active'), { status: 409 })
      },
      advance: async id => done(id),
    })
    await assert.rejects(flow.run(signal()), /already active/)
    assert.equal((await flow.run(signal())).trip.id, 'other-tab')
    assert.equal(creates, 1)
    assert.equal(random.calls(), 1)
  })
})
