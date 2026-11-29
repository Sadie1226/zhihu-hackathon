/**
 * d10 社交权限与一致性回归 —— 只补 d7 / d9 / e6 没覆盖到的空档。
 *
 * 已经在别处验过、本文件**不重复**：
 *   · 串味（快照不含主人文本）：tests/d10-snapshot-leak.test.mjs
 *   · 拉黑之后不再互寄：tests/exchange-send.test.mjs「拉黑的一对不再互寄」
 *   · 收件人独占、已读 ≠ 已回：tests/e6-mailbox.test.mjs
 *   · 第三人读到别人的箱、替别人回：tests/d7-roundtrip.test.mjs、scripts/d9
 *
 * 这里补的是**「拉黑之后」这段没人验过的空档**：
 *   在途的信、已送达的信、寄件方的视角 —— 拉黑是只拦「下一次」，还是也拦「已经在路上的」？
 *
 * ⚠ 口径：`relation` 表注释只写了「匹配函数必须排除这一对，双向都排除」，没写已寄出的怎么处理。
 * 所以本文件断言的是**当前真实行为**，不是「应该怎样」。是否该收紧由 A 定性，
 * 这里不替产品决定，只把行为钉住 —— 将来谁改了这块，用例会红，改动必须是有意的。
 *
 * ═══════════════════════════════════════════════════════════════════
 * 【2026-11-29 策略变更 · 必读】
 *
 * 用户已批准**真实可操作屏蔽**（`DECISIONS.md` 11-29 条、A 的补漏请求）：
 *   屏蔽后不再显示该伙伴的来信、礼物、等待提示、回应正文/照片、手账与未读计数，
 *   并阻止新相遇、新互寄、新回应。**历史行不删、不改原正文/时间。**
 *
 * 于是本文件里标了 `【旧策略取证】` 的两条，**断言的是变更前的行为**：
 *   · 在途的信照样投递
 *   · 已送达的信仍可读、可点开、可回
 *
 * 这两条**不是新策略的通过项**。新策略落地后，它们要按新规则**反向改写**
 * （应拒 / 应隐藏），不是删掉——删掉就丢了「旧行为曾经是什么」的记录。
 * A 已明确：旧测试只证明旧行为，不能作为新屏蔽策略通过门禁（见 D 请求
 * 「D旧测试对此只证明旧行为」）。
 *
 * 届时做法：保留本文件作为旧策略档案（可移到 `tests/legacy/` 或改名带 `legacy`），
 * 另外新增新策略用例，不要在同一文件里把断言方向原地翻转 —— 那样两份证据都看不清。
 * ═══════════════════════════════════════════════════════════════════
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTripService } from '../lib/trips/service.ts'
import { readInbox, markExchangeRead } from '../lib/mailbox/service.ts'
import { writeReply } from '../lib/replies/idempotency.ts'
import { handleExchangeSend } from '../lib/social/send-endpoint.ts'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'

const GIFT = {
  kind: 'gift', giftName: '一小卷灰蓝色的毛线', note: '天气要冷了',
  imagePath: null, sourceFindId: null, sourceMode: null,
}
const MESSAGE = { kind: 'co_owner_message', message: '楼下的桂花开了，你那边闻得到吗' }

/** 把一对狗设成互相拉黑。表里一对只存一行（dog_a < dog_b），store 按无序对查两个方向。 */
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

/** 让收件狗出一趟门，返回这一趟投递出去的 exchange id。 */
function tripOnce(db, dog, at) {
  const trips = createTripService(db, { now: () => new Date(at) })
  const trip = trips.create(dog.id, dog.sessionId, 'auto')
  return trips.start(trip.id, dog.sessionId).delivered.map((row) => row.id)
}

/** 服务层对「不是你的」一律抛 TripError('NOT_FOUND')，文案固定「这条记录不在这里」。 */
function notFound(error) {
  assert.equal(error.code, 'NOT_FOUND', `应抛 NOT_FOUND，实际 ${error.code}: ${error.message}`)
  return true
}

