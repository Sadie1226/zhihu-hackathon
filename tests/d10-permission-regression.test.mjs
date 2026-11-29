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
 * 用户已批准**真实可操作屏蔽**（`DECISIONS.md` 11-29 条、A 的补漏请求、A 的
 * 十项答复 `1129-a-给D-说明-屏蔽十项缺口批准与责任边界-v1.md`）：
 *   屏蔽后不再显示该伙伴的来信、礼物、等待提示、回应正文/照片、手账与未读计数，
 *   并阻止新相遇、新互寄、新回应。**历史行不删、不改原正文/时间。**
 *
 * A 明确区分了两条**不是同一条规则**，不能一起反向改写：
 *
 *   A. 内部在途投递 —— **允许继续完成**。已在路上的那件仍然会落到收件狗的第 N 趟，
 *      `exchange.delivered_at` 照常写入。这是写入侧的一致性，不是可见性。
 *      → 本文件第一条断言它，**保留在门禁内**。它只查库里的 `delivered_at`，
 *        不经过任何读取过滤，所以 A 的过滤落地后它仍然为真。
 *
 *   B. 屏蔽后仍可读 / 可点开 / 可回 —— **新策略下不再成立**。A 原话：「不能把
 *      『内部继续投递』和『屏蔽后仍可读可回』混为同一条规则而全部反向改写。」
 *      → 这条已移出本文件，存为 `tests/legacy/d10-block-prepolicy-archive.test.mjs`。
 *        `npm test` 只跑 `tests/*.test.mjs`（顶层），legacy 目录不进当前门禁。
 *        **不要把它搬回来、也不要在这里重写一遍。**
 *
 * 新策略的通过项由 A 的读取过滤落地后另行新增，不与本文件混写 —— 否则两份证据
 * 都看不清各自在证明什么。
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

/**
 * A 的答复：内部在途投递**允许继续完成**，但屏蔽后不能再出现在读链/页面/提示中。
 * 本条只钉「投递记录照常写」，**不钉可见性** —— 可见性是新策略的读取过滤，
 * 由 A 实现、另立用例。两条混在一起会互相掩盖：投递成功 ≠ 用户应该看得到。
 */
test('拉黑发生在路上之后：内部投递仍按原计划完成（只证投递记录，不证可见性）', async (t) => {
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
