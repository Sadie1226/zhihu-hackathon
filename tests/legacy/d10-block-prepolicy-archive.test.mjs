/**
 * 【旧策略档案 · 不在当前产品门禁中运行】
 *
 * 这里保存的是**屏蔽策略变更前**的行为取证：拉黑之后，已送达的信收件方仍然
 * 读得到、点得开、回得了。
 *
 * 为什么单独放在 `tests/legacy/`：
 *   `npm test` 只跑 `tests/*.test.mjs`（顶层），本目录**不会被收进门禁**。
 *   新策略要求「屏蔽后不显示该伙伴的来信，也不能继续回应」，如果这条留在门禁里，
 *   A 的读取过滤一落地它就会变红 —— 那是**预期内的红**，不是缺陷，但会污染
 *   新实现的验收。A 的答复原话：
 *     「内部在途投递允许继续完成，但屏蔽后不能重新出现在读链/页面/提示中，
 *      也不能继续回应。不能把『内部继续投递』和『屏蔽后仍可读可回』混为同一条
 *      规则而全部反向改写。」
 *     「若另存旧测试为档案，须明确不在当前产品门禁中运行，不能要求新实现继续
 *      通过『旧信可读可回』的旧断言。」
 *
 * 所以这份文件的唯一用途是**记录旧行为曾经是什么**，供回看与对比。
 * 不要把它改绿、不要把它搬回门禁、不要在这里加新策略的断言。
 *
 * 手动运行（仅供回看，不是通过项）：
 *   NODE_OPTIONS= node --test tests/legacy/d10-block-prepolicy-archive.test.mjs
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTripService } from '../../lib/trips/service.ts'
import { readInbox, markExchangeRead } from '../../lib/mailbox/service.ts'
import { writeReply } from '../../lib/replies/idempotency.ts'
import { handleExchangeSend } from '../../lib/social/send-endpoint.ts'
import { mailboxDatabase, ownedDog } from '../helpers/mailbox-fixtures.mjs'

const MESSAGE = { kind: 'co_owner_message', message: '楼下的桂花开了，你那边闻得到吗' }

function blockPair(db, a = 'dog_a', b = 'dog_b', at = '2026-11-23T00:00:00Z') {
  const [lo, hi] = [a, b].sort()
  db.prepare(`INSERT INTO relation(id, dog_a, dog_b, first_met_at, last_met_at, met_count, is_blocked, blocked_at)
    VALUES (?, ?, ?, ?, ?, 1, 1, ?)`)
    .run(`${lo}__${hi}`, lo, hi, '2026-11-20T00:00:00Z', '2026-11-20T00:00:00Z', at)
}

async function send(db, cookie, body, key) {
  const response = await handleExchangeSend(
    new Request('http://localhost/api/exchanges', {
      method: 'POST', body: JSON.stringify(body),
      headers: { cookie, 'content-type': 'application/json', 'idempotency-key': key },
    }),
    () => db,
  )
  assert.equal(response.status, 200, `寄出应成功，实际 ${response.status}`)
  return (await response.json()).exchange
}

function tripOnce(db, dog, at) {
  const trips = createTripService(db, { now: () => new Date(at) })
  const trip = trips.create(dog.id, dog.sessionId, 'auto')
  return trips.start(trip.id, dog.sessionId).delivered.map((row) => row.id)
}

test('【旧策略档案】拉黑之后：已送达的信收件方仍然读得到、点得开、回得了', async (t) => {
  const { db } = mailboxDatabase(t)
  const sender = ownedDog(db, 'dog_a')
  const receiver = ownedDog(db, 'dog_b')

  const sent = await send(db, sender.cookie, { fromDog: 'dog_a', toDog: 'dog_b', kind: 'co_owner_message', payload: MESSAGE }, 'send-1')
  tripOnce(db, receiver, '2026-11-24T10:00:00Z')

  blockPair(db)

  // 读：收件箱里还在不在？（新策略下这里应当读不到 —— 这条断言的方向不再成立。）
  const inbox = readInbox(db, 'dog_b', receiver.sessionId, 'all').exchanges
  assert.deepEqual(inbox.map((row) => row.id), [sent.id], '拉黑后已送达的信仍然出现在收件箱')

  // 已读：能不能点开？（新策略下应当拒绝。）
  const read = markExchangeRead(db, sent.id, receiver.sessionId)
  assert.equal(read.id, sent.id, '拉黑后仍然可以点开')

  // 回应：能不能回？（新策略下应当拒绝。writeReply 自身不带 sessionId，
  // 归属守卫在 HTTP 层 app/(b)/api/replies/route.ts 的 sourceProblem。）
  const reply = writeReply(db, { source: { kind: 'exchange', id: sent.id }, text: '闻得到，风是从你那边来的', photoUrl: null })
  assert.equal(reply.reply.exchangeId, sent.id, '拉黑后仍然可以回应')

  // 寄件方那边看不看得到回音？（新策略下「已回应」状态也不应再显示。）
  const outbox = db.prepare('SELECT replied_at FROM exchange WHERE id = ?').get(sent.id)
  assert.ok(outbox.replied_at, '寄件方仍然看得到这条已有回音')
})
