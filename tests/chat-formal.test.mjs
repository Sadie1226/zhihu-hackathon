import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers'
import { setTimeout as delay } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { createServer } from 'node:http'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import { a4Migrations } from '../lib/db/migrations-a4.ts'
import { CHAT_REPLY_SQL } from '../lib/messages/chat-schema.ts'
import { createChatHandlers } from '../lib/messages/chat-http.ts'
import { configuredChatModel } from '../lib/messages/chat-model.ts'
import { revokeSession } from '../lib/auth/session.ts'
import { writeChatOnce } from '../lib/chat/server-store.ts'

function fixture(t, model = { name: 'controlled-test-model', generate: async () => '今天也很高兴坐在你旁边。' }) {
  const { db, path } = mailboxDatabase(t, a4Migrations)
  db.exec(CHAT_REPLY_SQL)
  const owner = ownedDog(db, 'chat_owner'), other = ownedDog(db, 'chat_other')
  return { db, path, owner, other, handlers: createChatHandlers(db, { model }) }
}
function request(actor, data, route = '/api/chat') {
  return new Request('http://local.test' + route, { method: data === undefined ? 'GET' : 'POST',
    headers: { cookie: actor.cookie, 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) })
}
const payload = owner => ({ dogId: owner.id, text: '今天想和你坐一会儿。', clientMessageId: 'intent_one' })
async function save(f) {
  const result = await f.handlers.save(request(f.owner, payload(f.owner)))
  assert.equal(result.status, 200)
  return result.json()
}
async function reply(f, id, actor = f.owner) {
  return f.handlers.reply(request(actor, { dogId: f.owner.id, chatId: id }, '/api/chat/reply'))
}

