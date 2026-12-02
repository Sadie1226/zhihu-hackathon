/**
 * D5 · 真实 Next 的入口拒绝断言 runner。
 *
 * 与第一版（只打印 4 个探测）的区别，按 A 的 1201 审查要求：
 *   - 每项都有 expected，逐项 assert，任一项不符即 exit 1；
 *   - fixture 由本脚本自建（两次开发登录 + 隔离库插狗/行程），不依赖手工 curl；
 *   - 每个拒绝都做 SQL 对照，确认没有留下半行；
 *   - GET 的框架 405 允许空体、允许没有 no-store —— 如实记录，但不当作失败。
 *
 * 范围：入口拒绝。成功链（搜索→采用→消费）不在本脚本，见回执「未验」。
 *
 * 用法：
 *   DATABASE_PATH=<隔离库> BASE=http://127.0.0.1:3213 MODE=a4 \
 *     node scripts/d5-a4/http-gate.mjs
 *   MODE=default8 时只验「route 未暴露」一条。
 *
 * 退出码：0 全部符合；1 有断言失败；2 准备阶段失败（服务不可达 / fixture 建不出来）。
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
// 显式导入，不依赖 eslint 全局声明（d11 的同一处理）。
import { setTimeout, clearTimeout } from 'node:timers'

const BASE = process.env.BASE ?? 'http://127.0.0.1:3213'
const DATABASE_PATH = process.env.DATABASE_PATH
const MODE = process.env.MODE ?? 'a4'
const timeoutMs = Number(process.env.PROBE_TIMEOUT_MS ?? 8000)

if (!DATABASE_PATH) {
  console.error('缺少 DATABASE_PATH：runner 需要读隔离库做 SQL 对照')
  process.exit(2)
}

const runId = Date.now().toString(36)
const dogA = `dog_d5_${runId}_a`
const dogB = `dog_d5_${runId}_b`
const tripA = `trip_d5_${runId}_a`
const tripB = `trip_d5_${runId}_b`
const now = new Date().toISOString()

function fail(message) {
  console.error(`准备失败：${message}`)
  process.exit(2)
}

async function post(path, { cookie, json, contentType = 'application/json', extraHeaders = {} } = {}) {
  const headers = { ...extraHeaders }
  if (contentType) headers['content-type'] = contentType
  if (cookie) headers.cookie = cookie
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(`${BASE}${path}`, {
      method: 'POST',
      headers,
      body: json === undefined ? undefined : JSON.stringify(json),
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 拿一个可用的开发会话；每个 owner 一个，用来区分「本人 / 第三人」。
 * A 在 1202 审查里点名：身份不能按 owner.created_at 倒序推断（并发/同毫秒都不稳）。
 * 这里用 cookie 的 token hash 直接查 owner_session，由会话本身决定 owner。
 */
async function login(label) {
  const response = await post('/api/auth/development', { json: {}, contentType: 'application/json' })
  if (response.status >= 400) fail(`${label} 开发登录返回 ${response.status}`)
  const cookies = response.headers.getSetCookie?.() ?? []
  const session = cookies.map(value => value.split(';')[0]).find(value => value.startsWith('zhihu_session='))
  if (!session) fail(`${label} 开发登录没有下发 zhihu_session`)
  const token = session.slice('zhihu_session='.length)
  const tokenHash = createHash('sha256').update(token).digest('hex')
  const row = db.prepare('SELECT owner_id FROM owner_session WHERE token_hash=? AND revoked_at IS NULL').get(tokenHash)
  if (!row) fail(`${label} 的会话在 owner_session 里找不到对应 owner`)
  return { cookie: session, ownerId: String(row.owner_id) }
}

