import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { URLSearchParams } from 'node:url'
import { setTimeout, clearTimeout } from 'node:timers'
import { openDatabase } from '../lib/db/bootstrap.ts'
import { resolveAuthContext, revokeSession } from '../lib/auth/session.ts'
import { createZhihuOAuth, isZhihuOAuthConfigured } from '../lib/auth/zhihu-oauth.ts'

const origin = 'https://kanshan.example.test'
const environment = { NODE_ENV: 'production', APP_IDENTITY_PROVIDER: 'zhihu', ZHIHU_OAUTH_APP_ID: '1178',
  ZHIHU_OAUTH_APP_KEY: 'test-only-application-key', ZHIHU_OAUTH_REDIRECT_URI: origin + '/auth/callback', ZHIHU_ACCESS_SECRET: 'test-only-access-secret' }
const uid = '969570047710216299'
function fixture(t, transport, clock = { now: Date.now() }, dependencies = {}) {
  const old = Object.fromEntries(Object.keys(environment).map(k => [k, process.env[k]]))
  Object.assign(process.env, environment)
  t.after(() => { for (const k of Object.keys(old)) if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k] })
  const root = resolve('.local/zhihu-oauth-tests'); mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, 'oauth-')), db = openDatabase(join(dir, 'app.sqlite'))
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const calls = []
  const oauth = createZhihuOAuth({ env: () => ({ ...environment }), now: () => clock.now,
    timeoutMs: 15, sleep: async ms => { clock.now += ms }, ...dependencies,
    fetch: async (url, init) => {
      calls.push({ url, init })
      if (transport) return transport(url, init, calls)
      if (url.endsWith('/access_token')) return Response.json({ access_token: 'mock-oauth-provider-token', expires_in: 3600 })
      if (url.endsWith('/user')) return new Response(`{"uid":${uid},"fullname":"授权测试用户"}`)
      return Response.json({ Code: 0, Data: { Items: [] } })
    } })
  return { oauth, db, calls, clock }
}
function begin(f, cookie = '') {
  const response = f.oauth.start(new Request(origin + '/api/auth/zhihu/start', { headers: { cookie, host: 'evil.invalid' } }), f.db)
  assert.equal(response.status, 303)
  const location = new URL(response.headers.get('location'))
  const binding = response.headers.getSetCookie()[0].split(';')[0]
  return { state: location.searchParams.get('state'), binding, response, location }
}
function callback(f, attempt, { state = attempt.state, cookie = attempt.binding, code = 'provider-code' } = {}) {
  const url = new URL(origin + '/auth/callback')
  if (state !== null) url.searchParams.set('state', state)
  if (code !== null) url.searchParams.set('authorization_code', code)
  return f.oauth.callback(new Request(url, { headers: { cookie } }), f.db)
}
function appCookie(response) {
  return response.headers.getSetCookie().find(c => c.startsWith('__Host-zhihu_session=')).split(';')[0]
}
const requestWith = cookie => new Request(origin + '/api/session', { headers: { cookie } })

test('configuration requires explicit real provider and public HTTPS canonical callback', () => {
  assert.equal(isZhihuOAuthConfigured(environment), true)
  for (const patch of [{ APP_IDENTITY_PROVIDER: 'development' }, { ZHIHU_OAUTH_APP_KEY: '' },
    { ZHIHU_OAUTH_REDIRECT_URI: 'http://example.test/auth/callback' }, { ZHIHU_OAUTH_REDIRECT_URI: 'https://127.0.0.1/auth/callback' },
    { ZHIHU_OAUTH_REDIRECT_URI: origin + '/auth/callback?next=evil' }]) assert.equal(isZhihuOAuthConfigured({ ...environment, ...patch }), false)
})

test('start binds a random state to secure browser cookie and canonical configured URL, ignoring Host', t => {
  const f = fixture(t), first = begin(f), second = begin(f)
  assert.equal(first.location.origin, 'https://openapi.zhihu.com')
  assert.equal(first.location.searchParams.get('redirect_uri'), origin + '/auth/callback')
  assert.match(first.state, /^[A-Za-z0-9_-]{43}$/)
  assert.notEqual(first.state, second.state)
  assert.match(first.response.headers.getSetCookie()[0], /HttpOnly; SameSite=Lax; Max-Age=600; Secure$/)
  assert.equal(first.response.headers.get('cache-control'), 'no-store')
  assert.equal(f.calls.length, 0)
})

