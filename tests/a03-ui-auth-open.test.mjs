import assert from 'node:assert/strict'
import test from 'node:test'
import { accessDenied, authorizeOpen, OpenLetterError, unreadAfterOpen } from '../components/closeout/open-letter.ts'
import { mailboxClient } from '../components/e6/mailbox-client.ts'

test('private body is only returned after current-source authorization resolves', async () => {
  let release
  let shown = null
  const pending = new Promise(resolve => { release = resolve })
  const opening = authorizeOpen(() => pending, new AbortController().signal).then(value => { shown = value })
  await Promise.resolve()
  assert.equal(shown, null)
  release({ id: 'letter', body: 'authorized current body' })
  await opening
  assert.equal(shown.body, 'authorized current body')
})

test('closing or revision invalidation prevents late authorization from restoring a body', async () => {
  let release
  const controller = new AbortController()
  const opening = authorizeOpen(() => new Promise(resolve => { release = resolve }), controller.signal)
  controller.abort()
  release({ body: 'stale' })
  assert.equal(await opening, null)
})

test('current outgoing/invitation lookup fails closed when refreshed source is absent', async () => {
  await assert.rejects(authorizeOpen(async () => [{ id: 'other' }].find(row => row.id === 'cached'), new AbortController().signal), error => accessDenied(error) && error.status === 404)
})

test('network failure remains distinct from permission rejection', async () => {
  const network = new TypeError('fetch failed')
  await assert.rejects(authorizeOpen(async () => { throw network }, new AbortController().signal), error => error === network && !accessDenied(error))
  for (const status of [401, 403, 404]) assert.equal(accessDenied(new OpenLetterError(status, 'denied')), true)
  assert.equal(accessDenied(new OpenLetterError(503, 'retry')), false)
})

test('duplicate opens retain unread count and prior persisted readAt', async () => {
  const original = '2026-11-30T00:00:00Z'
  const result = await authorizeOpen(async () => ({ readAt: original }), new AbortController().signal)
  assert.equal(result.readAt, original)
  assert.equal(unreadAfterOpen(4, false, result.readAt), 4)
  assert.equal(unreadAfterOpen(4, true, result.readAt), 3)
  assert.equal(unreadAfterOpen(4, true, null), 4)
  assert.equal(unreadAfterOpen(null, true, original), null)
})

test('real mailbox client preserves denied HTTP status for every opening endpoint', async () => {
  const previous = globalThis.fetch
  globalThis.fetch = async () => new Response('{}', { status: 401 })
  try {
    for (const method of [() => mailboxClient.read('x', new AbortController().signal), () => mailboxClient.invitations('d', new AbortController().signal), () => mailboxClient.outbox('d', new AbortController().signal)]) {
      await assert.rejects(method(), error => accessDenied(error) && error.status === 401)
    }
  } finally { globalThis.fetch = previous }
})
