/**
 * D-A6 真实 HTTP 独立验收（自己的端口、自己的隔离库，不复用 A 的 runner）
 *
 * 覆盖：真实 Next 上的鉴权/模式隔离、同键创建重放、成功采用读回、
 * 第三账号拒绝、失败无残行、撤销会话、输入反例。
 *
 * 断言不过就抛错、退出码非 0；证据写 JSON。结束前停掉自己启动的服务。
 */
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createServer as netServer } from 'node:net'
import { createServer as httpServer } from 'node:http'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const root = process.cwd()
const out = resolve(process.env.A6D_OUT ?? '.local/a6-d-http')
mkdirSync(out, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const log = join(out, `next-${stamp}.log`)
writeFileSync(log, '')

const checks = []
const network = []
const queries = []
const check = (name, condition, extra = undefined) => {
  assert.ok(condition, name)
  checks.push({ name, passed: true, ...(extra === undefined ? {} : { detail: extra }) })
}

let failNext = 0
const upstream = httpServer((req, res) => {
  const url = new URL(req.url, 'http://local')
  const q = url.searchParams.get('Query') ?? url.searchParams.get('query') ?? ''
  queries.push(q)
  res.setHeader('Content-Type', 'application/json')
  if (failNext > 0) {
    failNext -= 1
    res.statusCode = 503
    res.end(JSON.stringify({ Code: 500, Message: 'controlled outage' }))
    return
  }
  res.end(JSON.stringify({ Code: 0, Data: { Items: [1, 2, 3].map(i => ({
    Title: `受控发现${i}`, ContentText: '受控 HTTP 协议资料，非真实知乎内容', Url: `https://www.zhihu.com/question/${8800 + i}`,
    AuthorityLevel: 1, VoteUpCount: 2,
  })) } }))
})
upstream.listen(0, '127.0.0.1')
await once(upstream, 'listening')
const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`

async function freePort() {
  const server = netServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  await new Promise(r => server.close(r))
  return port
}

const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
const productDiff = execFileSync('git', ['diff', 'a34b0354684b8f51e771817409533dd3d9c3baab', 'HEAD', '--',
  'app', 'components', 'lib', 'contracts'], { cwd: root, encoding: 'utf8' }).trim()

let child
function startServer(env) {
  child = spawn(process.execPath, [join(root, 'node_modules/next/dist/bin/next'), 'dev', '--webpack',
    '--hostname', '127.0.0.1', '--port', String(env.PORT)], {
    cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => appendFileSync(log, chunk))
}
function stopServer() {
  if (!child) return
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }) } catch { /* already gone */ }
  child = undefined
}
async function ready(base) {
  for (let i = 0; i < 200; i++) {
    try { if ((await fetch(base + '/api/health', { signal: AbortSignal.timeout(1500) })).ok) return } catch { /* starting */ }
    if (child?.exitCode !== null && child?.exitCode !== undefined) throw new Error('Next exited while starting')
    await delay(300)
  }
  throw new Error('Next did not become ready')
}

function baseEnv(dbPath, mode) {
  return {
    ...process.env, NODE_ENV: 'development', APP_IDENTITY_PROVIDER: 'development', DATABASE_PATH: dbPath,
    A4_ISOLATED_CANDIDATE: mode === 'a4' ? '1' : '0', CLOSEOUT_ISOLATED_CANDIDATE: '0', B8_ISOLATED_CANDIDATE: '0',
    UPLOAD_DIR: join(out, 'uploads'), ZHIHU_ACCESS_SECRET: 'd-controlled-test-only', A6D_TEST_UPSTREAM: upstreamUrl,
    NODE_OPTIONS: `--require=${fileURLToPath(new URL('./a6-d-preload.cjs', import.meta.url))}`,
  }
}

async function api(base, path, cookie, body, headers = {}) {
  const res = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30000),
  })
  let payload
  try { payload = await res.clone().json() } catch { payload = null }
  network.push({ path, status: res.status, method: body === undefined ? 'GET' : 'POST' })
  return { status: res.status, headers: res.headers, body: payload }
}

const tokenHash = cookie => createHash('sha256').update(cookie.split('=')[1]).digest('hex')

function seed(dbPath) {
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
  return db
}
function insertDog(db, id, ownerId) {
  db.prepare(`INSERT INTO dog(id,session_id,owner_id,personality_tags,assembly,is_sample,created_at)
    VALUES(?,?,?,'["好奇","看物","直给"]','{"outfit":null,"cloth":"S02-leaf-cape","accessory":null,"face":"F01-neutral"}',0,?)`)
    .run(id, ownerId, ownerId, new Date().toISOString())
}

const result = { head, productDiff, node: process.version, checks, network, queries, scope: {}, startedAt: new Date().toISOString() }
let db
try {
  // ── 12 模式：主链 ─────────────────────────────────────────────
  const port12 = await freePort()
  const base = `http://127.0.0.1:${port12}`
  const dbPath = join(out, `a5-development-a4-d-a6-${Date.now()}.sqlite`)
  startServer({ ...baseEnv(dbPath, 'a4'), PORT: String(port12) })
  await ready(base)
  result.scope.base = base
  result.scope.db = dbPath

  const anonCaps = await api(base, '/api/trips/capabilities')
  check('匿名读书能力 404', anonCaps.status === 404)

  const login = async () => {
    const res = await api(base, '/api/auth/development', undefined, {})
    assert.equal(res.status, 200)
    return res.headers.get('set-cookie').split(';')[0]
  }
  const cookieA = await login()
  const cookieB = await login()
  const cookieC = await login()
  db = seed(dbPath)
  const ownerOf = cookie => db.prepare('SELECT owner_id FROM owner_session WHERE token_hash=?').get(tokenHash(cookie)).owner_id
  insertDog(db, 'd_a6_http_a', ownerOf(cookieA))
  insertDog(db, 'd_a6_http_b', ownerOf(cookieB))
  insertDog(db, 'd_a6_http_c', ownerOf(cookieC))

  const caps = await api(base, '/api/trips/capabilities', cookieA)
  result.scope.capsHeaders = Object.fromEntries(caps.headers)
  check('本人能力 200 且 advance=true', caps.status === 200 && caps.body?.advance === true)
  // Next 会在 Vary 里追加自己的 RSC 头；判据是「含 Cookie」而不是全等。
  const varyTokens = (caps.headers.get('vary') ?? '').split(',').map(v => v.trim().toLowerCase())
  check('能力响应 no-store + Vary 含 Cookie',
    caps.headers.get('cache-control') === 'no-store' && varyTokens.includes('cookie'),
    { cacheControl: caps.headers.get('cache-control'), vary: caps.headers.get('vary') })

  // 受控输入：一条已送达问候，供浏览器/HTTP 回应生成材料。
  const at = new Date(Date.now() - 60_000).toISOString()
  db.prepare(`INSERT INTO exchange(id,from_dog,to_dog,kind,payload,deliver_after_trip_seq,created_at,delivered_at)
    VALUES('ex_http_1','d_a6_http_b','d_a6_http_a','greeting',?,1,?,?)`)
    .run(JSON.stringify({ kind: 'greeting', line: '树影落在信纸上，想听听你最近想看什么。', weather: '晴' }), at, at)
  check('受控问候已送达', db.prepare("SELECT delivered_at FROM exchange WHERE id='ex_http_1'").get().delivered_at === at)

  const reply = await api(base, '/api/replies', cookieA, { exchangeId: 'ex_http_1', text: '想看秋天的树' })
  check('真实回应接口生成材料', reply.status === 200 && !!reply.body?.material?.material?.id, { status: reply.status })
  const materialId = reply.body.material.material.id

  const requestId = '12345678-1234-4123-8123-123456789abc'
  const first = await api(base, '/api/dogs/d_a6_http_a/trips', cookieA, { trigger: 'auto', requestId })
  check('创建 200 且 pending', first.status === 200 && first.body?.trip?.status === 'pending')
  const tripId = first.body.trip.id
  const again = await api(base, '/api/dogs/d_a6_http_a/trips', cookieA, { trigger: 'auto', requestId })
  check('同键重放回同一 trip', again.status === 200 && again.body?.trip?.id === tripId)
  check('同键重放只落一趟', Number(db.prepare('SELECT count(*) n FROM trip').get().n) === 1)

  const advanced = await api(base, `/api/trips/${tripId}/advance`, cookieA, {})
  check('真实 advance 采用成功 done', advanced.status === 200 && advanced.body?.trip?.status === 'done', { status: advanced.status })
  const material = db.prepare('SELECT * FROM reply_material WHERE id=?').get(materialId)
  const binding = db.prepare('SELECT * FROM trip_reply_material WHERE trip_id=?').get(tripId)
  const message = db.prepare('SELECT * FROM message WHERE trip_id=?').get(tripId)
  check('材料恰好消费一次且回执绑定', material.consumed_trip_id === tripId && binding.message_id === message.id)
  check('真实搜索只发生一次', queries.length === 1, { queries })

  const messageRead = await api(base, `/api/trips/${tripId}/message`, cookieA)
  check('读回自动 Message', messageRead.status === 200 && JSON.stringify(messageRead.body).includes(message.id))
  const finds = await api(base, `/api/trips/${tripId}/finds`, cookieA)
  check('读回 Find 成员', finds.status === 200 && JSON.stringify(finds.body).includes('受控发现1'))

  const consumedAt = material.consumed_at
  const replayCreate = await api(base, '/api/dogs/d_a6_http_a/trips', cookieA, { trigger: 'auto', requestId })
  check('done 后同键重放回原 done', replayCreate.status === 200 && replayCreate.body?.trip?.id === tripId &&
    replayCreate.body?.trip?.status === 'done')
  check('重放不刷新消费时间、不多写 Message',
    db.prepare('SELECT consumed_at FROM reply_material WHERE id=?').get(materialId).consumed_at === consumedAt &&
    Number(db.prepare('SELECT count(*) n FROM message').get().n) === 1)

  const thirdAdvance = await api(base, `/api/trips/${tripId}/advance`, cookieC, {})
  check('第三账号推进别人的趟 404', thirdAdvance.status === 404)
  const thirdCreate = await api(base, '/api/dogs/d_a6_http_a/trips', cookieC, { trigger: 'auto', requestId })
  check('第三账号对别人狗创建 404', thirdCreate.status === 404)

  const crossSite = await api(base, '/api/dogs/d_a6_http_b/trips', cookieB, { trigger: 'auto', requestId },
    { 'sec-fetch-site': 'cross-site' })
  check('跨站创建 409', crossSite.status === 409)
  const unknownField = await api(base, '/api/dogs/d_a6_http_b/trips', cookieB,
    { trigger: 'auto', requestId, materialId: 'x' })
  check('未知字段 409', unknownField.status === 409)
  check('输入反例不留行', Number(db.prepare("SELECT count(*) n FROM trip WHERE dog_id='d_a6_http_b'").get().n) === 0)

  // 失败无残行：受控上游 503，本趟保持 running，无 Message/消费；重试恢复。
  const tripB = await api(base, '/api/dogs/d_a6_http_b/trips', cookieB, { trigger: 'auto', requestId })
  assert.equal(tripB.status, 200)
  failNext = 1
  const failed = await api(base, `/api/trips/${tripB.body.trip.id}/advance`, cookieB, {})
  check('搜索故障 503 且本趟仍 running',
    failed.status === 503 && db.prepare('SELECT status FROM trip WHERE id=?').get(tripB.body.trip.id).status === 'running')
  check('失败不留 Message/消费',
    Number(db.prepare("SELECT count(*) n FROM message WHERE trip_id=?").get(tripB.body.trip.id).n) === 0 &&
    db.prepare('SELECT count(*) n FROM reply_material WHERE consumed_trip_id=?').get(tripB.body.trip.id).n === 0)
  const recovered = await api(base, `/api/trips/${tripB.body.trip.id}/advance`, cookieB, {})
  check('故障移除后同一趟恢复 done', recovered.status === 200 && recovered.body?.trip?.status === 'done')

  // 新进程打开同一隔离 12 库：停服、原库重启，回执必须逐字段一致。
  const stampBeforeRestart = {
    consumedAt: db.prepare('SELECT consumed_at FROM reply_material WHERE id=?').get(materialId).consumed_at,
    messageId: db.prepare('SELECT id FROM message WHERE trip_id=?').get(tripId).id,
    queries: queries.length,
    trips: Number(db.prepare('SELECT count(*) n FROM trip').get().n),
  }
  db.close(); db = undefined
  stopServer()
  startServer({ ...baseEnv(dbPath, 'a4'), PORT: String(port12) })
  await ready(base)
  const afterRestart = await api(base, `/api/trips/${tripId}/advance`, cookieA, {})
  check('新进程重放同一趟 confirmed', afterRestart.status === 200 && afterRestart.body?.phase === 'confirmed')
  db = seed(dbPath)
  check('新进程回执与首次时间稳定',
    db.prepare('SELECT consumed_at FROM reply_material WHERE id=?').get(materialId).consumed_at === stampBeforeRestart.consumedAt &&
    db.prepare('SELECT id FROM message WHERE trip_id=?').get(tripId).id === stampBeforeRestart.messageId &&
    Number(db.prepare('SELECT count(*) n FROM trip').get().n) === stampBeforeRestart.trips)
  check('新进程重放不再搜索', queries.length === stampBeforeRestart.queries, { queries })

  const logout = await api(base, '/api/auth/logout', cookieA, {})
  assert.equal(logout.status, 200)
  const afterLogout = await api(base, '/api/dogs/d_a6_http_a/trips', cookieA, { trigger: 'auto', requestId })
  check('登出后创建 404', afterLogout.status === 404)

  db.close()
  db = undefined
  stopServer()

  // ── 默认 8 模式：能力与路由隔离 ────────────────────────────────
  const port8 = await freePort()
  const base8 = `http://127.0.0.1:${port8}`
  const db8Path = join(out, `a5-development-d-a6-default8-${Date.now()}.sqlite`)
  startServer({ ...baseEnv(db8Path, 'default'), PORT: String(port8) })
  await ready(base8)
  const login8 = await api(base8, '/api/auth/development', undefined, {})
  const cookie8 = login8.headers.get('set-cookie').split(';')[0]
  db = seed(db8Path)
  insertDog(db, 'd_a6_http_old', db.prepare('SELECT owner_id FROM owner_session WHERE token_hash=?').get(tokenHash(cookie8)).owner_id)
  const version = Number(db.prepare('PRAGMA user_version').get().user_version)
  check('默认模式库版本是 8', version === 8, { version })
  const caps8 = await api(base8, '/api/trips/capabilities', cookie8)
  check('默认 8 能力 false', caps8.status === 200 && caps8.body?.advance === false)
  const create8 = await api(base8, '/api/dogs/d_a6_http_old/trips', cookie8, { trigger: 'auto', requestId })
  check('默认 8 带 requestId 409', create8.status === 409)
  const advance8 = await api(base8, `/api/trips/${tripId}/advance`, cookie8, {})
  check('默认 8 advance 路由 404', advance8.status === 404)
  const legacyCreate = await api(base8, '/api/dogs/d_a6_http_old/trips', cookie8, { trigger: 'auto' })
  check('默认 8 原合法 create 仍 200', legacyCreate.status === 200)
  check('默认 8 没有 12 的表',
    Number(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name IN ('trip_reply_material','reply_material')").get().n) === 0)
  db.close()
  db = undefined

  result.passed = true
  result.finishedAt = new Date().toISOString()
  result.summary = { total: checks.length, passed: checks.length, failed: 0 }
  writeFileSync(join(out, `a6-d-http-${stamp}.json`), JSON.stringify(result, null, 2))
  console.log(JSON.stringify({ passed: true, checks: checks.length, queries: queries.length, db: dbPath, head }))
} catch (error) {
  result.passed = false
  result.error = String(error)
  result.stack = error?.stack
  result.summary = { total: checks.length, passed: checks.filter(c => c.passed).length, failed: 1 }
  writeFileSync(join(out, `a6-d-http-failed-${stamp}.json`), JSON.stringify(result, null, 2))
  throw error
} finally {
  if (db?.isOpen) db.close()
  stopServer()
  await new Promise(r => upstream.close(r))
}
