/* global ReadableStream, TextEncoder */
/**
 * D-A6-03 身份与输入（独立验收）
 *
 * 重点不是「返回 4xx」，而是：每一次拒绝之后，库里不能留下这次请求产生的
 * trip / Message / material 消费 / 绑定回执残行；且撤销要在锁内复验，
 * 不能只在读 body 之前看一眼会话。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { handleTripRequest } from '../lib/trips/http.ts'
import { migrations } from '../lib/db/migrations.ts'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import { revokeSession } from '../lib/auth/session.ts'
import {
  KEY, assertNoWrites, controlledProvider, counts, createCall,
  isolated, seedMaterial, secondOwner, tripRow,
} from './helpers/a6-d-fixtures.mjs'

function req(actor, dogId, body, headers = {}) {
  return new Request(`http://local.test/api/dogs/${dogId}/trips`, {
    method: 'POST', headers: { cookie: actor.cookie, 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

/** 请求体在外部放行前一直挂起 —— 用来复现「读 body 期间会话被撤销」。 */
function hangingBody(value) {
  let release
  const body = new ReadableStream({
    start(controller) {
      release = () => { controller.enqueue(new TextEncoder().encode(JSON.stringify(value))); controller.close() }
    },
  })
  return { body, release }
}

test('D-A6-03 别人的狗：404 且零写入；同键也不泄露对方 trip', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd03_owner')
  const other = secondOwner(db, 'd03_other')
  const before = counts(db)
  assert.equal((await createCall(db, other, 'd03_owner', { trigger: 'auto', requestId: KEY })).status, 404)
  assert.equal((await createCall(db, other, 'no_such_dog', { trigger: 'auto', requestId: KEY })).status, 404)
  assertNoWrites(db, before, '越权创建不得留任何行')
  // 对照：本人同参数必须成功，否则上面两条「全拒了」也能过。
  assert.equal((await createCall(db, owner, 'd03_owner', { trigger: 'auto', requestId: KEY })).status, 200)
})

test('D-A6-03 会话在请求前已撤销：404 且零写入', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd03_revoked')
  revokeSession(new Request('http://local.test/x', { headers: { cookie: owner.cookie } }), db)
  const before = counts(db)
  assert.equal((await createCall(db, owner, 'd03_revoked', { trigger: 'auto', requestId: KEY })).status, 404)
  assertNoWrites(db, before, '撤销后不得创建')
})

test('D-A6-03 读 body 期间会话被撤销：create 返回 404 且无残行', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd03_body_revoke')
  const { body, release } = hangingBody({ trigger: 'auto', requestId: KEY })
  const request = new Request('http://local.test/api/dogs/d03_body_revoke/trips',
    { method: 'POST', headers: { cookie: owner.cookie, 'Content-Type': 'application/json' }, body, duplex: 'half' })
  const pending = handleTripRequest(request, 'create', 'd03_body_revoke', () => db)
  revokeSession(new Request('http://local.test/x', { headers: { cookie: owner.cookie } }), db)
  release()
  const res = await pending
  assert.equal(res.status, 404)
  assert.equal(counts(db).trips, 0, 'body 读完后必须复验会话')
})

test('D-A6-03 读 body 期间会话被撤销：advance 也返回 404 且不推进 trip', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd03_adv_revoke')
  secondOwner(db, 'd03_adv_peer')
  seedMaterial(db, { id: 'd03_adv_revoke' }, { id: 'd03_adv_peer' })
  const created = await (await createCall(db, owner, 'd03_adv_revoke', { trigger: 'auto', requestId: KEY })).json()
  const { body, release } = hangingBody({})
  const request = new Request(`http://local.test/api/trips/${created.trip.id}/advance`,
    { method: 'POST', headers: { cookie: owner.cookie, 'Content-Type': 'application/json' }, body, duplex: 'half' })
  const { createTripAdvanceHandler } = await import('../lib/trips/advance-http.ts')
  const provider = controlledProvider()
  const pending = createTripAdvanceHandler(db, { provider: provider.provider })(request, created.trip.id)
  revokeSession(new Request('http://local.test/x', { headers: { cookie: owner.cookie } }), db)
  release()
  assert.equal((await pending).status, 404)
  assert.equal(tripRow(db, created.trip.id).status, 'pending')
  assert.equal(provider.queries.length, 0, '拒绝发生在搜索之前')
})

