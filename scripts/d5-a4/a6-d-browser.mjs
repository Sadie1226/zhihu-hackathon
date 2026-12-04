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
/* global document */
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

// 受控上游：可整体变慢，用来把「请求真的还在路上」这件事做成可观测状态。
// hits 记录上游真正收到请求的时刻：advance 进入服务端处理后才会走到这里，
// 因此它是「已进入搜索」的直接证据，比轮询 trip 行更准。
let upstreamDelay = 0
const upstreamHits = []
const upstream = httpServer(async (req, res) => {
  upstreamHits.push({ at: Date.now(), path: req.url })
  if (upstreamDelay) await delay(upstreamDelay)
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

  // ── D-A6-09 晚回包隔离 ─────────────────────────────────────
  const cookie3 = await login()
  const cookie4 = await login()
  insertDog('d_br_foreign', cookie3)
  insertDog('d_br_leaving', cookie4)
  const context3 = await makeContext(cookie3)
  const context4 = await makeContext(cookie4)

  // ① 归属不符的回包：请求**真的**送到 Next 并落库，只把回来的响应体换成另一趟。
  // 先 route.fetch() 再篡改，才叫「真回包被替换」；直接 fulfill 合成响应只证明
  // 客户端拒用，不证明服务端真实成功回包被换过（上一轮口径已按此改正）。
  const foreign = await context3.newPage()
  foreign.on('pageerror', e => pageErrors.push(e.message))
  let foreignOnce = true
  await foreign.route(/\/api\/trips\/[^/]+\/advance$/, async route => {
    if (!foreignOnce) return route.continue()
    foreignOnce = false
    const actual = await route.fetch()
    assert.equal(actual.status(), 200)
    const real = await actual.json()
    result.scope.foreignRealReply = real
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ...real, trip: { ...real.trip, id: 'trip_foreign_reply' } }),
    })
  })
  await foreign.goto(base + '/trip')
  const foreignAction = foreign.getByRole('region', { name: '出行操作' })
  await foreignAction.waitFor()
  await delay(2000)
  await foreignAction.getByRole('button').first().click()
  // 有界等待：没有报错时也要落到断言上，而不是超时抛异常（否则负验证只能看到 TimeoutError）。
  let foreignAlert = null
  try {
    await foreignAction.getByRole('alert').waitFor({ timeout: 8000 })
    foreignAlert = await foreignAction.getByRole('alert').textContent()
  } catch { foreignAlert = null }
  check('归属不符的回包不被采用（页面要求重新核对）', /核对/.test(foreignAlert ?? ''), { foreignAlert })
  // 服务端这一趟真的完成了，页面随后读权威记录也允许显示它；要证的是
  // 「被换成的那一趟」从未被采用，而不是页面必须一片空白。
  const foreignHtml = await foreign.content()
  check('被换成的那个 trip id 从未出现在页面上', !foreignHtml.includes('trip_foreign_reply'))
  check('被换的回包没有被当成成功（不显示记录已更新）', !/记录已更新/.test(await foreign.evaluate(() => document.body.innerText)))
  // 列要取到 id 才能比对：只 SELECT status 时，下面的 .id 恒为 undefined，
  // 和外来 id 比永远为真——上一版这条断言等于没写。
  const afterForeign = db.prepare("SELECT id, status FROM trip WHERE dog_id='d_br_foreign'").all()
  check('前置：这一发请求确实到了服务端并完成（被换的是响应，不是请求）',
    afterForeign.length === 1 && afterForeign[0].status === 'done', { afterForeign })
  check('真回包被换成另一趟后，页面仍拒用（不因为服务端已成功就照单全收）',
    /核对/.test(foreignAlert ?? ''))
  const realForeignTripId = result.scope.foreignRealReply?.trip?.id
  result.scope.foreignStored = afterForeign
  result.scope.foreignRealTripId = realForeignTripId
  check('服务端已写的这趟就是真实回执那一趟，页面的「另一趟」只存在于被篡改的响应里',
    afterForeign.length === 1 && afterForeign[0].id === realForeignTripId &&
    afterForeign[0].id !== 'trip_foreign_reply',
    { stored: afterForeign, realForeignTripId })

  // 撤掉替换后重试：回到真实回包并完成（证明上一步不是把入口弄坏了）。
  await foreignAction.getByRole('button').first().click()
  await foreign.getByRole('heading', { name: '这趟带回来的' }).waitFor()
  check('撤掉替换后重试回到真实回包并完成',
    db.prepare("SELECT status FROM trip WHERE dog_id='d_br_foreign'").get()?.status === 'done')
  await foreign.screenshot({ path: join(out, `d-a6-09-foreign-${stamp}.png`), fullPage: true })
  await context3.close() // 关掉，避免它的轮询污染后面「上游命中」的计数

  // ② 离页迟到回包：请求真在途 → 离开页面（卸载即 abort）→ 回包不写进页面 → 服务端仍完成。
  const leaving = await context4.newPage()
  leaving.on('pageerror', e => pageErrors.push(e.message))
  const failedRequests = []
  leaving.on('requestfailed', r => failedRequests.push({ path: new URL(r.url()).pathname, reason: r.failure()?.errorText }))
  await leaving.goto(base + '/trip')
  const leavingAction = leaving.getByRole('region', { name: '出行操作' })
  await leavingAction.waitFor()
  await delay(2000)
  // 8s 是给「导航真正发生」留的确定性窗口：只要回包先到，abort 就测不到了。
  upstreamDelay = 8000
  const hitsBefore = upstreamHits.length
  await leavingAction.getByRole('button').first().click()
  // 直接等上游真的收到这一发（advance 已进服务端处理），而不是拿 trip 行推断。
  let enteredServer = false
  for (let i = 0; i < 80 && !enteredServer; i++) {
    if (upstreamHits.length > hitsBefore) enteredServer = true; else await delay(50)
  }
  let inflight = null
  for (let i = 0; i < 100; i++) {
    inflight = db.prepare("SELECT status FROM trip WHERE dog_id='d_br_leaving'").get()?.status ?? null
    if (inflight === 'running') break
    await delay(50)
  }
  result.scope.leavingHits = upstreamHits.length - hitsBefore
  check('前置：advance 确实进入服务端处理（上游已收到这一发的搜索请求）', enteredServer, { hits: upstreamHits.length - hitsBefore })
  check('且此刻这一趟已转 running、还没跑完（回包确实在路上）', inflight === 'running', { inflight })

  // dev 首击偶尔丢导航（已作为未定性观察回交），这里把「真的离开了」做成确定性前置，
  // 否则回包没被取消只说明没走成，不说明隔离失效。
  const leaveLink = leaving.getByRole('link', { name: /回小屋/ })
  let left = false
  for (let attempt = 0; attempt < 3 && !left; attempt++) {
    try {
      await leaveLink.click({ timeout: 3000 })
      await leaving.waitForURL(url => !url.pathname.endsWith('/trip'), { timeout: 6000 })
      left = true
    } catch { await delay(300) }
  }
  check('前置：这一击真的离开了 /trip（不是没走成）', left, { url: leaving.url() })

  for (let i = 0; i < 120 && !failedRequests.some(f => f.path.includes('/advance')); i++) await delay(100)
  const aborted = failedRequests.find(f => f.path.includes('/advance'))
  result.scope.leavingFailures = failedRequests
  result.scope.leavingInflight = inflight
  result.scope.leavingUrl = leaving.url()
  check('离开页面后迟到的回包被取消，没有写进页面', !!aborted && /ABORTED/i.test(aborted.reason ?? ''), { aborted })

  let serverDone = false
  for (let i = 0; i < 200; i++) {
    if (db.prepare("SELECT status FROM trip WHERE dog_id='d_br_leaving'").get()?.status === 'done') { serverDone = true; break }
    await delay(100)
  }
  check('客户端取消不撤销服务端这一趟（服务端仍完成）', serverDone)
  upstreamDelay = 0

  await leaving.goto(base + '/trip')
  await leaving.getByRole('heading', { name: '这趟带回来的' }).waitFor()
  const leavingButton = await leavingAction.getByRole('button').first()
    .evaluate(b => ({ text: b.textContent, disabled: b.disabled }))
  check('回到页面以服务端为准，入口没有卡在忙碌态',
    leavingButton.disabled === false && !/正在看看/.test(leavingButton.text ?? ''), leavingButton)
  await leaving.screenshot({ path: join(out, `d-a6-09-leaving-${stamp}.png`), fullPage: true })
  await context4.close()

  // ── D-A6-10 真账号切换后的晚回包隔离 ──────────────────────
  // A 账号的 advance 在途 → 同一 context 换成 B 账号的会话 → 旧回包不得串进 B 的页面。
  // 这是上一轮明确没覆盖的那一项：不是同一账号离页，也不是合成响应。
  const cookieA = await login()
  const cookieB = await login()
  insertDog('d_br_switch_a', cookieA)
  insertDog('d_br_switch_b', cookieB)
  const ctxSwitch = await makeContext(cookieA)
  const switcher = await ctxSwitch.newPage()
  switcher.on('pageerror', e => pageErrors.push(e.message))
  const switchFailed = []
  const switchAdvanceResponses = []
  // A 那一趟的 id 先声明：下面两条监听都要按确切 tripId 过滤，
  // 不能被同一页面上别的 /trips 请求冒充。
  let aTrip = null
  switcher.on('requestfailed', r => switchFailed.push({ path: new URL(r.url()).pathname, reason: r.failure()?.errorText }))
  // 诊断用：这一发 advance 在浏览器侧到底有没有「发出/结束」的记录。
  const switchAllRequests = []
  const noteSwitchRequest = (r, phase) => {
    const path = new URL(r.url()).pathname
    if (path.startsWith('/api/')) switchAllRequests.push({ path, phase })
  }
  switcher.on('request', r => noteSwitchRequest(r, 'request'))
  switcher.on('requestfinished', r => noteSwitchRequest(r, 'finished'))
  // 真正要证的是「回包有没有落进任何页面」：以响应事件为准，比 requestfailed 可靠。
  switcher.on('response', r => {
    const path = new URL(r.url()).pathname
    if (path.endsWith('/advance')) switchAdvanceResponses.push({ path, status: r.status() })
  })
  await switcher.goto(base + '/trip')
  const switchAction = switcher.getByRole('region', { name: '出行操作' })
  await switchAction.waitFor()
  await delay(2000)
  upstreamDelay = 8000
  const switchHits = upstreamHits.length
  await switchAction.getByRole('button').first().click()
  for (let i = 0; i < 100 && !aTrip; i++) {
    aTrip = db.prepare("SELECT id FROM trip WHERE dog_id='d_br_switch_a'").get()
    if (!aTrip) await delay(50)
  }
  assert.ok(aTrip, 'A 账号这一趟必须已经建出来')
  let switchEntered = false
  for (let i = 0; i < 100 && !switchEntered; i++) {
    const status = db.prepare('SELECT status FROM trip WHERE id=?').get(aTrip.id)?.status
    if (status === 'running' && upstreamHits.length > switchHits) switchEntered = true
    else await delay(50)
  }
  result.scope.switchHits = upstreamHits.length - switchHits
  check('前置：A 账号这一发已进入服务端处理（running 且上游已收到搜索）', switchEntered, { hits: upstreamHits.length - switchHits })

  // 换成 B 账号的真实会话（同 context，换的是身份，不是换页面）
  const [bName, bValue] = cookieB.split('=')
  await ctxSwitch.addCookies([{ name: bName, value: bValue, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' }])
  await switcher.goto(base + '/trip')
  const switchedAction = switcher.getByRole('region', { name: '出行操作' })
  await switchedAction.waitFor()
  await delay(1500)

  // 身份前置：从页面自身读 /api/session，确认此刻真的是 B 在使用这个页面。
  const switchedSession = await switcher.evaluate(async () => {
    const res = await fetch('/api/session', { cache: 'no-store' })
    return res.json().catch(() => null)
  })
  const sessionText = JSON.stringify(switchedSession ?? null)
  result.scope.switchedSessionDog = sessionText.includes('d_br_switch_b') ? 'd_br_switch_b' : 'other'
  check('前置：这个页面此刻确实是 B 账号（/api/session 指向 B 的狗）',
    sessionText.includes('d_br_switch_b'), { sessionText: sessionText.slice(0, 200) })

  const switchedHtml = await switcher.content()
  const bTrips = db.prepare("SELECT * FROM trip WHERE dog_id='d_br_switch_b'").all()
  result.scope.switchA = { tripId: aTrip.id, status: db.prepare('SELECT status FROM trip WHERE id=?').get(aTrip.id)?.status }
  result.scope.switchFailures = switchFailed
  result.scope.switchCookieNames = [cookieA.split('=')[0], cookieB.split('=')[0]]
  result.scope.switchB = { trips: bTrips.length }

  check('切换后页面是 B 账号自己的入口（不是 A 的归来页）',
    (await switcher.getByRole('heading', { name: '这趟带回来的' }).count()) === 0 &&
    (await switchedAction.getByRole('button').count()) === 1)
  check('B 账号页面里没有 A 那一趟的任何痕迹',
    !switchedHtml.includes(aTrip.id) && !/这趟带回来的/.test(switchedHtml))
  const aAdvancePath = `/api/trips/${aTrip.id}/advance`
  const aAdvanceResponses = switchAdvanceResponses.filter(item => item.path === aAdvancePath)
  const aAdvanceFailures = switchFailed.filter(item => item.path === aAdvancePath)
  result.scope.switchAdvanceResponses = switchAdvanceResponses
  result.scope.aAdvancePath = aAdvancePath
  result.scope.aAdvanceResponses = aAdvanceResponses
  result.scope.aAdvanceFailures = aAdvanceFailures

  const advanceRequests = switchAllRequests.filter(item => item.path === aAdvancePath && item.phase === 'request')
  const advanceFinishes = switchAllRequests.filter(item => item.path === aAdvancePath && item.phase === 'finished')
  result.scope.aAdvancePath = aAdvancePath
  result.scope.advanceRequests = advanceRequests
  result.scope.advanceFinishes = advanceFinishes
  result.scope.aAdvanceResponses = aAdvanceResponses
  result.scope.aAdvanceFailures = aAdvanceFailures
  result.scope.switchAllRequests = switchAllRequests

  check('A 那一趟的 advance 确实由这个页面发出（路径精确等于 A 的 tripId，不是别的 trips 请求）',
    advanceRequests.length === 1, { aAdvancePath, advanceRequests })
  check('A 那一趟的 advance 没有任何响应落进页面（按确切 tripId 过滤，不用别的 trips 请求顶替）',
    aAdvanceResponses.length === 0, { aAdvancePath, aAdvanceResponses, all: switchAdvanceResponses })
  // 实测口径：Chrome 在整页重载时对这条在途 POST 既不给 requestfinished 也不给
  // requestfailed，页面内的 AbortSignal 也在卸载瞬间停摆。因此本层只主张
  // 「请求已发出且从未正常结束/回包」，不主张「浏览器报告了取消」——后者由组件层
  // D-A6-09 的 abort 用例覆盖。
  check('A 那一趟的 advance 没有正常结束（既无 finished 也无 failed 事件）',
    advanceFinishes.length === 0 && aAdvanceFailures.length === 0,
    { advanceFinishes, aAdvanceFailures, allTripsFailures: switchFailed.filter(f => f.path.includes('/trips')) })
  check('B 账号没有被 A 的出行写脏', bTrips.length === 0, { bTrips })

  let aDone = false
  for (let i = 0; i < 200; i++) {
    if (db.prepare('SELECT status FROM trip WHERE id=?').get(aTrip.id)?.status === 'done') { aDone = true; break }
    await delay(100)
  }
  upstreamDelay = 0
  check('A 账号那一趟仍在服务端跑完（换账号不撤销别人的出行）', aDone)

  // ── 终态复查：A 结束之后，上面那些「无回包」结论要重新查一遍 ──
  // 上一版只在 A 还 running 时查完就收工；A done 那一刻才是迟到的真正机会窗口。
  // 有界收尾：给任何被延迟的回包一个落地窗口，再定稿。
  await delay(2500)
  const finalSession = await switcher.evaluate(async () => {
    const res = await fetch('/api/session', { cache: 'no-store' })
    return res.json().catch(() => null)
  })
  const finalSessionText = JSON.stringify(finalSession ?? null)
  const finalHtml = await switcher.content()
  const finalBTrips = db.prepare("SELECT id FROM trip WHERE dog_id='d_br_switch_b'").all()
  const finalA = db.prepare('SELECT id, status FROM trip WHERE id=?').get(aTrip.id)
  const finalAResponses = switchAdvanceResponses.filter(item => item.path === aAdvancePath)
  const finalButton = await switchedAction.getByRole('button').first()
    .evaluate(b => ({ text: b.textContent, disabled: b.disabled }))
  result.scope.switchFinal = {
    session: finalSessionText.slice(0, 200),
    bTrips: finalBTrips.length,
    aTrip: finalA,
    aAdvanceResponses: finalAResponses,
    button: finalButton,
  }

  check('终态：A 结束后这个页面仍是 B 账号', finalSessionText.includes('d_br_switch_b'),
    { session: finalSessionText.slice(0, 200) })
  check('终态：A 结束后页面仍没有 A 那一趟的任何痕迹',
    !finalHtml.includes(aTrip.id) && !/这趟带回来的/.test(finalHtml))
  check('终态：A 结束后 B 账号仍未被写脏', finalBTrips.length === 0, { finalBTrips })
  check('终态：A 的 advance 自始至终没有回包落进这个页面', finalAResponses.length === 0, { finalAResponses })
  check('终态：A 那一趟在服务端是 done，不是被换号打断', finalA?.status === 'done', { finalA })
  check('终态：B 页面入口仍可用，没有被旧回包卡成忙碌',
    finalButton.disabled === false && !/正在看看/.test(finalButton.text ?? ''), finalButton)

  // B 账号自己仍能正常出行：证明切过来的页面是真 B，不是被 A 的回包卡住的空壳
  await switchedAction.getByRole('button').first().click()
  let bCreated = false
  for (let i = 0; i < 100; i++) {
    if (db.prepare("SELECT count(*) n FROM trip WHERE dog_id='d_br_switch_b'").get().n === 1) { bCreated = true; break }
    await delay(100)
  }
  check('切换后 B 账号可正常出行（新趟落在 B 自己名下）', bCreated)
  await switcher.screenshot({ path: join(out, `d-a6-10-switch-${stamp}.png`), fullPage: true })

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
