/**
 * d12 公开读链安全复核 —— 在 A03/A04 固定版上独立取证。
 *
 * 定位：**不重写 A 已有的 a03/a04 断言**，只补它们没覆盖的分支。
 * 开写前逐条对过 `tests/a03-read-contract.test.mjs`、`a04-photo-access.test.mjs`、
 * `a04-write-guards.test.mjs` 的用例名，本文件专挑空白：
 *
 *   1. Message 的 blocked-reference 分支（`lib/messages/read.ts` 新增，A 侧零测试）
 *   2. 屏蔽后的在途信：连 sealed 占位都不该出现（不能靠「还没到」绕过）
 *   3. 种子狗 `is_sample=1` 走新读链一律 404
 *   4. `relations` 入口形状：query / 非 GET 一律 404
 *   5. 屏蔽只改可见性：原始行逐字段不变，相遇事实仍在库里
 *   6. Reply 的 200/null 与 404 必须分得开（否则前端分不清「没回」和「你不能看」）
 *
 * 每条拒绝都配反向对照：换一个未被屏蔽的伙伴，同样的事必须成功。
 * 否则「把所有人都拒了」也能全绿 —— 那是本文件最怕的假通过。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mailboxDatabase, ownedDog, insertDog, insertExchange, createdAt } from './helpers/mailbox-fixtures.mjs'
import { closeoutMigrations } from '../lib/db/migrations-closeout.ts'
import { blockPartner } from '../lib/social/relations.ts'
import {
  handlePrivateReplyRead, handleRelationsRead, readCloseoutInbox, readCloseoutOutbox, readCloseoutRelations,
} from '../lib/closeout/read.ts'
import { handleMessageReadRequest } from '../lib/messages/read.ts'

const gift = (name = '小纸船') => ({ kind: 'gift', giftName: name, note: '顺路带的', imagePath: null })
const findPayload = (findId, title) => ({
  kind: 'find', findTitle: title, findExcerpt: '灯下有一小片暖光',
  sourceUrl: 'https://www.zhihu.com/question/1', sourceFindId: findId, sourceMode: 'live',
})

/**
 * 甲(dog_a) 收乙(dog_b) 两封（一封已到一封在途）、收丙(dog_c) 一封已到，
 * 并寄给乙一封已到。丙是全程的反向对照：任何对乙的屏蔽都不该动到丙。
 */
function fixture(t, { relation = false } = {}) {
  const { db, path } = mailboxDatabase(t, closeoutMigrations)
  const a = ownedDog(db, 'dog_a')
  const b = ownedDog(db, 'dog_b')
  const c = ownedDog(db, 'dog_c')

  insertExchange(db, 'ex_b_arrived', b.id, a.id, 1, gift())
  insertExchange(db, 'ex_b_pending', b.id, a.id, 2, gift('还在路上的'))
  insertExchange(db, 'ex_c_arrived', c.id, a.id, 1, gift())
  insertExchange(db, 'ex_a_to_b', a.id, b.id, 1, gift())
  db.prepare('UPDATE exchange SET delivered_at=? WHERE id IN (?,?)')
    .run(createdAt, 'ex_b_arrived', 'ex_c_arrived')
  db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(createdAt, 'ex_a_to_b')

  if (relation) {
    // 甲与乙真的相遇过：走 relation 存储路径，屏蔽只改 is_blocked。
    db.prepare(`INSERT INTO relation(id,dog_a,dog_b,first_met_at,last_met_at,met_count,is_blocked,blocked_at)
      VALUES('pair_ab','dog_a','dog_b',?,?,2,0,NULL)`).run(createdAt, createdAt)
  }

  const req = (actor = a, url = 'http://localhost/read') => new Request(url, { headers: { cookie: actor.cookie } })
  /** 屏蔽一律走真实写服务，不手插行 —— 否则验的就不是 A 接进去的那条路。 */
  const block = (actor = a, exchangeId = 'ex_b_arrived') =>
    blockPartner(db, { dogId: actor.id, exchangeId, request: req(actor) })

  return { db, path, a, b, c, req, block }
}

const ids = (response) => response.exchanges.map((row) => row.id).sort()

