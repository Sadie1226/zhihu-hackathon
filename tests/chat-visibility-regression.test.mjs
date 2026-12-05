import assert from 'node:assert/strict'
import test from 'node:test'
import { mailboxDatabase, ownedDog } from '../tests/helpers/mailbox-fixtures.mjs'
import { a4Migrations } from '../lib/db/migrations-a4.ts'
import { CHAT_REPLY_SQL } from '../lib/messages/chat-schema.ts'
import { createChatHandlers } from '../lib/messages/chat-http.ts'

function fixture(t) {
  const { db } = mailboxDatabase(t, a4Migrations)
  db.exec(CHAT_REPLY_SQL)
  const owner = ownedDog(db, 'review_owner')
  const handlers = createChatHandlers(db, { model: { name: 'local-synthetic', generate: async () => '今天看到蜘蛛的故事。' } })
  return { db, owner, handlers }
}
function request(actor, data, route = '/api/chat') {
  return new Request('http://local.test' + route, { method: data === undefined ? 'GET' : 'POST',
    headers: { cookie: actor.cookie, 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) })
}
async function save(f) {
  const response = await f.handlers.save(request(f.owner, { dogId: f.owner.id, text: '说个故事', clientMessageId: 'review_one' }))
  assert.equal(response.status, 200)
  return response.json()
}

test('review regression: an already saved AI reply must be hidden after the owner blocks its topic', async t => {
  const f = fixture(t), saved = await save(f)
  const body = { dogId: f.owner.id, chatId: saved.id }
  const first = await (await f.handlers.reply(request(f.owner, body, '/api/chat/reply'))).json()
  assert.equal(first.reply.status, 'done')
  f.db.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run('["蜘蛛"]', f.owner.id)
  const history = await (await f.handlers.history(request(f.owner, undefined, `/api/chat?dogId=${f.owner.id}`))).json()
  const replay = await (await f.handlers.reply(request(f.owner, body, '/api/chat/reply'))).json()
  console.log(JSON.stringify({ observed: 'blocked-done-reply', history: history.messages[0].reply, replay: replay.reply }))
  assert.equal(history.messages[0].reply.text, null, 'history may not expose a newly blocked topic')
  assert.equal(replay.reply.text, null, 'replay may not expose a newly blocked topic')
  const captured = []
  const safe = createChatHandlers(f.db, { model: { name: 'synthetic-safe', generate: async input => {
    captured.push(...input.history.filter(message => message.role === 'assistant').map(message => message.content))
    return '我在这里。'
  } } })
  const second = await (await safe.save(request(f.owner, { dogId: f.owner.id, text: '今天想坐一会儿', clientMessageId: 'review_second' }))).json()
  const secondReply = await (await safe.reply(request(f.owner, { dogId: f.owner.id, chatId: second.id }, '/api/chat/reply'))).json()
  assert.equal(secondReply.reply.status, 'done')
  assert.equal(captured.some(text => text.includes('蜘蛛')), false, 'blocked old AI text may not enter another model call')
})

test('review regression: invalid model configuration must not make saved owner history unavailable', async t => {
  const f = fixture(t)
  await save(f)
  const names = ['CHAT_MODEL_BASE_URL', 'CHAT_MODEL_API_KEY', 'CHAT_MODEL_NAME']
  const previous = names.map(name => process.env[name])
  try {
    process.env.CHAT_MODEL_BASE_URL = 'not-a-url'
    process.env.CHAT_MODEL_API_KEY = 'synthetic-key'
    process.env.CHAT_MODEL_NAME = 'synthetic-model'
    const response = await createChatHandlers(f.db).history(request(f.owner, undefined, `/api/chat?dogId=${f.owner.id}`))
    console.log(JSON.stringify({ observed: 'invalid-model-config-history', status: response.status, body: await response.clone().json() }))
    assert.equal(response.status, 200, 'durable history must remain readable')
  } finally {
    names.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index] })
  }
})