test('formal chat saves exact four-key receipt, replays lost response, conflicts altered original', async t => {
  const f = fixture(t), first = await save(f)
  assert.deepEqual(Object.keys(first).sort(), ['createdAt', 'dogId', 'id', 'text'])
  assert.deepEqual(await (await f.handlers.save(request(f.owner, payload(f.owner)))).json(), first)
  assert.equal((await f.handlers.save(request(f.owner, { ...payload(f.owner), text: '改过的原文' }))).status, 409)
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_message').get().n, 1)
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_reply').get().n, 0, 'saving never pretends AI replied')
})
test('formal chat generates once, persists reply and reads back on another connection', async t => {
  let calls = 0
  const f = fixture(t, { name: 'test-provider', generate: async input => { calls++; assert.equal(input.history.at(-1).content, payload(f.owner).text); return '在呢。' } })
  const saved = await save(f)
  const generated = await (await reply(f, saved.id)).json()
  assert.equal(generated.reply.status, 'done'); assert.equal(generated.reply.text, '在呢。')
  assert.deepEqual(await (await reply(f, saved.id)).json(), generated); assert.equal(calls, 1)
  const reopened = new DatabaseSync(f.path)
  try {
    const history = await createChatHandlers(reopened, { model: null }).history(request(f.owner, undefined, `/api/chat?dogId=${f.owner.id}`))
    assert.equal(history.status, 200)
    const body = await history.json(); assert.equal(body.messages[0].reply.text, '在呢。'); assert.equal(body.modelConfigured, false)
  } finally { reopened.close() }
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_message').get().n, 1)
})
test('formal chat failed model retries generation only, preserving owner row and original key', async t => {
  let calls = 0
  const f = fixture(t, { name: 'controlled', generate: async () => { if (++calls === 1) throw new Error('upstream'); return '我听到了。' } })
  const saved = await save(f)
  const failed = await (await reply(f, saved.id)).json(); assert.equal(failed.reply.status, 'failed')
  assert.equal(failed.reply.retriable, true)
  assert.equal((await (await reply(f, saved.id)).json()).reply.status, 'done')
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_message').get().n, 1)
  assert.equal(f.db.prepare('SELECT attempts FROM chat_reply').get().attempts, 2)
})
test('formal chat unconfigured model reports unavailable while keeping saved messages', async t => {
  const f = fixture(t, null), saved = await save(f)
  const generated = await (await reply(f, saved.id)).json()
  assert.equal(generated.reply.status, 'unavailable'); assert.equal(generated.reply.text, null)
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_reply').get().n, 0)
})
test('formal chat concurrent reply calls share durable lease and only persist one result', async t => {
  let release, calls = 0
  const gate = new Promise(resolve => { release = resolve })
  const f = fixture(t, { name: 'controlled', generate: async () => { calls++; await gate; return '慢慢来。' } })
  const saved = await save(f), running = reply(f, saved.id)
  // The provider itself signals that the persisted claim has crossed the transaction boundary.
  while (calls === 0) await new Promise(resolve => setImmediate(resolve))
  const duplicate = await (await reply(f, saved.id)).json()
  assert.equal(duplicate.reply.status, 'pending'); assert.equal(calls, 1)
  release(); assert.equal((await (await running).json()).reply.status, 'done')
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_reply').get().n, 1)
})
test('formal chat revalidates original token after model network, refuses revoked replay and cross-owner history', async t => {
  const f = fixture(t, { name: 'controlled', generate: async () => { revokeSession(request(f.owner, {}), f.db); return '不应保存' } })
  const saved = await save(f)
  assert.equal((await reply(f, saved.id, f.other)).status, 404)
  assert.equal((await f.handlers.history(request(f.other, undefined, `/api/chat?dogId=${f.owner.id}`))).status, 404)
  assert.equal((await reply(f, saved.id)).status, 404)
  assert.equal(f.db.prepare('SELECT reply_text FROM chat_reply').get().reply_text, null)
  assert.equal((await f.handlers.save(request(f.owner, payload(f.owner)))).status, 404)
})
test('formal chat revalidates after request body and before durable owner-message insert', async t => {
  const f = fixture(t)
  const original = request(f.owner, payload(f.owner)), getReader = original.body.getReader.bind(original.body)
  const originalRead = getReader()
  Object.defineProperty(original, 'body', { value: { getReader() { return {
    async read() { const result = await originalRead.read(); if (!result.done) revokeSession(request(f.owner, {}), f.db); return result },
    releaseLock() { originalRead.releaseLock() }, cancel() { return originalRead.cancel() },
  } } } })
  assert.equal((await f.handlers.save(original)).status, 404)
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_message').get().n, 0)
})
test('formal chat strict request rejects duplicates, unknown fields, cross-origin and oversized body', async t => {
  const f = fixture(t)
  const raw = `{"dogId":"${f.owner.id}","text":"一","text":"二","clientMessageId":"same"}`
  for (const requestValue of [
    new Request('http://local.test/api/chat', { method: 'POST', headers: { cookie: f.owner.cookie, 'Content-Type': 'application/json' }, body: raw }),
    request(f.owner, { ...payload(f.owner), extra: 1 }),
    new Request('http://local.test/api/chat', { method: 'POST', headers: { cookie: f.owner.cookie, origin: 'http://evil.test', 'Content-Type': 'application/json' }, body: JSON.stringify(payload(f.owner)) }),
    request(f.owner, { ...payload(f.owner), text: 'x'.repeat(17000) }),
  ]) assert.equal((await f.handlers.save(requestValue)).status, 409)
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_message').get().n, 0)
})
test('formal chat final commit failure cannot confirm owner message', t => {
  const f = fixture(t)
  const proxy = new Proxy(f.db, { get(target, property) {
    if (property === 'exec') return sql => { if (sql === 'COMMIT') throw new Error('injected commit'); return target.exec(sql) }
    const value = Reflect.get(target, property, target); return typeof value === 'function' ? value.bind(target) : value
  } })
  const result = writeChatOnce(proxy, { ownerId: f.owner.sessionId, ...payload(f.owner) }, () => true)
  assert.equal(result.kind, 'failed'); assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_message').get().n, 0)
})
test('formal chat model output respects latest blocked topics and bounds retries', async t => {
  const f = fixture(t, { name: 'controlled', generate: async () => { f.db.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run('["蜘蛛"]', f.owner.id); return '我们聊蜘蛛吧。' } })
  const saved = await save(f)
  for (let index = 0; index < 6; index++) assert.equal((await (await reply(f, saved.id)).json()).reply.status, 'failed')
  const row = f.db.prepare('SELECT * FROM chat_reply').get()
  assert.equal(row.attempts, 5); assert.equal(row.reply_text, null)
})
test('formal chat history keyset retains all pages and rejects another owners cursor', async t => {
  const f = fixture(t)
  for (let index = 0; index < 44; index++) {
    const res = await f.handlers.save(request(f.owner, { ...payload(f.owner), clientMessageId: 'item_' + index }))
    assert.equal(res.status, 200)
  }
  const first = await (await f.handlers.history(request(f.owner, undefined, `/api/chat?dogId=${f.owner.id}`))).json()
  assert.equal(first.messages.length, 40); assert.ok(first.nextBefore)
  const second = await (await f.handlers.history(request(f.owner, undefined, `/api/chat?dogId=${f.owner.id}&before=${first.nextBefore}`))).json()
  assert.equal(second.messages.length, 4); assert.equal(second.nextBefore, null)
  assert.equal(new Set([...first.messages, ...second.messages].map(row => row.id)).size, 44)
})
test('formal chat model requires explicit configuration and refuses unsafe production endpoints', () => {
  assert.equal(configuredChatModel({}), null)
  assert.throws(() => configuredChatModel({ NODE_ENV: 'production', CHAT_MODEL_BASE_URL: 'http://localhost/v1', CHAT_MODEL_API_KEY: 'test-only', CHAT_MODEL_NAME: 'test' }))
  assert.equal(configuredChatModel({ NODE_ENV: 'development', CHAT_MODEL_BASE_URL: 'http://localhost/v1', CHAT_MODEL_API_KEY: 'test-only', CHAT_MODEL_NAME: 'test' }).name, 'test')
})