test('missing, wrong and cross-browser state cannot exchange or issue an owner; valid attempt remains usable', async t => {
  const f = fixture(t), a = begin(f), b = begin(f)
  for (const options of [{ state: null }, { state: 'x'.repeat(43) }, { cookie: b.binding }, { cookie: '' }]) {
    const r = await callback(f, a, options)
    assert.notEqual(new URL(r.headers.get('location')).searchParams.get('oauth'), 'success')
  }
  assert.equal(f.calls.length, 0)
  assert.equal(f.db.prepare('SELECT count(*) n FROM owner').get().n, 0)
  assert.equal(new URL((await callback(f, a)).headers.get('location')).searchParams.get('oauth'), 'success')
})

test('expired state is rejected before network or session writes', async t => {
  const f = fixture(t), a = begin(f); f.clock.now += 600_001
  const r = await callback(f, a)
  assert.match(r.headers.get('location'), /invalid_attempt/)
  assert.equal(f.calls.length, 0)
})

test('success uses OAuth bearer for /user, preserves large UID exactly and stable owner on second device', async t => {
  const f = fixture(t), first = await callback(f, begin(f))
  const firstCookie = appCookie(first), auth = resolveAuthContext(requestWith(firstCookie), f.db)
  assert.equal(auth.namespace, 'zhihu')
  assert.equal(f.db.prepare('SELECT provider_subject FROM owner WHERE id=?').get(auth.ownerId).provider_subject, 'uid:' + uid)
  const form = new URLSearchParams(f.calls[0].init.body)
  assert.equal(form.get('code'), 'provider-code')
  assert.equal(form.get('app_key'), environment.ZHIHU_OAUTH_APP_KEY)
  assert.deepEqual(f.calls[1].init.headers, { Authorization: 'Bearer mock-oauth-provider-token' })
  assert.equal(f.calls.every(c => c.init.redirect === 'error'), true)
  const second = await callback(f, begin(f)), auth2 = resolveAuthContext(requestWith(appCookie(second)), f.db)
  assert.equal(auth2.ownerId, auth.ownerId)
  assert.notEqual(appCookie(second), firstCookie)
  const visible = JSON.stringify([...first.headers])
  assert.equal(visible.includes('provider-code') || visible.includes('mock-oauth-provider-token') || visible.includes(environment.ZHIHU_OAUTH_APP_KEY), false)
})

test('callback replay does not exchange again', async t => {
  const f = fixture(t), a = begin(f)
  const first = await callback(f, a); assert.match(first.headers.get('location'), /success/)
  const replay = await callback(f, a); assert.match(replay.headers.get('location'), /invalid_attempt/)
  assert.equal(f.calls.length, 2)
  assert.equal(f.db.prepare('SELECT count(*) n FROM owner_session').get().n, 1)
})

test('concurrent duplicate callback cannot cancel or duplicate the claimed exchange', async t => {
  let release
  const gate = new Promise(r => { release = r })
  const f = fixture(t, async url => {
    if (url.endsWith('/access_token')) { await gate; return Response.json({ access_token: 'test-token', expires_in: 3600 }) }
    return new Response(`{"uid":${uid}}`)
  }), a = begin(f), first = callback(f, a)
  const duplicate = await callback(f, a)
  assert.match(duplicate.headers.get('location'), /invalid_attempt/)
  release()
  assert.match((await first).headers.get('location'), /success/)
  assert.equal(f.calls.length, 2)
})

test('token failures, invalid profiles and malformed JSON never create application identity or reflect secrets', async t => {
  for (const kind of ['exchange', 'empty-profile', 'profile-auth', 'malformed', 'uid-exponent']) {
    const f = fixture(t, async url => {
      if (url.endsWith('/access_token')) return kind === 'exchange' ? Response.json({ error: 'bad', app_key: environment.ZHIHU_OAUTH_APP_KEY }) :
        Response.json({ access_token: 'must-stay-private', expires_in: 3600 })
      if (kind === 'empty-profile') return Response.json({})
      if (kind === 'profile-auth') return Response.json({ code: 404, data: "User don't exist" })
      if (kind === 'uid-exponent') return new Response('{"uid":1e20}')
      return new Response('not-json')
    })
    const r = await callback(f, begin(f))
    assert.match(r.headers.get('location'), /oauth=failed$/)
    assert.equal(f.db.prepare('SELECT count(*) n FROM owner').get().n, 0)
    assert.equal(JSON.stringify([...r.headers]).includes('must-stay-private'), false)
  }
})