async function readReply(db, actor, kind, id) {
  const response = handlePrivateReplyRead(
    new Request(`http://localhost/api/${kind === 'exchange' ? 'exchanges' : 'invitations'}/${id}/reply`,
      { headers: { cookie: actor.cookie } }),
    { kind, id }, () => db,
  )
  return { status: response.status, body: await response.json() }
}

async function readMessage(db, actor, tripId) {
  const response = handleMessageReadRequest(
    new Request(`http://localhost/api/trips/${tripId}/message`, { headers: { cookie: actor.cookie } }),
    tripId, () => db,
  )
  return { status: response.status, body: await response.json() }
}

// ───────────────────────── 组 1：双向与在途 ─────────────────────────

test('屏蔽双向生效：收件箱与发件箱都不再给出该伙伴，未读只数剩余可见的', (t) => {
  const { db, a, b, req, block } = fixture(t)

  const before = readCloseoutInbox(db, req(a), a.id, 'all')
  assert.deepEqual(ids(before), ['ex_b_arrived', 'ex_b_pending', 'ex_c_arrived'])
  assert.equal(before.unread.unread, 2, '乙已到 + 丙已到，两封未读')
  assert.equal(before.unread.scope, 'all-visible-incoming')

  block()

  const after = readCloseoutInbox(db, req(a), a.id, 'all')
  assert.deepEqual(ids(after), ['ex_c_arrived'], '丙的信必须还在 —— 否则这是「全拒了」不是「屏蔽了」')
  assert.equal(after.unread.unread, 1, '未读必须跟着可见集一起降')

  // 反方向：乙的发件箱里，寄给甲的两封都要消失。
  assert.deepEqual(ids(readCloseoutOutbox(db, req(b), b.id)), [], '被屏蔽后，寄件方也看不到这条往来')

  // 甲寄出的那封，甲自己也不该再在发件箱看到它 —— 双向对等。
  assert.deepEqual(ids(readCloseoutOutbox(db, req(a), a.id)), [])
})

test('屏蔽后在途信连 sealed 占位都不出现：不能靠「还没到」留在列表里', (t) => {
  const { db, a, req, block } = fixture(t)

  // 屏蔽前：在途信以 sealed 出现，且拿不到 payload —— 这是 A03 已验的部分，这里作对照。
  const before = readCloseoutInbox(db, req(a), a.id, 'onTheWay')
  assert.deepEqual(ids(before), ['ex_b_pending'])
  assert.equal(before.exchanges[0].visibility, 'sealed')
  assert.equal('payload' in before.exchanges[0], false, 'sealed 不许带 payload')

  block()

  assert.deepEqual(ids(readCloseoutInbox(db, req(a), a.id, 'onTheWay')), [],
    '在途这条最容易被漏 —— 它没有内容，看起来「没泄漏什么」')
  assert.deepEqual(ids(readCloseoutInbox(db, req(a), a.id, 'arrived')), ['ex_c_arrived'])
  assert.deepEqual(ids(readCloseoutInbox(db, req(a), a.id, 'all')), ['ex_c_arrived'])
})

test('relation 路径与 compatibility 路径的读链表现一致，且两条都真的落了账', (t) => {
  for (const relation of [false, true]) {
    const label = relation ? 'relation（有真实相遇）' : 'compatibility（无 relation）'
    const { db, a, req, block } = fixture(t, { relation })
    block()

    assert.deepEqual(ids(readCloseoutInbox(db, req(a), a.id, 'all')), ['ex_c_arrived'], label)

    // 两条路径都必须真的写了账，否则上面那条「一致」可能只是两边都失败。
    if (relation) assert.equal(db.prepare('SELECT is_blocked FROM relation').get().is_blocked, 1, label)
    else assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 1, label)
    assert.equal(db.prepare('SELECT count(*) n FROM relation').get().n, relation ? 1 : 0,
      `${label}：兼容路径不许顺手造 relation`)
  }
})

// ───────────────────────── 组 2：入口形状与种子狗 ─────────────────────────