test('formal chat generation COMMIT failure never confirms reply and lease recovery preserves the owner message', async t => {
  const f = fixture(t), saved = await save(f)
  let commits = 0
  const proxy = new Proxy(f.db, { get(target, property) {
    if (property === 'exec') return sql => { if (sql === 'COMMIT' && ++commits === 2) throw new Error('final reply commit fault'); return target.exec(sql) }
    const value = Reflect.get(target, property, target); return typeof value === 'function' ? value.bind(target) : value
  } })
  const faulted = createChatHandlers(proxy, { model: { name: 'controlled', generate: async () => '不能提前确认' } })
  assert.equal((await faulted.reply(request(f.owner, { dogId: f.owner.id, chatId: saved.id }, '/api/chat/reply'))).status, 503)
  assert.equal(f.db.prepare('SELECT status FROM chat_reply').get().status, 'pending')
  assert.equal(f.db.prepare('SELECT reply_text FROM chat_reply').get().reply_text, null)
  f.db.prepare('UPDATE chat_reply SET lease_until=0').run() // Explicit expired-lease fault, not a business-clock bypass.
  assert.equal((await (await reply(f, saved.id)).json()).reply.status, 'done')
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_message').get().n, 1)
})

test('formal chat expired claimant cannot overwrite a newer confirmed response', async t => {
  let release, calls = 0
  const gate = new Promise(resolve => { release = resolve })
  const f = fixture(t, { name: 'controlled', generate: async () => { if (++calls === 1) { await gate; return '旧回包' } return '新确认' } })
  const saved = await save(f), old = reply(f, saved.id)
  while (!calls) await new Promise(resolve => setImmediate(resolve))
  f.db.prepare('UPDATE chat_reply SET lease_until=0').run()
  assert.equal((await (await reply(f, saved.id)).json()).reply.text, '新确认')
  release(); assert.equal((await (await old).json()).reply.text, '新确认')
  assert.equal(f.db.prepare('SELECT attempts FROM chat_reply').get().attempts, 2)
})