test('【旧策略取证】拉黑发生在路上之后：在途的信照样投递（非新策略通过项）', async (t) => {
  const { db } = mailboxDatabase(t)
  const sender = ownedDog(db, 'dog_a')
  const receiver = ownedDog(db, 'dog_b')

  // 先寄出，此时还没到（收件狗一趟都没出过门 → 应在它的第 1 趟到）。
  const sent = await send(db, sender.cookie, { fromDog: 'dog_a', toDog: 'dog_b', kind: 'gift', payload: GIFT }, 'send-1')
  assert.equal(sent.deliveredAt, null, '寄出的瞬间必须还在路上')

  // 寄出之后才拉黑。
  blockPair(db)

  // 收件狗出发：这条还在路上的礼物会不会被投出去？
  const delivered = tripOnce(db, receiver, '2026-11-24T10:00:00Z')
  assert.deepEqual(delivered, [sent.id], '拉黑没有拦住已经在路上的那一件')

  // 钉住结果：它真的落地了，不是「投了但没写」。
  const row = db.prepare('SELECT delivered_at FROM exchange WHERE id = ?').get(sent.id)
  assert.ok(row.delivered_at, '投递应当写入 delivered_at')
})

test('【旧策略取证】拉黑之后：已送达的信收件方仍然读得到、仍然能回（非新策略通过项）', async (t) => {
  const { db } = mailboxDatabase(t)
  const sender = ownedDog(db, 'dog_a')
  const receiver = ownedDog(db, 'dog_b')

  const sent = await send(db, sender.cookie, { fromDog: 'dog_a', toDog: 'dog_b', kind: 'co_owner_message', payload: MESSAGE }, 'send-1')
  tripOnce(db, receiver, '2026-11-24T10:00:00Z')

  blockPair(db)

  // 读：收件箱里还在不在？
  const inbox = readInbox(db, 'dog_b', receiver.sessionId, 'all').exchanges
  assert.deepEqual(inbox.map((row) => row.id), [sent.id], '拉黑后已送达的信仍然出现在收件箱')

  // 已读：能不能点开？
  const read = markExchangeRead(db, sent.id, receiver.sessionId)
  assert.equal(read.id, sent.id, '拉黑后仍然可以点开')

  // 回应：能不能回？（writeReply 自身不带 sessionId，归属守卫在 HTTP 层，
  // 见 app/(b)/api/replies/route.ts 的 sourceProblem；d7/d9 已用真 HTTP 验过第三人 404。
  // 这里只关心「拉黑」这一个条件，所以直接写。）
  const reply = writeReply(db, { source: { kind: 'exchange', id: sent.id }, text: '闻得到，风是从你那边来的', photoUrl: null })
  assert.equal(reply.reply.exchangeId, sent.id, '拉黑后仍然可以回应')

  // 寄件方那边看不看得到回音？
  const outbox = db.prepare('SELECT replied_at FROM exchange WHERE id = ?').get(sent.id)
  assert.ok(outbox.replied_at, '寄件方仍然看得到这条已有回音')
})

test('权限矩阵：别人的箱读不到、别人的信点不开', async (t) => {
  const { db } = mailboxDatabase(t)
  const owner = ownedDog(db, 'dog_a')
  const peer = ownedDog(db, 'dog_b')
  const stranger = ownedDog(db, 'dog_c')

  const sent = await send(db, peer.cookie, { fromDog: 'dog_b', toDog: 'dog_a', kind: 'gift', payload: GIFT }, 'send-1')
  tripOnce(db, owner, '2026-11-24T10:00:00Z')

  // 读：第三人用自己的会话去读甲（dog_a）的箱 —— 服务层要求 dog 与 session 同属一人。
  assert.throws(() => readInbox(db, 'dog_a', stranger.sessionId, 'all'), notFound, '第三人读别人的收件箱必须被拒')

  // 点开：第三人拿甲的 exchangeId 去标记已读。
  assert.throws(() => markExchangeRead(db, sent.id, stranger.sessionId), notFound, '第三人不能把别人的信标成已读')

  // 反向确认：这条信确实存在、确实属于甲 —— 免得上面的拒绝只是因为「压根没这条」。
  assert.equal(markExchangeRead(db, sent.id, owner.sessionId).id, sent.id)
})

test('权限矩阵的反向对照：本人做同样两件事都成功', async (t) => {
  const { db } = mailboxDatabase(t)
  const owner = ownedDog(db, 'dog_a')
  const peer = ownedDog(db, 'dog_b')

  const sent = await send(db, peer.cookie, { fromDog: 'dog_b', toDog: 'dog_a', kind: 'gift', payload: GIFT }, 'send-1')
  tripOnce(db, owner, '2026-11-24T10:00:00Z')

  assert.deepEqual(readInbox(db, 'dog_a', owner.sessionId, 'all').exchanges.map((r) => r.id), [sent.id])
  assert.equal(markExchangeRead(db, sent.id, owner.sessionId).id, sent.id)
  assert.equal(writeReply(db, { source: { kind: 'exchange', id: sent.id }, text: '收到了，谢谢', photoUrl: null }).reply.exchangeId, sent.id)
})
