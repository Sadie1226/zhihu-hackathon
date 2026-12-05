import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import { a4Migrations } from '../lib/db/migrations-a4.ts'
import { createChatHandlers } from '../lib/messages/chat-http.ts'
import { revokeSession } from '../lib/auth/session.ts'
import { writeChatOnce } from '../lib/chat/server-store.ts'

function fixture(t) {
  const { db, path } = mailboxDatabase(t, a4Migrations)
  const owner = ownedDog(db, 'chat_owner'), other = ownedDog(db, 'chat_other')
  return { db, path, owner, other, handlers: createChatHandlers(db) }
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

test('formal chat saves exact four-key receipt, replays lost response, conflicts altered original', async t => {
  const f = fixture(t), first = await save(f)
  assert.deepEqual(Object.keys(first).sort(), ['createdAt', 'dogId', 'id', 'text'])
  assert.deepEqual(await (await f.handlers.save(request(f.owner, payload(f.owner)))).json(), first)
  assert.equal((await f.handlers.save(request(f.owner, { ...payload(f.owner), text: '改过的原文' }))).status, 409)
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_message').get().n, 1)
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
test('owner-only chat history persists across reconnect and is independent of any reply table', async t => {
  const f=fixture(t), saved=await save(f)
  assert.equal(f.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='chat_reply'").get(),undefined)
  const reopened=new DatabaseSync(f.path)
  try {
    const response=await createChatHandlers(reopened).history(request(f.owner,undefined,`/api/chat?dogId=${f.owner.id}`))
    assert.equal(response.status,200)
    assert.deepEqual(await response.json(),{messages:[saved],nextBefore:null})
  }finally{reopened.close()}
})

test('owner-only history rejects another owner cursor, revoked replay and cross-origin reads',async t=>{
  const f=fixture(t), saved=await save(f)
  assert.equal((await f.handlers.history(request(f.other,undefined,`/api/chat?dogId=${f.owner.id}`))).status,404)
  assert.equal((await f.handlers.history(request(f.other,undefined,`/api/chat?dogId=${f.other.id}&before=${saved.id}`))).status,409)
  const cross=new Request(`http://local.test/api/chat?dogId=${f.owner.id}`,{headers:{cookie:f.owner.cookie,origin:'http://other.test'}})
  assert.equal((await f.handlers.history(cross)).status,409)
  revokeSession(request(f.owner,{}),f.db)
  assert.equal((await f.handlers.save(request(f.owner,payload(f.owner)))).status,404)
  assert.equal((await f.handlers.history(request(f.owner,undefined,`/api/chat?dogId=${f.owner.id}`))).status,404)
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_message').get().n,1)
})

test('owner save rechecks original token after a real SQLite write lock wait',async t=>{
  const f=fixture(t)
  const worker=new Worker(`
    const {parentPort,workerData}=require('node:worker_threads');
    (async()=>{
      const {DatabaseSync}=await import('node:sqlite');
      const {createChatHandlers}=await import(workerData.root+'lib/messages/chat-http.ts');
      const db=new DatabaseSync(workerData.path);db.exec('PRAGMA foreign_keys=ON;PRAGMA busy_timeout=5000');
      const proxy=new Proxy(db,{get(target,key){if(key==='exec')return sql=>{if(sql==='BEGIN IMMEDIATE')parentPort.postMessage('locking');return target.exec(sql)};const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value}});
      parentPort.postMessage('ready');await new Promise(r=>parentPort.once('message',r));
      const request=new Request('http://local.test/api/chat',{method:'POST',headers:{cookie:workerData.cookie,'Content-Type':'application/json'},body:JSON.stringify(workerData.payload)});
      const response=await createChatHandlers(proxy).save(request);parentPort.postMessage({status:response.status});db.close();
    })().catch(error=>{parentPort.postMessage({error:error.message});process.exitCode=1})`,
    {eval:true,workerData:{path:f.path,root:pathToFileURL(process.cwd()+'/').href,cookie:f.owner.cookie,payload:payload(f.owner)}})
  t.after(()=>worker.terminate())
  assert.equal((await once(worker,'message'))[0],'ready')
  f.db.exec('BEGIN IMMEDIATE')
  f.db.prepare('UPDATE owner_session SET revoked_at=MAX(created_at,?) WHERE owner_id=?').run(Date.now(),f.owner.sessionId)
  const locking=once(worker,'message');worker.postMessage('go');assert.equal((await locking)[0],'locking')
  let finished=false
  const result=once(worker,'message').then(([value])=>{finished=true;return value})
  await delay(100);assert.equal(finished,false,'must actually block on other connection')
  f.db.exec('COMMIT');assert.deepEqual(await result,{status:404})
  await once(worker,'exit')
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM chat_message').get().n,0)
})
