/* global fetch, AbortSignal */
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createServer as socketServer } from 'node:net'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'

// Producer acceptance deliberately uses adoption and trip HTTP, never fixture writes.
const out = resolve(process.env.A15_VALIDATION_DIR ?? '.local/a15-validation')
mkdirSync(out, { recursive: true })
const root = process.cwd(), checks = [], pageErrors = [], providerCalls = []
const check = (name, condition) => { assert.ok(condition, name); checks.push({ name, passed: true }) }
const listener = socketServer().listen(0, '127.0.0.1')
await once(listener, 'listening')
const port = listener.address().port
await new Promise(resolve => listener.close(resolve))
const base = `http://127.0.0.1:${port}`
const upstream = createServer((req, res) => {
  providerCalls.push(req.url)
  res.setHeader('Content-Type', 'application/json')
  if (req.url.includes('chat/completions')) {
    res.statusCode = 500; res.end(JSON.stringify({ error: 'Model calls prohibited' }))
  } else res.end(JSON.stringify({ Code: 0, Data: { Items: [1, 2, 3].map(i => ({
    Title: `受控旅途阅读${i}`, ContentText: '隔离协议测试内容，非真实知乎搜索结果。',
    Url: `https://www.zhihu.com/question/${98100 + i}`, AuthorityLevel: 1, VoteUpCount: 3,
  })) } }))
})
upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
const dbPath = join(out, `a5-development-autonomy-gifts-${Date.now()}.sqlite`)
const env = { ...process.env, NODE_ENV: 'development', APP_IDENTITY_PROVIDER: 'development',
  APP_DATABASE_MODE: 'program-gifts-v15', AUTONOMY_TEST_EARLY_RETURN: '1',
  A4_ISOLATED_CANDIDATE: '0', B8_ISOLATED_CANDIDATE: '0', CLOSEOUT_ISOLATED_CANDIDATE: '0',
  DATABASE_PATH: dbPath, UPLOAD_DIR: join(out, 'uploads'), ZHIHU_ACCESS_SECRET: 'controlled-protocol-only',
  A6_TEST_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
  NODE_OPTIONS: `--require=${fileURLToPath(new URL('../a6/provider-preload.cjs', import.meta.url))}` }