test('provider timeout returns bounded sanitized failure without owner', async t => {
  const f = fixture(t, (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('sensitive upstream text')), { once: true })
  }))
  const hold = setTimeout(() => {}, 100)
  try { assert.match((await callback(f, begin(f))).headers.get('location'), /failed/); assert.equal(f.db.prepare('SELECT count(*) n FROM owner').get().n, 0) }
  finally { clearTimeout(hold) }
})

test('profile uses both provider credentials, min one item, no owner-account fallback and clears on logout', async t => {
  const f = fixture(t), response = await callback(f, begin(f)), cookie = appCookie(response), request = requestWith(cookie)
  const profile = await f.oauth.readProfile(request, f.db)
  assert.equal(profile.source, 'zhihu'); assert.equal(profile.sections.basic.status, 'ok')
  assert.deepEqual(['contents', 'followees', 'collections'].map(k => profile.sections[k].status), ['empty', 'empty', 'empty'])
  for (const call of f.calls.slice(2)) {
    assert.equal(new URL(call.url).searchParams.get('Limit'), '1')
    assert.equal(call.init.headers.Authorization, 'Bearer ' + environment.ZHIHU_ACCESS_SECRET)
    assert.equal(call.init.headers['X-OAuth-Token'], 'mock-oauth-provider-token')
  }
  f.oauth.clearSession(request, f.db); revokeSession(request, f.db)
  await assert.rejects(f.oauth.readProfile(request, f.db))
})

test('logout cancels an in-flight callback bound to that browser', async t => {
  let release
  const gate = new Promise(r => { release = r })
  const f = fixture(t, async url => {
    if (url.endsWith('/access_token')) { await gate; return Response.json({ access_token: 'test-token', expires_in: 3600 }) }
    return new Response(`{"uid":${uid}}`)
  }), a = begin(f), work = callback(f, a)
  f.oauth.clearSession(requestWith(a.binding), f.db); release()
  assert.match((await work).headers.get('location'), /failed/)
  assert.equal(f.db.prepare('SELECT count(*) n FROM owner_session').get().n, 0)
})

test('provider user-data authentication failure stops later reads and invalidates the transient grant', async t => {
  const f = fixture(t, async url => {
    if (url.endsWith('/access_token')) return Response.json({ access_token: 'test-token', expires_in: 3600 })
    if (url.endsWith('/user')) return new Response(`{"uid":${uid}}`)
    return Response.json({ Code: 20001, Message: 'do not expose upstream credential errors' })
  })
  const request = requestWith(appCookie(await callback(f, begin(f))))
  await assert.rejects(f.oauth.readProfile(request, f.db), /知乎授权资料暂时不可用/)
  assert.equal(f.calls.length, 3)
  await assert.rejects(f.oauth.readProfile(request, f.db))
  assert.equal(f.calls.length, 3)
})

test('expired provider token requires reauthorization without fetching with caller-account credentials', async t => {
  const f = fixture(t), request = requestWith(appCookie(await callback(f, begin(f))))
  f.clock.now += 3_600_001
  await assert.rejects(f.oauth.readProfile(request, f.db))
  assert.equal(f.calls.length, 2)
})

test('partial collection rate limit is reported safely and JSON headers are present', async t => {
  const f = fixture(t, async (url, init) => {
    if (url.endsWith('/access_token')) return Response.json({ access_token: 'test-token', expires_in: 3600 })
    if (url.endsWith('/user')) return new Response(`{"uid":${uid}}`)
    assert.equal(init.headers['Content-Type'], 'application/json')
    return url.includes('/collections?') ? Response.json({ Code: 30001, Message: 'private upstream detail' })
      : Response.json({ Code: 0, Data: { Items: [] } })
  })
  const view = await f.oauth.readProfile(requestWith(appCookie(await callback(f, begin(f)))), f.db)
  assert.equal(view.source, 'zhihu')
  assert.deepEqual(view.sections.collections, { status: 'error', reason: 'rate_limited' })
  assert.equal(view.sections.contents.status, 'empty')
  assert.ok(!JSON.stringify(view).includes('private upstream detail'))
})