test('relations：屏蔽后不列该伙伴，但相遇事实仍在库里；query 与非 GET 一律 404', async (t) => {
  const { db, a, req, block } = fixture(t, { relation: true })

  assert.deepEqual(readCloseoutRelations(db, req(a), a.id).relations.map((row) => row.otherDog.id), ['dog_b'])

  block()

  assert.deepEqual(readCloseoutRelations(db, req(a), a.id).relations, [],
    '被屏蔽的伙伴不该出现在伙伴列表里 —— 这条列表是「还能跟谁来往」的答案')

  // 关键：消失的是**可见性**，不是历史。相遇次数不能被抹。
  const kept = db.prepare("SELECT is_blocked, met_count FROM relation WHERE dog_a='dog_a'").get()
  assert.equal(kept.is_blocked, 1)
  assert.equal(kept.met_count, 2, '相遇次数是历史事实，屏蔽不该改它')

  // 入口形状：带 query、非 GET 一律 404（A03 只测了 Reply 的这条，relations 没测）。
  const probe = (method, url) => handleRelationsRead(new Request(url, { method, headers: { cookie: a.cookie } }),
    a.id, () => db)
  for (const [method, url] of [['GET', `http://localhost/api/dogs/${a.id}/relations?limit=5`],
    ['POST', `http://localhost/api/dogs/${a.id}/relations`]]) {
    const response = probe(method, url)
    assert.equal(response.status, 404, `${method} ${url} 应该 404`)
    // privateFailure 的 404 是 JSON 形状，和「不是你的」同一句 detail —— 不额外泄漏「参数错了」。
    const body = await response.json()
    assert.equal(body.code, 'NOT_FOUND')
    assert.equal(body.detail, '这条记录不在这里')
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
  }
  // 对照：不带 query 的 GET 正常返回。
  assert.equal(probe('GET', `http://localhost/api/dogs/${a.id}/relations`).status, 200)
})

test('种子狗（is_sample=1）走新读链一律 404，与 ownDog 的护栏一致', (t) => {
  const { db, a } = fixture(t)
  // 种子狗 owner_id 为空、session_id='seed'：插不进去就说明夹具越权了，别手改约束。
  insertDog(db, 'dog_seed_07', 'seed', 1)
  assert.equal(db.prepare("SELECT owner_id FROM dog WHERE id='dog_seed_07'").get().owner_id, null)
  insertExchange(db, 'ex_seed', 'dog_seed_07', a.id, 1, gift())

  const asA = new Request('http://localhost/x', { headers: { cookie: a.cookie } })
  assert.throws(() => readCloseoutInbox(db, asA, 'dog_seed_07', 'all'), { code: 'NOT_FOUND' },
    '种子狗不是任何人的狗，新读链不能给它开口子')
  assert.throws(() => readCloseoutRelations(db, asA, 'dog_seed_07'), { code: 'NOT_FOUND' })
  // 对照：甲自己的箱子照常可读（种子狗寄给甲的这封也在里面 —— 读的是甲的箱子，不是种子狗的）。
  assert.deepEqual(ids(readCloseoutInbox(db, asA, a.id, 'all')),
    ['ex_b_arrived', 'ex_b_pending', 'ex_c_arrived', 'ex_seed'])
})

// ───────────────────────── 组 3：按源 Reply ─────────────────────────