test('D-A6-03 取写锁前一刻撤销：锁内 authorizeOwner 复验拦下，且不留 pending', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd03_lock_revoke')
  let revoked = false
  // 只改 BEGIN IMMEDIATE 这一个动作；其余方法按接收者绑定后原样透传。
  const proxy = new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target)
      if (key !== 'exec') return typeof value === 'function' ? value.bind(target) : value
      return (sql) => {
        if (!revoked && String(sql).trim().toUpperCase() === 'BEGIN IMMEDIATE') {
          revoked = true
          revokeSession(new Request('http://local.test/x', { headers: { cookie: owner.cookie } }), db)
        }
        return target.exec(sql)
      }
    },
  })
  const request = req(owner, 'd03_lock_revoke', { trigger: 'auto', requestId: KEY })
  const res = await handleTripRequest(request, 'create', 'd03_lock_revoke', () => proxy)
  assert.equal(res.status, 404)
  assert.equal(revoked, true, '自证撤销确实发生在 BEGIN 之前')
  assert.equal(counts(db).trips, 0, '锁内复验必须挡住已撤销会话')
})

test('D-A6-03 跨站、错误 Origin、未知字段、坏 UUID、非 auto 带 key：一律 409 且零写入', async t => {
  const { db } = isolated(t)
  const owner = secondOwner(db, 'd03_input')
  const before = counts(db)
  const cases = [
    ['跨站', { 'sec-fetch-site': 'cross-site' }],
    ['错误来源', { origin: 'https://evil.example' }],
    ['错误内容类型', { 'Content-Type': 'text/plain' }],
  ]
  for (const [label, headers] of cases) {
    const res = await handleTripRequest(req(owner, 'd03_input', { trigger: 'auto', requestId: KEY }, headers),
      'create', 'd03_input', () => db)
    assert.equal(res.status, 409, label)
  }
  const bodies = [
    ['未知字段', { trigger: 'auto', requestId: KEY, materialId: 'm' }],
    ['坏 UUID', { trigger: 'auto', requestId: 'not-a-uuid' }],
    ['非 v4 UUID', { trigger: 'auto', requestId: '12345678-1234-1123-8123-123456789abc' }],
    ['非 auto 带 key', { trigger: 'wish', requestId: KEY }],
    ['坏 trigger', { trigger: 'now' }],
    ['数组体', []],
  ]
  for (const [label, body] of bodies) {
    const res = await handleTripRequest(req(owner, 'd03_input', body), 'create', 'd03_input', () => db)
    assert.equal(res.status, 409, label)
  }
  const raw = await handleTripRequest(req(owner, 'd03_input', '{"trigger":'), 'create', 'd03_input', () => db)
  assert.equal(raw.status, 409, '坏 JSON')
  assertNoWrites(db, before, '所有输入反例加起来也不得写一行')
})

test('D-A6-03 旧模式（schema 8）带 requestId：409；原 {"trigger":"auto"} 仍 200', async t => {
  const { db } = mailboxDatabase(t, migrations)
  const owner = ownedDog(db, 'd03_legacy')
  const before = counts(db)
  const res = await createCall(db, owner, 'd03_legacy', { trigger: 'auto', requestId: KEY })
  assert.equal(res.status, 409)
  assertNoWrites(db, before, '旧模式拒新增字段时不得留行')
  const legacy = await createCall(db, owner, 'd03_legacy', { trigger: 'auto' })
  assert.equal(legacy.status, 200, '原 {"trigger":"auto"} 语义不能回退')
  assert.equal(db.prepare("SELECT count(*) n FROM trip WHERE trigger='auto'").get().n, 1)
})
