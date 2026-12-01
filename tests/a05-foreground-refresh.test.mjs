import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers'
import { observeForeground } from '../components/app-shell/foreground-refresh.ts'
import { identityCopy } from '../components/app-shell/identity-copy.ts'
import { identityAccessDenied, readShellResponse } from '../components/app-shell/response.ts'

function visibility() {
  const source = new globalThis.EventTarget()
  source.visibilityState = 'visible'
  source.change = state => { source.visibilityState = state; source.dispatchEvent(new globalThis.Event('visibilitychange')) }
  return source
}
const settled = () => new Promise(resolve => setImmediate(resolve))

test('foreground restores data only after hidden transition; repeated visible events do not poll', async () => {
  const source = visibility(); let reads = 0
  const stop = observeForeground(source, async () => { reads++ })
  source.change('visible'); assert.equal(reads, 0)
  source.change('hidden'); assert.equal(reads, 0)
  source.change('visible'); await settled(); assert.equal(reads, 1)
  source.change('visible'); await settled(); assert.equal(reads, 1)
  stop(); source.change('hidden'); source.change('visible'); assert.equal(reads, 1)
})

test('foreground waits for active read and reruns latest restore; dispose prevents queued work', async () => {
  const source = visibility(); let reads = 0; let release
  const stop = observeForeground(source, () => { reads++; return new Promise(resolve => { release = resolve }) })
  source.change('hidden'); source.change('visible'); assert.equal(reads, 1)
  source.change('hidden'); source.change('visible'); assert.equal(reads, 1)
  release(); await settled(); assert.equal(reads, 2)
  source.change('hidden'); source.change('visible'); stop(); release(); await settled(); assert.equal(reads, 2)
})

test('failed foreground read can recover on the next real restore', async () => {
  const source = visibility(); let reads = 0
  const stop = observeForeground(source, async () => { reads++; if (reads === 1) throw new Error('offline') })
  source.change('hidden'); source.change('visible'); await settled()
  source.change('hidden'); source.change('visible'); await settled(); assert.equal(reads, 2)
  stop()
})

test('identity labels follow actual provider, and reduce-motion help describes shipped behavior', () => {
  assert.match(identityCopy('development').description, /模拟/)
  assert.doesNotMatch(identityCopy('zhihu').description, /测试身份|模拟/)
  assert.equal(identityCopy('zhihu').logout, '退出登录')
  assert.equal(identityCopy('unavailable').badge, '身份暂不可用')
  assert.equal(identityCopy(undefined).badge, '身份暂不可用')
})

test('non-JSON identity denials still clear private scope; transient and malformed responses stay retryable', async () => {
  for (const status of [401, 403, 404, 503]) {
    await assert.rejects(readShellResponse(new Response('upstream response', { status })), error =>
      error.status === status && identityAccessDenied(error) === (status !== 503))
  }
  await assert.rejects(readShellResponse(new Response('broken-json')), error => error.status === 502 && !identityAccessDenied(error))
  assert.deepEqual(await readShellResponse(Response.json({ authenticated: false })), { authenticated: false })
})
