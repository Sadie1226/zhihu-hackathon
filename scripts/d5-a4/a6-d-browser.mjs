/**
 * D-A6 浏览器层独立验收（只做请求方要求的两条恢复反例）
 *
 * D-A6-04：真实页面点击 → 创建请求**确实到达服务端并落库** → 响应被丢弃 →
 *          另一标签把原趟做完 → 原标签再点 → 必须回到原趟（不是新建）。
 * D-A6-05：真实页面点击 → 请求在途时竞争标签先建好一趟 → 本次得到明确 409 →
 *          再点 → 恢复并推进竞争那一趟（不是永久重发失败键）。
 *
 * 依赖：chromium 内核（可用 A6D_CHROME 指定 Chrome）+ playwright-core（A6D_PLAYWRIGHT 指定入口）。
 * 只把知乎传输重定向到本机受控 HTTP；页面与接口都是真实 Next。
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
import { pathToFileURL, fileURLToPath } from 'node:url'

const playwrightEntry = process.env.A6D_PLAYWRIGHT
if (!playwrightEntry) throw new Error('设置 A6D_PLAYWRIGHT 指向 playwright-core 的 index.mjs（本脚本不安装依赖）')
const { chromium } = await import(pathToFileURL(playwrightEntry).href)

const root = process.cwd()
const out = resolve(process.env.A6D_OUT ?? '.local/a6-d-browser')
mkdirSync(out, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const log = join(out, `next-${stamp}.log`)
writeFileSync(log, '')

const checks = []
const network = []
const pageErrors = []
const check = (name, ok, detail) => { assert.ok(ok, name); checks.push({ name, passed: true, ...(detail ? { detail } : {}) }) }

const upstream = httpServer((req, res) => {
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify({ Code: 0, Data: { Items: [1, 2, 3].map(i => ({
    Title: `受控发现${i}`, ContentText: '受控 HTTP 资料，非真实知乎', Url: `https://www.zhihu.com/question/${9900 + i}`,
    AuthorityLevel: 1, VoteUpCount: 2,
  })) } }))
})
upstream.listen(0, '127.0.0.1')
await once(upstream, 'listening')

const port = await (async () => {
  const s = netServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening')
  const p = s.address().port; await new Promise(r => s.close(r)); return p
})()
const base = `http://127.0.0.1:${port}`
const dbPath = join(out, `a5-development-a4-d-br-${Date.now()}.sqlite`)
const env = {
  ...process.env, NODE_ENV: 'development', APP_IDENTITY_PROVIDER: 'development', DATABASE_PATH: dbPath,
  A4_ISOLATED_CANDIDATE: '1', CLOSEOUT_ISOLATED_CANDIDATE: '0', B8_ISOLATED_CANDIDATE: '0',
  UPLOAD_DIR: join(out, 'uploads'), ZHIHU_ACCESS_SECRET: 'd-controlled-test-only',
  A6D_TEST_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
  NODE_OPTIONS: `--require=${fileURLToPath(new URL('./a6-d-preload.cjs', import.meta.url))}`,
}
const child = spawn(process.execPath, [join(root, 'node_modules/next/dist/bin/next'), 'dev', '--webpack',
  '--hostname', '127.0.0.1', '--port', String(port)], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
for (const s of [child.stdout, child.stderr]) s.on('data', c => appendFileSync(log, c))
const stop = () => { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }) } catch { /* gone */ } }

async function ready() {
  for (let i = 0; i < 200; i++) {
    try { if ((await fetch(base + '/api/health', { signal: AbortSignal.timeout(1500) })).ok) return } catch { /* starting */ }
    if (child.exitCode !== null) throw new Error('Next exited')
    await delay(300)
  }
  throw new Error('Next not ready')
}
async function api(path, cookie, body) {
  const res = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30000),
  })
  const payload = await res.json().catch(() => null)
  return { status: res.status, headers: res.headers, body: payload }
}

