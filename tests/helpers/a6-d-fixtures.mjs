/**
 * D 侧 A6 独立验收共用的夹具（不引用 A 的 a6 测试文件，也不改产品代码）。
 *
 * 所有准备都走现有契约：真 sqlite 12 库 + 真 route handler；
 * 只有搜索 provider 与时钟是受控注入，且必须由调用方显式传入。
 */
import assert from 'node:assert/strict'
import { mailboxDatabase, ownedDog, insertExchange } from './mailbox-fixtures.mjs'
import { fixtureSession } from './owner-session.mjs'
import { a4Migrations } from '../../lib/db/migrations-a4.ts'
import { handleTripRequest } from '../../lib/trips/http.ts'
import { createTripAdvanceHandler } from '../../lib/trips/advance-http.ts'
import { handleTripCapabilities } from '../../lib/trips/capabilities-http.ts'

export const KEY = '12345678-1234-4123-8123-123456789abc'
export const KEY2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

export function isolated(t) {
  const { db, path } = mailboxDatabase(t, a4Migrations)
  return { db, path }
}

/** 只建会话、不建狗 —— 用来验证「没有本人狗」的 owner。 */
export function bareSession(db) {
  const { sessionId, setCookie } = fixtureSession(db)
  return { sessionId, cookie: setCookie.split(';', 1)[0] }
}

export function secondOwner(db, dogId) {
  return ownedDog(db, dogId)
}

export function createCall(db, actor, dogId, body, options = {}) {
  const { headers = {}, method = 'POST' } = options
  const request = new Request(`http://local.test/api/dogs/${encodeURIComponent(dogId)}/trips`, {
    method,
    headers: { cookie: actor.cookie, 'Content-Type': 'application/json', ...headers },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  })
  return handleTripRequest(request, 'create', dogId, () => db)
}

/** 传入 rawBody 时可绕过 JSON.stringify，用来造非 JSON 内容。 */
export function rawCreateCall(db, actor, dogId, rawBody, headers = {}) {
  const request = new Request(`http://local.test/api/dogs/${encodeURIComponent(dogId)}/trips`, {
    method: 'POST', headers: { cookie: actor.cookie, ...headers }, body: rawBody,
  })
  return handleTripRequest(request, 'create', dogId, () => db)
}

export function listCall(db, actor, dogId) {
  const request = new Request(`http://local.test/api/dogs/${encodeURIComponent(dogId)}/trips`, {
    method: 'GET', headers: { cookie: actor.cookie },
  })
  return handleTripRequest(request, 'list', dogId, () => db)
}

export function capabilitiesCall(db, actor, query = '', options = {}) {
  const request = new Request(`http://local.test/api/trips/capabilities${query}`, {
    method: options.method ?? 'GET', headers: { cookie: actor.cookie, ...(options.headers ?? {}) },
  })
  return handleTripCapabilities(request, db)
}

export function advanceCall(db, actor, tripId, provider, options = {}) {
  const request = new Request(`http://local.test/api/trips/${encodeURIComponent(tripId)}/advance`, {
    method: 'POST',
    headers: { cookie: actor.cookie, 'Content-Type': 'application/json', ...(options.headers ?? {}) },
    ...(options.rawBody === undefined ? { body: '{}' } : { body: options.rawBody }),
  })
  return createTripAdvanceHandler(db, { provider, ...(options.now ? { now: options.now } : {}) })(request, tripId)
}

/** 受控 provider：记录每次实际查询，返回 3 条契约形状的 Find。 */
export function controlledProvider() {
  const queries = []
  let fail = 0
  const provider = async query => {
    queries.push(query)
    if (fail > 0) { fail -= 1; return { ok: false, httpStatus: 503, error: { code: 'NETWORK', message: '受控故障', retriable: true } } }
    return {
      ok: true, httpStatus: 200, fetchedAt: new Date().toISOString(),
      items: [1, 2, 3].map(i => ({
        title: `受控发现${i}`, excerpt: String(query), sourceUrl: `https://www.zhihu.com/question/${70000 + i}`,
        sourceMode: 'live', authorityLevel: null, voteUpCount: null,
      })),
    }
  }
  return { provider, queries, failNext(n = 1) { fail = n } }
}

/** 计数快照 —— 拒绝断言必须配它，否则「全拒了」与「什么都没做」分不出来。 */
export function counts(db) {
  const n = sql => Number(db.prepare(sql).get()?.n ?? 0)
  const has = name => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
  return {
    trips: n('SELECT count(*) n FROM trip'),
    messages: n('SELECT count(*) n FROM message'),
    finds: n('SELECT count(*) n FROM find'),
    receipts: n('SELECT count(*) n FROM trip_discovery_receipt'),
    // 旧 schema 没有这两张表：记 null 而不是报错，才能对同一条用例做模式对比。
    consumed: has('reply_material') ? n('SELECT count(*) n FROM reply_material WHERE consumed_trip_id IS NOT NULL') : null,
    bindings: has('trip_reply_material') ? n('SELECT count(*) n FROM trip_reply_material WHERE message_id IS NOT NULL') : null,
  }
}

export function assertNoWrites(db, before, label) {
  assert.deepEqual(counts(db), before, label)
}

/** 造一条已送达问候 + 回应 + 材料，供采用链使用（与 D5 的事务夹具同源口径）。 */
export function seedMaterial(db, ownerDog, peerDog, options = {}) {
  const at = options.at ?? '2026-12-02T00:00:00.000Z'
  const replyText = options.replyText ?? '想看秋天的树'
  // 材料正文必须是 extractReplyMaterial 的产物，否则 prepare 的契约校验会拒绝。
  const materialText = options.materialText ?? '秋天的树'
  const category = options.category ?? '自然风景'
  // 同一条用例要造第二份材料时用 tag 区分行 id，避免主键打架。
  const tag = options.tag ?? ''
  const exchangeId = `ex_a6d${tag}`
  const replyId = `reply_a6d${tag}`
  const materialId = `mat_a6d${tag}`
  const seq = options.seq ?? 1
  insertExchange(db, exchangeId, peerDog.id, ownerDog.id, seq,
    { kind: 'co_owner_message', message: '想看风景', fromOwnerOf: peerDog.id }, at)
  db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(at, exchangeId)
  db.prepare('INSERT INTO reply(id,exchange_id,text,created_at) VALUES(?,?,?,?)')
    .run(replyId, exchangeId, replyText, at)
  db.prepare('INSERT INTO reply_material(id,reply_id,dog_id,text,category,created_at) VALUES(?,?,?,?,?,?)')
    .run(materialId, replyId, ownerDog.id, materialText, category, at)
  return { materialId, replyId, exchangeId, text: materialText, category, at }
}

export function tripRow(db, tripId) {
  return db.prepare('SELECT * FROM trip WHERE id=?').get(tripId)
}

export function receiptRow(db, materialId) {
  return db.prepare('SELECT * FROM reply_material WHERE id=?').get(materialId)
}

export function bindingRow(db, tripId) {
  return db.prepare('SELECT * FROM trip_reply_material WHERE trip_id=?').get(tripId)
}

export function messageRowFor(db, tripId) {
  return db.prepare('SELECT * FROM message WHERE trip_id=?').get(tripId)
}