test('按源读 Reply：可见 / 屏蔽 404 / 第三人 404 / 在途 404 / 无 reply 是 200+null', async (t) => {
  const { db, a, b, c, block } = fixture(t)
  db.prepare(`INSERT INTO reply(id,exchange_id,invitation_id,text,photo_url,created_at)
    VALUES('reply_1','ex_b_arrived',NULL,'收到了，谢谢',NULL,?)`).run(createdAt)
  db.prepare(`INSERT INTO reply(id,exchange_id,invitation_id,text,photo_url,created_at)
    VALUES('reply_pending','ex_b_pending',NULL,'提前回一句',NULL,?)`).run(createdAt)

  const asA = await readReply(db, a, 'exchange', 'ex_b_arrived')
  assert.equal(asA.status, 200)
  assert.equal(asA.body.reply.text, '收到了，谢谢')

  // 寄件方也读得到 —— 这是「回音」，不是「我的私人笔记」。
  const asB = await readReply(db, b, 'exchange', 'ex_b_arrived')
  assert.equal(asB.status, 200)
  assert.equal(asB.body.reply.text, '收到了，谢谢')

  // 第三人丙：不是他的，404。
  assert.equal((await readReply(db, c, 'exchange', 'ex_b_arrived')).status, 404)

  // 在途信上的 reply 不给读（reply 只该对已到达的信产生）。
  assert.equal((await readReply(db, b, 'exchange', 'ex_b_pending')).status, 404)

  // 屏蔽后连寄件方也读不到 —— 屏障必须双向。
  block()
  assert.equal((await readReply(db, a, 'exchange', 'ex_b_arrived')).status, 404)
  assert.equal((await readReply(db, b, 'exchange', 'ex_b_arrived')).status, 404)

  // 反向对照：丙那封没被屏蔽，没有 reply 也必须回 200 + null，不是 404。
  const empty = await readReply(db, a, 'exchange', 'ex_c_arrived')
  assert.equal(empty.status, 200, '没有 reply 是 200 + null，不是 404 —— 否则前端分不清「没回」和「你不能看」')
  assert.deepEqual(empty.body, { source: { kind: 'exchange', id: 'ex_c_arrived' }, reply: null })
})

// ───────────────────────── 组 4：Message 的 blocked-reference ─────────────────────────

/**
 * A 在 `lib/messages/read.ts` 新加了 blocked-reference 过滤：Message 提到的 Find，
 * 若它是某个「已屏蔽伙伴」分享过来的，就整条隐藏。
 *
 * 这里有个必须先说清的前提（本次复核结论之一）：**正常写入路径造不出这种数据**。
 *   - Message 的 `mentionsFindId` 只能取**本趟** trip 的 find（`return-adapter.ts` 的
 *     `validateDraft` 只接受 `confirmedFinds(tripId,…)` 给出的 id，且读侧还有一道
 *     `Invalid Message reference`）；
 *   - `exchange.payload.sourceFindId` 必须属于**寄件狗自己的** find（`gift.ts` 的
 *     `resolveProvenance`）；
 *   - `find.trip_id` 单值，两只狗的两趟 trip 不可能共享同一行 find。
 * 两个集合因此不相交 —— 这条分支是纵深防御，只有库内出现跨狗引用（绕过写入层）才可能触发。
 * 下面用「手工造脏行」把分支真跑起来，另外单独记一条：正常数据下它不许误伤。
 */
function messageFixture(t) {
  const { db, a, b, req, block } = fixture(t)
  const trip = (id, dogId, seq, status = 'done') => db.prepare(
    `INSERT INTO trip(id,dog_id,seq,status,trigger,created_at,started_at,ended_at)
     VALUES(?,?,?,?,'auto',?,?,?)`).run(id, dogId, seq, status, createdAt, createdAt,
    status === 'done' ? createdAt : null)
  const find = (id, tripId, title, question) => db.prepare(
    `INSERT INTO find(id,trip_id,kind,title,excerpt,source_url,source_mode,created_at)
     VALUES(?,?,'zhihu',?,?,'https://www.zhihu.com/question/${question}','live',?)`)
    .run(id, tripId, title, '灯下的暖光', createdAt)

  // 乙的行程里找到的 Find，乙把它分享给甲（合法的 sourceFindId）。
  trip('trip_b', b.id, 1)
  find('find_from_b', 'trip_b', '乙带回来的灯', 1)
  insertExchange(db, 'ex_share_b', b.id, a.id, 3, findPayload('find_from_b', '乙带回来的灯'))
  db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(createdAt, 'ex_share_b')

  // 甲正在跑的这趟：find 与 Message 必须同一趟 trip，否则读侧直接判引用非法。
  trip('trip_msg_own', a.id, 2, 'running')
  find('find_own', 'trip_msg_own', '自己找到的灯', 9)
  db.prepare('INSERT INTO message(id,trip_id,text,mentions_find_id,created_at) VALUES(?,?,?,?,?)')
    .run('msg_own', 'trip_msg_own', '这趟又看到一点光。', 'find_own', createdAt)

  return { db, a, b, req, block }
}

