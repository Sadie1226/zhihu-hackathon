import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deferred, settle, tripActionsHarness } from './helpers/a6-action-harness.mjs'

const returned = id => ({ trip: { id, status: 'done' }, phase: 'confirmed' })

test('A6 action effect replay cancels old advance, releases busy, and retries the saved journey', async () => {
  let attempts = 0
  const h = tripActionsHarness({ advance(signal, id) {
    if (++attempts === 1) return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new globalThis.DOMException('Aborted', 'AbortError')), { once: true })
    })
    return Promise.resolve(returned(id))
  } })
  h.mount(); await settle(); h.click(); await settle()
  assert.equal(h.render().props['aria-busy'], true)
  assert.equal(h.advancedIds.length, 1)
  h.replayEffects(); await settle()
  const view = h.render()
  assert.equal(view.props['aria-busy'], false, 'cancelled owner must return its operation lock')
  assert.equal(view.props.children[0].props.disabled, false)
  assert.match(h.text(), /读取已中断/)
  assert.equal(h.changes, 0); assert.equal(h.commits.length, 0)
  h.click(); await settle()
  assert.equal(h.creates, 1)
  assert.deepEqual(h.advancedIds, ['saved_trip', 'saved_trip'])
  assert.equal(h.render().props['aria-busy'], false)
  assert.equal(h.changes, 1); assert.equal(h.commits.length, 3)
  h.unmount()
})

test('A6 unmounted action discards a late successful response without state or commit writes', async () => {
  const late = deferred()
  const h = tripActionsHarness({ advance: () => late.promise })
  h.mount(); await settle(); h.click(); await settle()
  const ref = h.actionRef()
  h.unmount()
  assert.equal(ref.current.signal.aborted, true)
  late.resolve(returned('saved_trip')); await settle()
  assert.equal(ref.current, null, 'unmount still releases the completed operation reference')
  assert.equal(h.stateWritesAfterUnmount, 0)
  assert.equal(h.changes, 0); assert.equal(h.commits.length, 0)
})

test('A6 cancelled late success never becomes visible or broadcasts stale committed resources', async () => {
  const late = deferred()
  const h = tripActionsHarness({ advance: () => late.promise })
  h.mount(); await settle(); h.click(); await settle()
  h.replayEffects(); await settle()
  late.resolve(returned('saved_trip')); await settle()
  assert.equal(h.render().props['aria-busy'], false)
  assert.match(h.text(), /读取已中断/)
  assert.doesNotMatch(h.text(), /记录已更新/)
  assert.equal(h.changes, 0); assert.equal(h.commits.length, 0)
  h.unmount()
})

test('A6 old action finally cannot release another controller operation lock or busy state', async () => {
  const late = deferred()
  const h = tripActionsHarness({ advance: () => late.promise })
  h.mount(); await settle(); h.click(); await settle()
  const ref = h.actionRef(), old = ref.current, newer = new AbortController()
  old.abort()
  // Explicit ownership-race fault: mimic replacement before the old transport
  // settles. This is an invariant probe, not a claimed browser-reachable path.
  ref.current = newer
  late.resolve(returned('saved_trip')); await settle()
  assert.equal(ref.current, newer)
  assert.equal(h.render().props['aria-busy'], true)
  assert.equal(h.changes, 0); assert.equal(h.commits.length, 0)
  h.unmount()
})

test('A6 identity remount stays clean when prior identity late response arrives', async () => {
  const late = deferred()
  const old = tripActionsHarness({ dogId: 'old_dog', advance: () => late.promise })
  old.mount(); await settle(); old.click(); await settle(); old.unmount()
  const current = tripActionsHarness({ dogId: 'new_dog', advance: (_signal, id) => Promise.resolve(returned(id)) })
  current.mount(); await settle()
  late.resolve(returned('saved_trip')); await settle()
  assert.equal(old.changes, 0); assert.equal(old.commits.length, 0)
  assert.equal(old.stateWritesAfterUnmount, 0)
  assert.equal(current.render().props['aria-busy'], false)
  assert.equal(current.changes, 0); assert.equal(current.commits.length, 0)
  assert.doesNotMatch(current.text(), /记录已更新|读取已中断/)
  current.click(); await settle()
  assert.equal(current.changes, 1)
  current.unmount()
})