test('revoking an existing app session while authorization is in flight refuses replacement login', async t => {
  const f = fixture(t), cookie = appCookie(await callback(f, begin(f)))
  let release
  const gate = new Promise(r => { release = r })
  const isolated = createZhihuOAuth({ env: () => ({ ...environment }), fetch: async url => {
    if (url.endsWith('/access_token')) { await gate; return Response.json({ access_token: 'test-token', expires_in: 3600 }) }
    return new Response(`{"uid":${uid}}`)
  } })
  const original = f.oauth;f.oauth = isolated
  const attempt = begin(f, cookie), work = callback(f, attempt, { cookie: attempt.binding + '; ' + cookie })
  revokeSession(requestWith(cookie), f.db);release()
  assert.match((await work).headers.get('location'), /failed/)
  assert.equal(f.db.prepare('SELECT count(*) n FROM owner_session').get().n, 1)
  f.oauth = original
})

test('paced reads preserve successful sections, stop on limit, and retry only missing sections after cooldown', async t => {
  let limited = true
  const starts = [], clock = { now: Date.now() }
  const f = fixture(t, async url => {
    if (url.endsWith('/access_token')) return Response.json({ access_token: 'test-token', expires_in: 3600 })
    if (url.endsWith('/user')) return new Response(`{"uid":${uid}}`)
    const name = new URL(url).pathname.split('/').at(-1)
    starts.push({ name, at: clock.now })
    return limited && name === 'followees' ? Response.json({ Code: 30001 }) : Response.json({ Code: 0, Data: { Items: [] } })
  }, clock)
  const request = requestWith(appCookie(await callback(f, begin(f))))
  const first = await f.oauth.readProfile(request, f.db)
  assert.deepEqual(starts.map(s => s.name), ['contents', 'followees'])
  assert.ok(starts[1].at - starts[0].at >= 1200)
  assert.equal(first.sections.contents.status, 'empty')
  assert.equal(first.sections.followees.reason, 'rate_limited')
  assert.equal(first.sections.collections.reason, 'rate_limited')
  const cached = await f.oauth.readProfile(request, f.db)
  assert.equal(cached.version, first.version)
  await f.oauth.readProfile(request, f.db, { retry: true })
  assert.equal(starts.length, 2, 'cooldown has no automatic provider retry')
  clock.now += 5001; limited = false
  const retried = await f.oauth.readProfile(request, f.db, { retry: true })
  assert.deepEqual(starts.map(s => s.name), ['contents', 'followees', 'followees', 'collections'])
  assert.equal(retried.sections.collections.status, 'empty')
  assert.equal(retried.sections.contents.status, 'empty')
  assert.ok(starts[3].at - starts[2].at >= 1200)
})

test('concurrent reads share one grant read and global user-data queue spaces separate sessions', async t => {
  const starts = [], clock = { now: Date.now() }
  const f = fixture(t, async url => {
    if (url.endsWith('/access_token')) return Response.json({ access_token: 'test-token', expires_in: 3600 })
    if (url.endsWith('/user')) return new Response(`{"uid":${uid}}`)
    starts.push(clock.now)
    return Response.json({ Code: 0, Data: { Items: [] } })
  }, clock)
  const a = requestWith(appCookie(await callback(f, begin(f))))
  const b = requestWith(appCookie(await callback(f, begin(f))))
  const views = await Promise.all([f.oauth.readProfile(a, f.db), f.oauth.readProfile(a, f.db), f.oauth.readProfile(b, f.db)])
  assert.equal(starts.length, 6, 'same grant read is not duplicated')
  assert.equal(views[0].version, views[1].version)
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 1200)
})

test('session revoked during pacing sends no user-data request and shared caller gets no stale snapshot', async t => {
  let release, entered
  const gate = new Promise(r => { release = r }), waiting = new Promise(r => { entered = r })
  const f = fixture(t, null, { now: Date.now() }, { sleep: async () => { entered(); await gate } })
  const request = requestWith(appCookie(await callback(f, begin(f))))
  const first = f.oauth.readProfile(request, f.db), second = f.oauth.readProfile(request, f.db)
  const settled = Promise.allSettled([first, second])
  await waiting; revokeSession(request, f.db); release()
  assert.deepEqual((await settled).map(r => r.status), ['rejected', 'rejected'])
  assert.equal(f.calls.length, 2, 'only token exchange and identity were sent')
})