for (const action of ['save', 'reply-final']) test(`formal chat ${action} checks original session after a real SQLite lock wait`, async t => {
  const f = fixture(t), saved = action === 'reply-final' ? await save(f) : null
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    (async () => {
      const { DatabaseSync } = await import('node:sqlite');
      const { createChatHandlers } = await import(workerData.root + 'lib/messages/chat-http.ts');
      const db = new DatabaseSync(workerData.path); db.exec('PRAGMA foreign_keys=ON;PRAGMA busy_timeout=5000');
      let count=0;
      const proxy = new Proxy(db, { get(target, key) { if(key==='exec') return sql => {
        if(sql==='BEGIN IMMEDIATE') parentPort.postMessage('locking:'+(++count)); return target.exec(sql)
      }; const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value }});
      const handlers=createChatHandlers(proxy,{model:{name:'controlled',generate:async()=>{
        parentPort.postMessage('generating');await new Promise(r=>parentPort.once('message',r));return '不应写入'
      }}});
      parentPort.postMessage('ready'); await new Promise(r=>parentPort.once('message',r));
      const req=new Request('http://local.test/api/chat',{method:'POST',headers:{cookie:workerData.cookie,'Content-Type':'application/json'},
        body:JSON.stringify(workerData.action==='save'?workerData.payload:{dogId:workerData.payload.dogId,chatId:workerData.chatId})});
      const result=await (workerData.action==='save'?handlers.save(req):handlers.reply(req));
      parentPort.postMessage({status:result.status});db.close();
    })().catch(error=>{parentPort.postMessage({error:error.message});process.exitCode=1})`, {
    eval: true, workerData: { path: f.path, root: pathToFileURL(process.cwd() + '/').href, action, cookie: f.owner.cookie, payload: payload(f.owner), chatId: saved?.id },
  })
  t.after(() => worker.terminate())
  assert.equal((await once(worker, 'message'))[0], 'ready')
  if (action === 'reply-final') {
    const claimed = once(worker, 'message'); worker.postMessage('go'); assert.equal((await claimed)[0], 'locking:1')
    assert.equal((await once(worker, 'message'))[0], 'generating')
  }
  f.db.exec('BEGIN IMMEDIATE')
  f.db.prepare('UPDATE owner_session SET revoked_at=MAX(created_at,?) WHERE owner_id=?').run(Date.now(), f.owner.sessionId)
  const locking = once(worker, 'message'); worker.postMessage('go'); assert.equal((await locking)[0], action === 'save' ? 'locking:1' : 'locking:2')
  let finished = false
  const result = once(worker, 'message').then(([value]) => { finished = true; return value })
  await delay(100); assert.equal(finished, false, 'must actually wait for the other SQLite connection')
  f.db.exec('COMMIT'); assert.deepEqual(await result, { status: 404 })
  await once(worker, 'exit')
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_message').get().n, action === 'save' ? 0 : 1)
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_reply WHERE reply_text IS NOT NULL').get().n, 0)
})

test('formal chat configured provider crosses actual HTTP, keeps failed generation separate and persists retry', async t => {
  let calls = 0, sent
  const server = createServer(async (request, response) => {
    assert.equal(request.url, '/v1/chat/completions')
    assert.equal(request.headers.authorization, 'Bearer test-only-secret')
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    sent = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    calls++
    response.writeHead(calls === 1 ? 429 : 200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(calls === 1 ? { error: 'limited' } : { choices: [{ message: { content: '我在听。' } }] }))
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  try {
    const model = configuredChatModel({ NODE_ENV: 'development', CHAT_MODEL_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      CHAT_MODEL_API_KEY: 'test-only-secret', CHAT_MODEL_NAME: 'controlled-http' })
    const f = fixture(t, model), saved = await save(f)
    assert.equal((await (await reply(f, saved.id)).json()).reply.status, 'failed')
    const generated = await (await reply(f, saved.id)).json()
    assert.equal(generated.reply.text, '我在听。'); assert.equal(generated.reply.model, 'controlled-http')
    assert.equal(sent.messages.at(-1).content, payload(f.owner).text); assert.equal(sent.messages[0].role, 'system')
    assert.equal(sent.stream, false); assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_message').get().n, 1)
    assert.equal(calls, 2)
  } finally { server.close(); await once(server, 'close') }
})