/** 隔离准备：两只狗 + 两条 running 行程。都是合成数据，不是生产记录。 */
function prepareFixture(db, ownerA, ownerB) {
  const assembly = '{"outfit":null,"cloth":"S02-leaf-cape","accessory":null,"face":"F01-neutral"}'
  const insertDog = db.prepare(`INSERT INTO dog(id,session_id,owner_id,personality_tags,assembly,is_sample,created_at)
    VALUES(?,?,?,?,?,0,?)`)
  insertDog.run(dogA, ownerA, ownerA, '["好奇","看物","直给"]', assembly, now)
  insertDog.run(dogB, ownerB, ownerB, '["好奇","看物","直给"]', assembly, now)
  const insertTrip = db.prepare(`INSERT INTO trip(id,dog_id,seq,status,trigger,created_at,started_at)
    VALUES(?,?,1,'running','auto',?,?)`)
  insertTrip.run(tripA, dogA, now, now)
  insertTrip.run(tripB, dogB, now, now)
}

/**
 * 拒绝前后对比的库快照。默认 8 上根本没有 trip_reply_material / reply_material 表，
 * 所以「表是否存在」本身也要进快照 —— 那正是能力隔离要说的东西。
 */
function snapshot(db) {
  const exists = (name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
  const countIf = (table, sql) => (exists(table) ? db.prepare(sql).get().n : null)
  return {
    hasBindingTable: exists('trip_reply_material'),
    hasMaterialTable: exists('reply_material'),
    bindingRows: countIf('trip_reply_material', 'SELECT count(*) n FROM trip_reply_material'),
    consumedMaterials: countIf('reply_material', 'SELECT count(*) n FROM reply_material WHERE consumed_trip_id IS NOT NULL'),
    trips: exists('trip')
      ? db.prepare('SELECT id,status,ended_at FROM trip WHERE id IN (?,?) ORDER BY id').all(tripA, tripB)
      : null,
  }
}

/** 每项探测：发请求、解析、按 expected 断言、再做 SQL 对照。 */
async function probe({ id, label, path, init, expect }) {
  const before = snapshot(db)
  const response = await fetch(`${BASE}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  const text = await response.text()
  // 405 的框架响应是空体，不能假设每个响应都是 JSON。
  const body = (() => {
    if (!text) return null
    try { return JSON.parse(text) } catch { return null }
  })()

  const record = {
    id,
    label,
    status: response.status,
    code: body?.code ?? null,
    detail: body?.detail ?? null,
    contentType: response.headers.get('content-type'),
    cacheControl: response.headers.get('cache-control'),
    bodyBytes: text.length,
  }

  try {
    assert.equal(response.status, expect.status, `${id}: 期望 ${expect.status}，实际 ${response.status}`)
    if ('code' in expect) assert.equal(record.code, expect.code, `${id}: 期望 code=${expect.code}，实际 ${record.code}`)
    if ('bodyBytes' in expect) assert.equal(record.bodyBytes, expect.bodyBytes, `${id}: 响应体字节数不符`)
    if ('cacheControl' in expect) assert.equal(record.cacheControl, expect.cacheControl, `${id}: Cache-Control 不符`)
    if (expect.jsonAllowed === false) {
      assert.equal(record.code, null, `${id}: 这一项要求不是可解析的业务 JSON`)
    }
    assert.deepEqual(snapshot(db), before, `${id}: 拒绝路径改动了库`)
    record.pass = true
  } catch (error) {
    record.pass = false
    record.error = error.message
  }
  return record
}

let db
try {
  db = new DatabaseSync(DATABASE_PATH)
  const health = await fetch(`${BASE}/api/auth/development`, { signal: AbortSignal.timeout(timeoutMs) })
  if (health.status >= 500) fail(`服务在 ${BASE} 上没有就绪（${health.status}）`)
} catch (error) {
  fail(`服务不可达 ${BASE}：${error.message}`)
}

let records
try {
  if (MODE === 'default8') {
    // A 在 1202 审查里点名：runner 要自己断 schema 版本与两表缺失，不能靠另一处人读库。
    const version = Number(db.prepare('PRAGMA user_version').get().user_version)
    if (version !== 8) fail(`默认 8 模式下 user_version=${version}，预期 8`)
    for (const table of ['trip_reply_material', 'reply_material']) {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) {
        fail(`默认 8 模式下不应存在表 ${table}`)
      }
    }
    // 没有 12 能力时这条 route 根本不该被暴露。
    records = [await probe({
      id: 'route-hidden',
      label: 'POST 任意行程（默认 8）',
      path: '/api/trips/anything/advance',
      init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      expect: { status: 404, code: 'NOT_FOUND' },
    })]
  } else {
    const sessionB = await login('第三人')
    const sessionA = await login('本人')
    if (sessionA.ownerId === sessionB.ownerId) fail('两次开发登录落到了同一个 owner')
    // 本人拥有 tripA；否则「第三人访问别人的行程」测的其实是本人访问自己的行程。
    prepareFixture(db, sessionA.ownerId, sessionB.ownerId)
    const advance = (trip) => `/api/trips/${trip}/advance`
    const jsonHeaders = { 'content-type': 'application/json' }
    records = [
      await probe({
        id: 'unauth-json',
        label: '未登录 + 空对象',
        path: advance(tripA),
        init: { method: 'POST', headers: jsonHeaders, body: '{}' },
        expect: { status: 404, code: 'NOT_FOUND' },
      }),
      await probe({
        id: 'unauth-material',
        label: '未登录 + 客户端想选材料',
        path: advance(tripA),
        init: { method: 'POST', headers: jsonHeaders, body: JSON.stringify({ materialId: 'mat_a' }) },
        expect: { status: 404, code: 'NOT_FOUND' },
      }),
      await probe({
        id: 'unauth-get',
        label: '未登录 + GET',
        path: advance(tripA),
        init: { method: 'GET' },
        // 框架方法拒绝：允许空体、允许没有 no-store。这里只钉住 405，不把它当接口合格。
        expect: { status: 405, jsonAllowed: false },
      }),
      await probe({
        id: 'unauth-plain',
        label: '未登录 + text/plain',
        path: advance(tripA),
        init: { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' },
        expect: { status: 409, code: 'CONFLICT' },
      }),
      await probe({
        id: 'owner-material',
        label: '本人 + 客户端想选材料',
        path: advance(tripA),
        init: { method: 'POST', headers: { ...jsonHeaders, cookie: sessionA.cookie }, body: JSON.stringify({ materialId: 'mat_a' }) },
        expect: { status: 409, code: 'CONFLICT' },
      }),
      await probe({
        id: 'foreign-owner',
        label: '第三人 + 别人的行程',
        path: advance(tripA),
        init: { method: 'POST', headers: { ...jsonHeaders, cookie: sessionB.cookie }, body: '{}' },
        expect: { status: 404, code: 'NOT_FOUND' },
      }),
      await probe({
        id: 'owner-cross-site',
        label: '本人 + 跨站标记',
        path: advance(tripA),
        init: { method: 'POST', headers: { ...jsonHeaders, cookie: sessionA.cookie, 'sec-fetch-site': 'cross-site' }, body: '{}' },
        expect: { status: 409, code: 'CONFLICT' },
      }),
      await probe({
        id: 'owner-plain',
        label: '本人 + text/plain',
        path: advance(tripA),
        init: { method: 'POST', headers: { 'content-type': 'text/plain', cookie: sessionA.cookie }, body: '{}' },
        expect: { status: 409, code: 'CONFLICT' },
      }),
    ]
  }
} catch (error) {
  fail(error.message)
}

const passed = records.filter(record => record.pass).length
// 必须在关闭连接前取样：db.close() 之后再 prepare 会直接抛。
const schemaFacts = (() => {
  const table = (name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
  return {
    userVersion: Number(db.prepare('PRAGMA user_version').get().user_version),
    hasBindingTable: table('trip_reply_material'),
    hasMaterialTable: table('reply_material'),
  }
})()
db.close()

const report = {
  mode: MODE,
  base: BASE,
  schema: schemaFacts,
  fixture: {
    source: 'isolated synthetic (development login + inserted dogs/trips)',
    dogs: [dogA, dogB],
    trips: [tripA, tripB],
  },
  summary: { total: records.length, passed, failed: records.length - passed },
  records,
}
console.log(JSON.stringify(report, null, 2))
// 用 exitCode 而不是 process.exit：管道下 process.exit 会丢掉还没 flush 的 stdout。
process.exitCode = records.every(record => record.pass) ? 0 : 1
