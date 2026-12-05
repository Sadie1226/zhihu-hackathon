/* global document, window, Event, fetch, AbortSignal */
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

// Explicit controlled protocol providers; no private credentials or activity databases.
const out = resolve(process.env.A14_VALIDATION_DIR ?? '.local/a14-validation')
mkdirSync(out, { recursive: true })
const root = process.cwd(), checks = [], pageErrors = [], providerCalls = []
const check = (name, condition) => { assert.ok(condition, name); checks.push({ name, passed: true }) }
const listener = socketServer().listen(0, '127.0.0.1')
await once(listener, 'listening')
const port = listener.address().port
await new Promise(resolve => listener.close(resolve))
const base = `http://127.0.0.1:${port}`
const upstream = createServer(async (req, res) => {
  providerCalls.push(req.url)
  res.setHeader('Content-Type', 'application/json')
  if (req.url.includes('chat/completions')) {
    res.statusCode = 500; res.end(JSON.stringify({ error: 'Unexpected model call in owner-only chat' }))
  } else res.end(JSON.stringify({ Code: 0, Data: { Items: [1, 2, 3].map(i => ({
    Title: `受控秋日阅读${i}`, ContentText: '隔离HTTP协议测试内容，非真实知乎结果',
    Url: `https://www.zhihu.com/question/${97100 + i}`, AuthorityLevel: 1, VoteUpCount: 3,
  })) } }))
})
upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening')
const dbPath = join(out, `a5-development-autonomy-browser-${Date.now()}.sqlite`)
const testEarly = process.env.A13_TEST_EARLY !== '0'
const env = { ...process.env, NODE_ENV: 'development', APP_IDENTITY_PROVIDER: 'development',
  APP_DATABASE_MODE: 'encounter-v14', AUTONOMY_TEST_EARLY_RETURN: testEarly ? '1' : '0',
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
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30000) })
  return { status: response.status, body: await response.json(), headers: response.headers }
}
try {
  server = spawn(process.execPath, [join(root, 'node_modules/next/dist/bin/next'), 'dev', '--webpack', '--hostname', '127.0.0.1', '--port', String(port)],
    { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  for (const stream of [server.stdout, server.stderr]) stream.on('data', buffer => appendFileSync(log, buffer))
  let ready = false
  for (let n = 0; n < 150; n++) {
    if (server.exitCode !== null) throw Error('Candidate Next exited')
    try { if ((await fetch(base + '/api/health', { signal: AbortSignal.timeout(1500) })).ok) { ready = true; break } } catch { /* Bounded startup probe. */ }
    await delay(400)
  }
  assert.ok(ready, 'Next HTTP ready')
  const { insertDog } = await import('../../tests/helpers/mailbox-fixtures.mjs')
  async function account(id) {
    const login = await api('/api/auth/development', null, {})
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    db ??= new DatabaseSync(dbPath)
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
    const token = cookie.slice(cookie.indexOf('=') + 1)
    const { createHash } = await import('node:crypto')
    const owner = db.prepare('SELECT owner_id FROM owner_session WHERE token_hash=?').get(createHash('sha256').update(token).digest('hex')).owner_id
    insertDog(db, id, owner)
    db.prepare('UPDATE dog SET name=? WHERE id=?').run(id === 'a13-user' ? '小叶' : '青椒', id)
    return { id, cookie }
  }
  const a = await account('a13-user'), b = await account('a13-peer')
  const caps = await api('/api/trips/capabilities', a.cookie)
  check('v13 exposes autonomous trip capability', caps.status === 200 && caps.body.autonomy === true)
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE ?? (() => { throw Error('Set PLAYWRIGHT_MODULE') })()).href)
  browser = await chromium.launch({ headless: true, channel: 'chrome' })
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, reducedMotion: 'reduce' })
  const [name, value] = a.cookie.split('=')
  await context.addCookies([{ name, value, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax' }])
  const page = await context.newPage()
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.goto(base + '/home')
  const paw = page.getByRole('button', { name: '出去看看', exact: true })
  await paw.waitFor({ state: 'visible' })
  await page.getByRole('link', { name: '查看旅途：在家', exact: true }).waitFor({ state: 'visible' })
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => button.textContent.includes('出去看看') && !button.disabled))
  for (const width of [320, 375, 1440]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 812 })
    await page.screenshot({ path: join(out, `home-static-${width}.png`), fullPage: true, animations: 'disabled' })
    check(`home fits ${width}px`, await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
  }
  await page.setViewportSize({ width: 375, height: 812 })
  const pawBox = await paw.boundingBox()
  check('paw touch target at least 44px', pawBox.width >= 44 && pawBox.height >= 44)
  await paw.click()
  await page.waitForURL('**/trip')
  const trips = await api(`/api/dogs/${a.id}/trips`, a.cookie)
  const trip = trips.body.trips[0]
  check('paw starts one real running trip', trip.status === 'running' && trips.body.trips.length === 1)
  const prepared = await api(`/api/trips/${trip.id}/advance`, a.cookie, {})
  check('prepared results cannot return before 30 minutes', prepared.status === 200 && prepared.body.trip.status === 'running')
  check('no premature automatic message', db.prepare('SELECT COUNT(*) n FROM message WHERE trip_id=?').get(trip.id).n === 0)
  const finds = await api(`/api/trips/${trip.id}/finds`, a.cookie)
  check('running trip results remain private', finds.status === 404 || (finds.status === 200 && finds.body.finds?.length === 0))
  const arbitrary = await api(`/api/trips/${trip.id}/finish`, a.cookie, { status: 'done' })
  check('caller cannot manually confirm done', arbitrary.status === 409)
  const concurrent = await api(`/api/dogs/${a.id}/trips`, a.cookie, { trigger: 'auto', requestId: randomUUID() })
  check('one active trip per dog across separate intents', concurrent.status === 409)
  await page.reload()
  await page.getByRole('region', { name: '在途等待', exact: true }).waitFor({ state: 'visible' })
  await page.waitForFunction(() => [...document.images].every(image => image.complete))
  check('reloaded waiting page shows the actual running phase rather than initial loading', true)
  const timer = page.getByRole('timer', { name: '归来倒计时', exact: true })
  const digits = timer.locator('strong')
  await digits.waitFor()
  await page.waitForFunction(() => /^\d+:\d{2}$/.test(document.querySelector('[role="timer"] strong')?.textContent ?? ''))
  const numericSeconds = text => text.split(':').reduce((total, part) => total * 60 + Number(part), 0)
  const firstDigits = numericSeconds(await digits.innerText())
  await page.waitForFunction(previous => {
    const text = document.querySelector('[role="timer"] strong')?.textContent
    return text && text.split(':').reduce((total, part) => total * 60 + Number(part), 0) < previous
  }, firstDigits)
  check('real countdown ticks down without resetting the trip', numericSeconds(await digits.innerText()) < firstDigits)
  check('timer displays numbers only inside the image frame', await timer.innerText().then(text => /^\d+:\d{2}$/.test(text.trim())) &&
    await timer.evaluate(element => element.parentElement.contains(document.querySelector('img[alt="旅途场景"]'))))
  const imageBox = await page.getByAltText('旅途场景', { exact: true }).boundingBox()
  const timerBox = await timer.boundingBox(), waitingBox = await page.getByRole('region', { name: '在途等待', exact: true }).boundingBox()
  check('countdown is centered below image and waiting text follows the shared frame', timerBox.y >= imageBox.y + imageBox.height - 1 &&
    waitingBox.y > timerBox.y + timerBox.height && Math.abs(timerBox.x + timerBox.width / 2 - (imageBox.x + imageBox.width / 2)) < 2)
  const beforeClockSkew = numericSeconds(await digits.innerText())
  const synchronization = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/timing'))
  await page.evaluate(() => { Date.now = () => 4102444800000; window.dispatchEvent(new Event('focus')) })
  await synchronization
  check('server synchronization ignores an incorrect browser wall clock', numericSeconds(await digits.innerText()) <= beforeClockSkew + 1 && numericSeconds(await digits.innerText()) >= beforeClockSkew - 10)
  await page.reload()
  await page.getByRole('timer', { name: '归来倒计时', exact: true }).locator('strong').waitFor()
  await page.waitForFunction(() => /^\d+:\d{2}$/.test(document.querySelector('[role="timer"] strong')?.textContent ?? ''))
  check('refresh reads remaining server time rather than restarting thirty minutes', numericSeconds(await page.getByRole('timer').locator('strong').innerText()) <= firstDigits)
  await page.screenshot({ path: join(out, 'waiting-static-375.png'), fullPage: true, animations: 'disabled' })
  const saved = await api('/api/chat', a.cookie, { dogId: a.id, text: '今天想坐一会儿。', clientMessageId: randomUUID() })
  check('formal owner message saved', saved.status === 200 && typeof saved.body.id === 'string')
  const reply = await api('/api/chat/reply', a.cookie, { dogId: a.id, chatId: saved.body.id })
  check('retired reply endpoint cannot generate content', reply.status === 404)
  const replay = await api('/api/chat', a.cookie, { dogId: a.id, text: '今天想坐一会儿。', clientMessageId: db.prepare('SELECT client_message_id FROM chat_message WHERE id=?').get(saved.body.id).client_message_id })
  check('owner message retry returns the same saved receipt', replay.status === 200 && replay.body.id === saved.body.id)
  const history = await api(`/api/chat?dogId=${a.id}`, a.cookie)
  check('history reads only owner words after refresh', history.status === 200 && history.body.messages[0].text === '今天想坐一会儿。' && !('reply' in history.body.messages[0]) && !('modelConfigured' in history.body))
  const denied = await api(`/api/chat?dogId=${a.id}`, b.cookie)
  check('peer cannot read private chat', denied.status === 404)
  await page.goto(base + '/home')
  await page.getByRole('button', { name: '聊聊', exact: true }).click()
  await page.getByLabel('想说什么……', { exact: true }).fill('从正式页面和你说句话。')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await page.getByText('消息已保存。', { exact: true }).waitFor()
  check('formal chat component sends and displays actual persisted owner words', await page.getByText('从正式页面和你说句话。', { exact: false }).isVisible())
  await page.reload()
  await page.getByRole('button', { name: '聊聊', exact: true }).click()
  await page.getByText('从正式页面和你说句话。', { exact: false }).waitFor()
  check('chat component refresh restores persisted conversation', true)
  const chat = page.getByRole('region', { name: '聊聊', exact: true })
  check('chat interface has no generated reply or model controls', !/AI|模型|等待回复|重试.*回复/.test(await chat.innerText()))
  check('chat never calls a model provider', providerCalls.every(path => !path.includes('chat/completions')))
  const early = await api(`/api/trips/${trip.id}/early-return`, a.cookie, {})
  if (testEarly) {
    check('isolated test early return uses persisted discovery and original trip', early.status === 200 && early.body.trip.id === trip.id && early.body.trip.status === 'done')
    const duplicate = await api(`/api/trips/${trip.id}/early-return`, a.cookie, {})
    check('early return replay never duplicates automatic Message', duplicate.status === 200 && db.prepare('SELECT COUNT(*) n FROM message WHERE trip_id=?').get(trip.id).n === 1)
    const disabled = await api('/api/trips/plan', a.cookie, { enabled: false })
    check('owner can disable autonomous plan', disabled.status === 200 && disabled.body.enabled === false)
    const manual = await api(`/api/dogs/${a.id}/trips`, a.cookie, { trigger: 'auto', requestId: randomUUID() })
    check('completed trip permits another immediate manual trip without six hours', manual.status === 200 && manual.body.trip.status === 'running')
    const met = db.prepare('SELECT * FROM trip_encounter WHERE trip_id=?').get(trip.id)
    check('actual running trip selected the only other owner through natural encounter', met?.outcome === 'met' && met.peer_dog_id === b.id)
    const firstExchange = db.prepare('SELECT * FROM exchange WHERE from_dog=? AND to_dog=?').get(a.id, b.id)
    check('encounter creates a real relation and sealed outgoing greeting', firstExchange?.kind === 'greeting' && firstExchange.delivered_at === null && db.prepare('SELECT count(*) n FROM relation').get().n === 1)
    check('owner invitations remain disabled', db.prepare('SELECT count(*) n FROM invitation').get().n === 0)
    const bStart = await api(`/api/dogs/${b.id}/trips`, b.cookie, {trigger:'auto', requestId:randomUUID()})
    check('recipient departure delivers the natural greeting', bStart.status === 200 && db.prepare('SELECT delivered_at FROM exchange WHERE id=?').get(firstExchange.id).delivered_at !== null)
    const bFinish = await api(`/api/trips/${bStart.body.trip.id}/early-return`, b.cookie, {})
    check('second owner journey independently meets first owner without a forged incoming record', bFinish.status === 200 && db.prepare('SELECT peer_dog_id FROM trip_encounter WHERE trip_id=?').get(bStart.body.trip.id).peer_dog_id === a.id)
    const peerContext = await browser.newContext({viewport:{width:390,height:844}, reducedMotion:'reduce'})
    const [bn,bv] = b.cookie.split('=')
    await peerContext.addCookies([{name:bn,value:bv,domain:'127.0.0.1',path:'/',httpOnly:true,sameSite:'Lax'}])
    const peerPage = await peerContext.newPage()
    peerPage.on('pageerror', error => pageErrors.push(error.message))
    await peerPage.goto(base + '/mailbox')
    await peerPage.getByRole('button',{name:'朋友来信',exact:true}).click()
    await peerPage.getByRole('button',{name:'拆开看看',exact:true}).first().click()
    await peerPage.getByRole('button',{name:'留个回应',exact:true}).click()
    const responsePanel=peerPage.getByRole('region',{name:'回应',exact:true})
    await responsePanel.getByRole('textbox').fill('在手机上收到你的招呼了。')
    const replySaved = peerPage.waitForResponse(response => new URL(response.url()).pathname === '/api/replies' && response.request().method() === 'POST')
    await responsePanel.getByRole('button',{name:'回一句',exact:true}).click()
    assert.equal((await replySaved).status(),200)
    check('second browser owner replies to naturally delivered exchange', db.prepare('SELECT text FROM reply WHERE exchange_id=?').get(firstExchange.id)?.text === '在手机上收到你的招呼了。')
    await peerPage.reload()
    await peerPage.getByRole('button',{name:'朋友来信',exact:true}).click()
    await peerPage.getByRole('button',{name:'拆开看看',exact:true}).first().click()
    await peerPage.getByText('在手机上收到你的招呼了。',{exact:true}).waitFor()
    check('reply persists after recipient browser reload',true)
    await peerPage.screenshot({path:join(out,'natural-encounter-reply-390.png'),fullPage:true,animations:'disabled'})
    check('cross-owner private trip remains forbidden', (await api(`/api/trips/${trip.id}`,b.cookie)).status===404)
    await peerContext.close()
    // Close every browser page before processing a fresh task with the actual CLI.
    await browser.close(); browser = null
    const worker = spawn(process.execPath, ['scripts/autonomy/worker.mjs', '--once'], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let workerOutput = ''
    worker.stdout.on('data', data => { workerOutput += data })
    worker.stderr.on('data', data => { workerOutput += data })
    const [workerCode] = await once(worker, 'exit')
    writeFileSync(join(out, 'worker-once.log'), workerOutput)
    check('browserless actual worker prepares explicitly manual trip with auto plan disabled', workerCode === 0 &&
      db.prepare('SELECT COUNT(*) n FROM find WHERE trip_id=?').get(manual.body.trip.id).n >= 1 &&
      db.prepare('SELECT status FROM trip WHERE id=?').get(manual.body.trip.id).status === 'running')
  } else check('early return is refused when isolated permission is off', early.status === 404)
  if (testEarly) check('every matched trip keeps a single durable receipt', db.prepare('SELECT count(*) n FROM trip_encounter').get().n >= 2)
  check('browser has no page error', pageErrors.length === 0)
  writeFileSync(join(out, 'result.json'), JSON.stringify({ passed: true, checks, pageErrors, providerCalls,
    scope: 'Actual Next HTTP and desktop Chromium; explicit isolated development identities and controlled HTTP providers. Not a physical phone, real OAuth, or real 30-minute observation.' }, null, 2))
  console.log(JSON.stringify({ passed: checks.length, output: out }))
} catch (error) {
  writeFileSync(join(out, 'result.json'), JSON.stringify({ passed: false, checks, pageErrors, error: String(error) }, null, 2))
  throw error
} finally {
  await browser?.close()
  db?.close()
  if (server && server.exitCode === null) {
    if (process.platform === 'win32') { try { execFileSync('taskkill', ['/PID', String(server.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }) } catch { /* Own process already stopped. */ } }
    else server.kill('SIGTERM')
  }
  writeFileSync(join(root, 'next-env.d.ts'), nextEnv)
  upstream.closeAllConnections(); upstream.close()
}