let db, browser
const result = { head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), node: process.version, checks, network, pageErrors, scope: {} }
try {
  await ready()
  const login = async () => {
    const res = await api('/api/auth/development', null, {})
    assert.equal(res.status, 200)
    return res.headers.get('set-cookie').split(';')[0]
  }
  const cookie = await login()   // 丢包场景
  const cookie2 = await login()  // 竞争场景（一个 owner 只能有一只狗，必须分开账号）
  db = new DatabaseSync(dbPath)
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
  const ownerOf = c => db.prepare('SELECT owner_id FROM owner_session WHERE token_hash=?')
    .get(createHash('sha256').update(c.split('=')[1]).digest('hex')).owner_id
  const insertDog = (id, c) => db.prepare(`INSERT INTO dog(id,session_id,owner_id,personality_tags,assembly,is_sample,created_at)
    VALUES(?,?,?,'["好奇","看物","直给"]','{"outfit":null,"cloth":"S02-leaf-cape","accessory":null,"face":"F01-neutral"}',0,?)`)
    .run(id, ownerOf(c), ownerOf(c), new Date().toISOString())
  insertDog('d_br_lost', cookie)
  insertDog('d_br_race', cookie2)

  result.scope.base = base
  result.scope.db = dbPath
  browser = await chromium.launch({ headless: true, ...(process.env.A6D_CHROME ? { executablePath: process.env.A6D_CHROME } : {}) })

  const makeContext = async c => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    const [name, value] = c.split('=')
    await ctx.addCookies([{ name, value, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' }])
    return ctx
  }
  const context = await makeContext(cookie)
  const context2 = await makeContext(cookie2)

  // ── D-A6-04 ────────────────────────────────────────────────
  let dropCreate = true
  await context.route(base + '/api/dogs/d_br_lost/trips', async route => {
    if (dropCreate && route.request().method() === 'POST') {
      dropCreate = false
      const actual = await route.fetch() // 请求确实到达服务端并落库
      assert.equal(actual.status(), 200)
      await route.abort('failed') // 再把响应丢掉
      return
    }
    await route.continue()
  })
  const tab = await context.newPage()
  tab.on('pageerror', e => pageErrors.push(e.message))
  tab.on('response', r => { if (r.url().includes('/api/')) network.push({ path: new URL(r.url()).pathname, status: r.status() }) })
  await tab.goto(base + '/trip')
  const action = tab.getByRole('region', { name: '出行操作' })
  await action.waitFor()
  await action.getByRole('button').first().click()
  await action.getByRole('alert').waitFor()
  const pending = db.prepare("SELECT * FROM trip WHERE dog_id='d_br_lost'").all()
  check('页面点击的创建请求已落库（丢的是响应，不是请求）', pending.length === 1 && pending[0].status === 'pending')

  const worker = await context.newPage()
  worker.on('request', r => { if (r.method() === 'POST') network.push({ attempt: new URL(r.url()).pathname, method: 'POST' }) })
  worker.on('requestfailed', r => network.push({ failed: new URL(r.url()).pathname, reason: r.failure()?.errorText }))
  await worker.goto(base + '/trip')
  const workerAction = worker.getByRole('region', { name: '出行操作' })
  await workerAction.waitFor()
  await delay(2500)
  await workerAction.getByRole('button').first().click()
  await delay(2000)
  result.scope.workerButton = await workerAction.getByRole('button').first().evaluate(b => ({ text: b.textContent, disabled: b.disabled }))
  await worker.getByRole('heading', { name: '这趟带回来的' }).waitFor()

  await action.getByRole('button').first().click()
  await tab.getByRole('heading', { name: '这趟带回来的' }).waitFor()
  const lostTrips = db.prepare("SELECT * FROM trip WHERE dog_id='d_br_lost'").all()
  check('丢包后重试仍回原趟，库中只有一趟且 done', lostTrips.length === 1 && lostTrips[0].status === 'done')
  await tab.screenshot({ path: join(out, `d-a6-04-${stamp}.png`), fullPage: true })

  // ── D-A6-05 ────────────────────────────────────────────────
  let compete = true
  await context2.route(base + '/api/dogs/d_br_race/trips', async route => {
    if (compete && route.request().method() === 'POST') {
      compete = false
      // 页面这一发在途时，竞争标签先建好一趟（同一 owner）。
      const competitor = await api('/api/dogs/d_br_race/trips', cookie2,
        { trigger: 'auto', requestId: globalThis.crypto.randomUUID() })
      assert.equal(competitor.status, 200)
    }
    await route.continue()
  })
  const race = await context2.newPage()
  race.on('pageerror', e => pageErrors.push(e.message))
  race.on('response', r => { if (r.url().includes('/api/')) network.push({ path: new URL(r.url()).pathname, status: r.status() }) })
  await race.goto(base + '/trip')
  const raceAction = race.getByRole('region', { name: '出行操作' })
  await raceAction.waitFor()
  await raceAction.getByRole('button').first().click()
  await raceAction.getByRole('alert').waitFor()
  const raceRows = db.prepare("SELECT * FROM trip WHERE dog_id='d_br_race'").all()
  check('明确 409 后页面报错，且库中仍只有竞争那一趟', raceRows.length === 1)

  await raceAction.getByRole('button').first().click()
  await race.getByRole('heading', { name: '这趟带回来的' }).waitFor()
  const recovered = db.prepare("SELECT * FROM trip WHERE dog_id='d_br_race'").all()
  check('再次点击恢复竞争 active 并推进同一趟', recovered.length === 1 && recovered[0].status === 'done')
  await race.screenshot({ path: join(out, `d-a6-05-${stamp}.png`), fullPage: true })

  check('无浏览器运行时错误', pageErrors.length === 0, { pageErrors })
  result.passed = true
  result.summary = { total: checks.length, passed: checks.length, failed: 0 }
  writeFileSync(join(out, `a6-d-browser-${stamp}.json`), JSON.stringify(result, null, 2))
  console.log(JSON.stringify({ passed: true, checks: checks.length, lostTrip: lostTrips[0].id, raceTrip: recovered[0].id }))
} catch (error) {
  result.passed = false
  result.error = String(error)
  result.summary = { total: checks.length, passed: checks.filter(c => c.passed).length, failed: 1 }
  writeFileSync(join(out, `a6-d-browser-failed-${stamp}.json`), JSON.stringify(result, null, 2))
  throw error
} finally {
  if (browser) await browser.close()
  if (db?.isOpen) db.close()
  stop()
  await new Promise(r => upstream.close(r))
}