test('正常数据下屏蔽不误伤 Message：引用本趟 Find 的照常可见', async (t) => {
  const { db, a, block } = messageFixture(t)

  const before = await readMessage(db, a, 'trip_msg_own')
  assert.equal(before.status, 200)
  assert.equal(before.body.message.mentionsFindId, 'find_own')
  assert.equal(before.body.visibility, 'visible')

  // 屏蔽乙：乙确实给甲分享过 Find，但甲这条消息引用的是自己找到的那个。
  block()
  assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 1, '屏蔽必须真的落了账')

  const after = await readMessage(db, a, 'trip_msg_own')
  assert.equal(after.status, 200, '隐藏不是 404 —— 出去的那趟确实发生过')
  assert.equal(after.body.message.mentionsFindId, 'find_own', '自己找到的 Find 跟屏蔽无关')
  assert.equal(after.body.visibility, 'visible', '这里误伤就等于「屏蔽变成了删记忆」')
  assert.equal('reason' in after.body, false)
})

test('blocked-reference：Message 提到的 Find 来自被屏蔽伙伴时整条隐藏，正文一个字不漏', async (t) => {
  const { db, a, b, block } = messageFixture(t)

  // 写入层会拒（sourceFindId 必须属寄件狗），手工造这行只为把防御分支真跑到。
  insertExchange(db, 'ex_dirty', b.id, a.id, 3, findPayload('find_own', '自己找到的灯'))
  db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(createdAt, 'ex_dirty')
  // 对照：不屏蔽时这条消息照常可见，证明下面的隐藏是屏蔽造成的。
  assert.equal((await readMessage(db, a, 'trip_msg_own')).body.visibility, 'visible')

  block()

  const response = await readMessage(db, a, 'trip_msg_own')
  assert.equal(response.status, 200, '隐藏不是 404')
  assert.equal(response.body.message, null, '整条不返回，不是把文字擦掉')
  assert.equal(response.body.visibility, 'hidden')
  assert.equal(response.body.reason, 'blocked-reference')
  assert.equal(JSON.stringify(response.body).includes('这趟又看到一点光'), false, '正文不许从任何字段漏出')
})

test('跨趟引用（写入层造不出来）当前回 503 而不是隐藏：屏蔽判断排在引用校验之后', async (t) => {
  const { db, a, block } = messageFixture(t)

  // 把 Message 指向乙行程里的 Find —— `return-adapter` 的 allowed 集合不允许，只能手工造。
  db.prepare("UPDATE message SET mentions_find_id='find_from_b' WHERE id='msg_own'").run()
  block()

  const response = await readMessage(db, a, 'trip_msg_own')
  // 现状：`Invalid Message reference` 先抛，落到 503 NETWORK。不含正文，所以不是泄漏；
  // 但对前端是「可以再试一次」的假信号。这里只如实记录，怎么改属产品决定。
  assert.equal(response.status, 503)
  assert.equal(response.body.code, 'NETWORK')
  assert.equal(JSON.stringify(response.body).includes('这趟又看到一点光'), false)
})

// ───────────────────────── 组 5：屏蔽只改可见性，不改历史 ─────────────────────────

test('屏蔽不改写任何原始行：exchange / reply / trip / find 逐字段不变', (t) => {
  const { db, block } = fixture(t, { relation: true })
  db.prepare(`INSERT INTO reply(id,exchange_id,invitation_id,text,photo_url,created_at)
    VALUES('reply_keep','ex_b_arrived',NULL,'收到了',NULL,?)`).run(createdAt)

  const tables = ['exchange', 'reply', 'message', 'trip', 'find', 'dog', 'owner']
  const before = tables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])

  block()

  for (const [table, rows] of before) {
    assert.deepEqual(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(), rows,
      `${table} 在屏蔽后必须逐字段不变 —— 屏蔽是可见性，不是删除`)
  }
  // relation 的相遇字段也不许动，只有 is_blocked/blocked_at 该变。
  // node:sqlite 返回 null-prototype 对象，先摊平再比，否则挂的是原型不是值。
  assert.deepEqual({ ...db.prepare('SELECT first_met_at,last_met_at,met_count FROM relation').get() },
    { first_met_at: createdAt, last_met_at: createdAt, met_count: 2 })
})