const nextEnv = readFileSync(join(root, 'next-env.d.ts'))
let server, db, browser
const log = join(out, 'next.log'); writeFileSync(log, '')
async function api(path, cookie, body) {
  const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST',
    headers: { ...(cookie ? { cookie } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(45000) })
  return { status: response.status, body: await response.json(), headers: response.headers }
}
async function stopServer() {
  if (server && server.exitCode === null) {
    if (process.platform === 'win32') {
      try { execFileSync('taskkill', ['/PID', String(server.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }) } catch { /* Own process stopped. */ }
    } else server.kill('SIGTERM')
    await once(server, 'exit').catch(() => {})
  }
}
async function startServer() {
  server = spawn(process.execPath, [join(root, 'node_modules/next/dist/bin/next'), 'dev', '--webpack', '--hostname', '127.0.0.1', '--port', String(port)],
    { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [server.stdout, server.stderr]) stream.on('data', buffer => appendFileSync(log, buffer))
  for (let n = 0; n < 150; n++) {
    if (server.exitCode !== null) throw Error('Candidate Next exited')
    try { if ((await fetch(base + '/api/health', { signal: AbortSignal.timeout(1500) })).ok) return } catch { /* Bounded startup probe. */ }
    await delay(400)
  }
  throw Error('Next startup timeout')
}
async function account(name) {
  const login = await api('/api/auth/development', null, {})
  assert.equal(login.status, 200, JSON.stringify(login.body))
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const draft = { name, interestCategories: null, tendencies: [0, 0, 0, 0, 0, 0] }
  const generated = await api('/api/adoption/personality', cookie, draft)
  assert.equal(generated.status, 200, JSON.stringify(generated.body))
  const adopted = await api('/api/dogs', cookie, { ...draft, fingerprint: generated.body.fingerprint,
    requestId: randomUUID(), assembly: { outfit: 'T01-frog', cloth: null, accessory: null, face: 'F01-neutral' } })
  assert.equal(adopted.status, 200, JSON.stringify(adopted.body))
  return { id: adopted.body.dog.id, cookie }
}
async function runWorker(label) {
  const worker = spawn(process.execPath, ['scripts/autonomy/worker.mjs', '--once'], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  worker.stdout.on('data', data => { output += data })
  worker.stderr.on('data', data => { output += data })
  const [code] = await once(worker, 'exit')
  writeFileSync(join(out, `${label}.log`), output)
  assert.equal(code, 0, output)
}
async function depart(owner) {
  const started = await api(`/api/dogs/${owner.id}/trips`, owner.cookie, { trigger: 'auto', requestId: randomUUID() })
  assert.equal(started.status, 200, JSON.stringify(started.body))
  const trip = started.body.trip
  // HTTP intentionally waits before return; actual background worker owns preparation.
  await runWorker(`prepare-${trip.id}`)
  const advanced = await api(`/api/trips/${trip.id}/advance`, owner.cookie, {})
  assert.equal(advanced.status, 200, JSON.stringify(advanced.body))
  return trip
}
async function finish(owner, trip) {
  const done = await api(`/api/trips/${trip.id}/early-return`, owner.cookie, {})
  assert.equal(done.status, 200, JSON.stringify(done.body))
  assert.equal(done.body.trip.status, 'done', JSON.stringify(done.body))
}
async function pageFor(owner) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })
  const [name, value] = owner.cookie.split('=')
  await context.addCookies([{ name, value, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' }])
  const page = await context.newPage()
  page.on('pageerror', error => pageErrors.push(error.message))
  return page
}
try {
  await startServer()
  const a = await account('小叶'), b = await account('青椒')
  db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 })
  check('two normal development owners adopted through HTTP, no database fixtures', db.prepare('SELECT count(*) n FROM dog WHERE is_sample=0').get().n === 2)
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE ?? (() => { throw Error('Set PLAYWRIGHT_MODULE') })()).href)
  browser = await chromium.launch({ headless: true, channel: 'chrome' })
  const senderPage = await pageFor(a), recipientPage = await pageFor(b)
  let gift, sourceTrip
  for (let attempt = 0; attempt < 5; attempt++) {
    const trip = await depart(a)
    const encounter = db.prepare('SELECT * FROM trip_encounter WHERE trip_id=?').get(trip.id)
    check(`journey ${attempt + 1} naturally meets other adopted owner`, encounter?.outcome === 'met' && encounter.peer_dog_id === b.id)
    const receipt = db.prepare('SELECT * FROM trip_gift_receipt WHERE trip_id=?').get(trip.id)
    assert.ok(receipt, 'program gift stage has durable sent/skipped result')
    gift = db.prepare("SELECT * FROM exchange WHERE id=? AND kind='gift'").get(receipt.exchange_id)
    if (gift) { sourceTrip = trip; break }
    check(`journey ${attempt + 1} records honest no-object skip`, receipt.outcome === 'skipped')
    await finish(a, trip)
  }
  assert.ok(gift, 'up to five legal journeys yielded at least one program-acquired gift; no fixture fallback')
  const payload = JSON.parse(gift.payload)
  check('automatic gift uses actual same-trip acquired moment Find', db.prepare("SELECT 1 FROM find WHERE id=? AND trip_id=? AND kind='moment' AND source_mode IS NULL").get(payload.sourceFindId, sourceTrip.id))
  check('sender cannot set recipient lifecycle timestamps', gift.delivered_at === null && gift.read_at === null && gift.replied_at === null)
  const oldGift = JSON.stringify(gift)
  await api(`/api/trips/${sourceTrip.id}/advance`, a.cookie, {})
  check('HTTP retry preserves gift id, payload and recipient', JSON.stringify(db.prepare('SELECT * FROM exchange WHERE id=?').get(gift.id)) === oldGift)
  const sealed = await api(`/api/dogs/${b.id}/inbox?filter=all`, b.cookie)
  const sealedRow = sealed.body.exchanges?.find(item => item.id === gift.id)
  check('recipient API remains sealed before next actual departure', sealedRow && !('payload' in sealedRow))
  await recipientPage.goto(base + '/journal')
  await recipientPage.getByRole('button', { name: '收到的礼物', exact: true }).click()
  await recipientPage.getByText('还没有收到礼物。以后会有的。', { exact: true }).waitFor()
  check('recipient journal hides in-transit gift name and note', !(await recipientPage.locator('body').innerText()).includes(payload.giftName))
  await recipientPage.screenshot({ path: join(out, 'gift-sealed-390.png'), fullPage: true, animations: 'disabled' })
  const receivedTrip = await depart(b)
  const delivered = db.prepare('SELECT * FROM exchange WHERE id=?').get(gift.id)
  check('gift delivered at recipient next journey START', delivered.delivered_at === receivedTrip.startedAt)
  await recipientPage.reload()
  await recipientPage.getByRole('button', { name: '收到的礼物', exact: true }).click()
  const giftCard = recipientPage.getByRole('article').filter({ has: recipientPage.getByRole('heading', { name: payload.giftName, exact: true }) })
  await giftCard.waitFor()
  check('journal displays same persisted gift name and note', (await giftCard.innerText()).includes(payload.note))
  check('unmatched icon falls back to truthful text without generic pouch', payload.imagePath !== null || await giftCard.locator('img').count() === 0)
  await recipientPage.screenshot({ path: join(out, 'gift-journal-390.png'), fullPage: true, animations: 'disabled' })
  await recipientPage.getByRole('button', { name: /^来往/ }).click()
  const letterCard = recipientPage.getByRole('article').filter({ has: recipientPage.getByRole('heading', { name: payload.giftName, exact: true }) })
  await letterCard.getByRole('button', { name: '拆开看看', exact: true }).click()
  await recipientPage.getByRole('region', { name: '这一封的内容', exact: true }).waitFor()
  check('browser opens same exchange and saves read state', db.prepare('SELECT read_at FROM exchange WHERE id=?').get(gift.id).read_at !== null)
  await recipientPage.getByRole('button', { name: '留个回应', exact: true }).click()
  const responsePanel = recipientPage.getByRole('region', { name: '回应', exact: true })
  await responsePanel.getByRole('textbox').fill('这份旅途礼物收到了。')
  const saved = recipientPage.waitForResponse(response => new URL(response.url()).pathname === '/api/replies' && response.request().method() === 'POST')
  await responsePanel.getByRole('button', { name: '回一句', exact: true }).click()
  assert.equal((await saved).status(), 200)
  check('recipient response binds original exchange id', db.prepare('SELECT text FROM reply WHERE exchange_id=?').get(gift.id)?.text === '这份旅途礼物收到了。')
  await recipientPage.reload()
  await recipientPage.getByRole('button', { name: /^来往/ }).click()
  await recipientPage.getByRole('article').filter({ has: recipientPage.getByRole('heading', { name: payload.giftName, exact: true }) }).getByRole('button', { name: '拆开看看', exact: true }).click()
  await recipientPage.getByText('这份旅途礼物收到了。', { exact: true }).waitFor()
  await recipientPage.screenshot({ path: join(out, 'gift-reply-390.png'), fullPage: true, animations: 'disabled' })
  check('response survives browser reload', true)
  await senderPage.goto(base + '/home')
  check('both browser identities stay independent', (await api(`/api/trips/${sourceTrip.id}`, b.cookie)).status === 404)
  const receiptBefore = JSON.stringify(db.prepare('SELECT * FROM trip_gift_receipt').all())
  await browser.close(); browser = null
  await stopServer()
  const worker = spawn(process.execPath, ['scripts/autonomy/worker.mjs', '--once'], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let workerLog = ''
  worker.stdout.on('data', data => { workerLog += data })
  worker.stderr.on('data', data => { workerLog += data })
  const [workerCode] = await once(worker, 'exit')
  writeFileSync(join(out, 'worker-restart.log'), workerLog)
  check('actual browserless worker restart handles same v15 state', workerCode === 0)
  check('worker restart never rewrites prior gift decisions', JSON.stringify(db.prepare('SELECT * FROM trip_gift_receipt').all()) === receiptBefore)
  await startServer()
  const reloaded = await api(`/api/dogs/${b.id}/inbox?filter=all`, b.cookie)
  check('server restart keeps original received exchange and reply', reloaded.body.exchanges?.some(item => item.id === gift.id && item.repliedAt !== null))
  check('program gifts never request model completions', !providerCalls.some(url => url.includes('chat/completions')))
  check('no automatic return invitations', db.prepare('SELECT count(*) n FROM invitation').get().n === 0)
  check('both browser pages have no runtime errors', pageErrors.length === 0)
  const result = { passed: true, checks, pageErrors, providerCalls, exchangeId: gift.id, sourceTripId: sourceTrip.id,
    scope: 'Actual isolated Next HTTP, normal development adoption, two desktop Chromium contexts, controlled search protocol, explicit test-only early return. No gift/relation/source fixtures or raw DB writes. Not physical phones, real OAuth/Zhihu search or 30-minute real elapsed observation.' }
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify({ passed: checks.length, output: out }))
} catch (error) {
  writeFileSync(join(out, 'result.json'), JSON.stringify({ passed: false, checks, pageErrors, error: String(error) }, null, 2))
  throw error
} finally {
  await browser?.close()
  db?.close()
  await stopServer()
  writeFileSync(join(root, 'next-env.d.ts'), nextEnv)
  upstream.closeAllConnections(); upstream.close()
}
