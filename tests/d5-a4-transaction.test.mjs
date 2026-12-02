/**
 * D5 · 生产整条事务的独立故障验收（回应 A 在 236a1e3 / b3d7476 的请求）
 *
 * 与 tests/d5-a4-guards.test.mjs 的分工：
 * - guards 测的是**消费 helper 自己**在拒绝时有没有留痕，事务由测试手工 BEGIN/ROLLBACK；
 * - 本文件从**生产 return 入口** `createTripReturn(db, ports).owner(...)` 进入，
 *   事务边界是生产代码自己的 `lifecycle.withFinishTransaction` →
 *   `service.ts` 的 `transaction()`：BEGIN IMMEDIATE → action → COMMIT，catch 里 ROLLBACK。
 *
 * 因此这里能回答 A 点名的那个问题：**当整条写事务失败时，生产调用者自己有没有把
 * trip 状态/结束时间、自动 Message、材料消费、绑定回执四部分一起退回去** ——
 * 这不是「helper 越权接管事务」，而是生产事务协调器自己的职责。
 *
 * 注意 `return.ts` 的 `run()` 一共开**两段**事务，都是 `service.ts` 的
 * `transaction()`（BEGIN IMMEDIATE → action → COMMIT，catch 里 ROLLBACK）：
 *   ① 只读准备：inspect/授权/取发现回执，提交时库里还没有任何写入；
 *   ② 写入提交：transition('done') → Message → 两段消费 UPDATE → COMMIT。
 * 所以「COMMIT 失败」必须钉在 ② —— 只按 SQL 文本匹配会命中 ①，那样验的是准备阶段。
 *
 * 边界（必须如实标注）：
 * - 模块级调用生产 handler 的 return 端口，不经 Next HTTP、不经浏览器、不是真机。
 * - generate 是仓库内的受控本地 compose（`composeReturnMessage`，无网络、无 LLM），
 *   不是真实知乎、不是真实模型；搜索链也未参与（receipt 是受控写入的已确认状态）。
 * - 故障用 Proxy 在 DatabaseSync 的 prepare/exec 上注入。它证明**代码在写入/提交失败时的
 *   处理路径正确**，不证明 SQLite 在真实磁盘错误下的内部事务状态。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mailboxDatabase, ownedDog, insertExchange } from './helpers/mailbox-fixtures.mjs'
import { a4Migrations } from '../lib/db/migrations-a4.ts'
import { prepareTripReplyMaterial, recordTripReplyMaterialDiscovery } from '../lib/trips/reply-material.ts'
import { insertDiscoveryReceipt, ownerDiscoveryIntent } from '../lib/trips/discovery-receipt.ts'
import { createTripReturn } from '../lib/trips/return.ts'
import { createB5ReturnPorts } from '../lib/messages/return-adapter.ts'

const before = '2026-11-30T00:00:00.000Z'
const started = '2026-12-01T00:00:00.000Z'
const confirmed = '2026-12-01T00:01:00.000Z'
const ended = '2026-12-01T00:02:00.000Z'

/**
 * 受控准备到「材料已选中、发现已确认、trip 仍 running」——
 * 也就是生产 return 真正开始写事务之前的那一瞬。
 */
function ready(t) {
  const { db, path } = mailboxDatabase(t, a4Migrations)
  const a = ownedDog(db, 'dog_a')
  const b = ownedDog(db, 'dog_b')
  const request = new Request('http://localhost/trip', { headers: { cookie: a.cookie } })
  const intentId = ownerDiscoveryIntent('trip_a')

  db.prepare('INSERT INTO trip(id,dog_id,seq,status,trigger,created_at,started_at) VALUES(?,?,1,\'running\',\'auto\',?,?)')
    .run('trip_a', a.id, started, started)
  insertExchange(db, 'ex_m', b.id, a.id, 1,
    { kind: 'co_owner_message', message: '想看风景', fromOwnerOf: b.id }, before)
  db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(before, 'ex_m')
  db.prepare('INSERT INTO reply(id,exchange_id,text,created_at) VALUES(?,?,?,?)')
    .run('reply_m', 'ex_m', '想看秋天的树', before)
  db.prepare('INSERT INTO reply_material(id,reply_id,dog_id,text,category,created_at) VALUES(?,?,?,?,?,?)')
    .run('mat_a', 'reply_m', a.id, '秋天的树', '自然风景', before)

  const selected = prepareTripReplyMaterial(db, 'trip_a', request)
  assert.ok(selected, '受控准备必须真的选中材料，否则后面全是空转')

  const finds = [1, 2, 3].map(i => ({
    id: `find_a_${i}`, tripId: 'trip_a', kind: 'zhihu', title: `秋天景色${i}`, excerpt: null,
    sourceUrl: `https://www.zhihu.com/question/${i}`, sourceMode: 'live',
    authorityLevel: null, voteUpCount: null, assetPath: null, createdAt: confirmed,
  }))
  db.exec('BEGIN IMMEDIATE')
  for (const row of finds) {
    db.prepare(`INSERT INTO find(id,trip_id,kind,title,excerpt,source_url,source_mode,authority_level,
      vote_up_count,asset_path,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(row.id, row.tripId, row.kind, row.title, row.excerpt, row.sourceUrl, row.sourceMode,
        row.authorityLevel, row.voteUpCount, row.assetPath, row.createdAt)
  }
  insertDiscoveryReceipt(db, { tripId: 'trip_a', dogId: a.id, ownerId: a.sessionId, intentId }, confirmed,
    finds.map(row => ({ row, filter: ['search', selected.query, selected.category] })))
  db.exec('COMMIT')
  db.exec('BEGIN IMMEDIATE')
  recordTripReplyMaterialDiscovery(db, 'trip_a', a.sessionId, intentId, confirmed)
  db.exec('COMMIT')

  return { db, path, a, b, request, selected, finds }
}

/** 从生产入口跑一次归来：这就是 advance-http 在 discovery complete 之后调的那一句。 */
function produce(db, f) {
  const ports = createB5ReturnPorts(db) // generate 是仓库内受控本地 compose，无网络
  return createTripReturn(db, { ...ports, now: () => new Date(ended), generationTimeoutMs: 5000 })
    .owner({ request: f.request, tripId: 'trip_a', dogId: f.a.id })
}

/**
 * 四部分快照 —— A 点名的就是这四样。
 * 用真实 db 读，不经过注入的 Proxy，避免「用坏掉的连接证明自己没坏」。
 */
function fourParts(db) {
  const exists = (name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
  return {
    trip: db.prepare("SELECT status,ended_at FROM trip WHERE id='trip_a'").get(),
    messages: db.prepare('SELECT id,text,mentions_find_id,created_at FROM message ORDER BY id').all(),
    material: db.prepare('SELECT id,consumed_trip_id,consumed_at FROM reply_material ORDER BY id').all(),
    binding: db.prepare('SELECT trip_id,material_id,message_id,consumed_at FROM trip_reply_material ORDER BY trip_id').all(),
    hasBindingTable: exists('trip_reply_material'),
    hasMaterialTable: exists('reply_material'),
  }
}

/**
 * 让匹配到的语句在 run() 抛错，或让匹配到的 exec() 抛错；其余方法原样透传。
 * 必须用 Reflect.get(target, key, target) 透传 `isTransaction` 这个 getter，
 * 否则生产代码里的 `if (db.isTransaction)` 会拿到 undefined。
 */
function failingOn(db, predicate, label) {
  const boom = () => { throw new Error(`injected failure: ${label}`) }
  // 原生方法从 Proxy 取出后会丢 this（Illegal invocation），必须按接收者绑定。
  const bound = (target, key) => {
    const value = Reflect.get(target, key, target)
    return typeof value === 'function' ? value.bind(target) : value
  }
  return new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') {
        return (sql) => {
          const statement = target.prepare(sql)
          if (!predicate(sql)) return statement
          return new Proxy(statement, {
            get(inner, name) {
              if (name === 'run') return boom
              return bound(inner, name)
            },
          })
        }
      }
      if (key === 'exec') {
        return (sql) => { if (predicate(sql)) boom(); return target.exec(sql) }
      }
      return bound(target, key)
    },
  })
}

const SECOND_UPDATE = sql => sql.includes('UPDATE trip_reply_material SET message_id')
const FIRST_UPDATE = sql => sql.includes('UPDATE reply_material SET consumed_trip_id')
const INSERT_MESSAGE = sql => sql.includes('INSERT INTO message')

/** 故障后必须真的退出事务：否则下一次请求会卡在「database is locked」的悬挂事务里。 */
function assertNoDanglingTransaction(db) {
  assert.equal(db.isTransaction, false, '生产事务协调器必须已回落，不能把连接留在事务里')
  // 能重新开头是「没有悬挂」的直接证据 —— 悬挂事务下这里会抛。
  db.exec('BEGIN IMMEDIATE')
  db.exec('ROLLBACK')
}

/**
 * 只在「写入已经在事务内完成、正准备提交」的那一次 COMMIT 上抛错。
 *
 * 生产 return 是**两段事务**（`return.ts` 两次 transact）：
 *   ① 只读准备：inspect 完就提交，此时 trip 仍 running、没有 Message；
 *   ② 写入提交：transition('done') → INSERT Message → 两段消费 UPDATE，最后一次 COMMIT。
 * 若只按 SQL 文本匹配 `COMMIT`，注入会命中第 ① 段 —— 那时库里一行都还没写，
 * 「四部分完整回退」必然成立，等于没验（A 在 770f03c 指出的证据缺口）。
 *
 * 所以判据改成**提交前的库内状态**：只有 trip 已 done 的那次才算写入提交。
 * 同时记录每次 COMMIT 前的状态，用例才能自证「先写了，再提交，提交失败」。
 */
function failAtWriteCommit(db, label) {
  const observed = []
  const proxy = new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target)
      if (typeof value !== 'function') return value
      if (key !== 'exec') return value.bind(target)
      return (sql) => {
        if (sql.trim().toUpperCase() === 'COMMIT') {
          // 在事务内读：看到的就是「即将被提交」的那一份。
          const inTx = {
            trip: target.prepare("SELECT status,ended_at FROM trip WHERE id='trip_a'").get(),
            messages: Number(target.prepare('SELECT count(*) n FROM message').get().n),
            consumed: target.prepare('SELECT consumed_trip_id c FROM reply_material').get().c,
            bindingMessage: target.prepare('SELECT message_id m FROM trip_reply_material').get().m,
          }
          observed.push(inTx)
          if (inTx.trip.status === 'done') throw new Error(`injected failure: ${label}`)
        }
        return target.exec(sql)
      }
    },
  })
  return { db: proxy, observed }
}

// ───────────── 组 1：反向对照 —— 生产链无故障时必须真的成功 ─────────────

test('D5 事务 · 反向对照：生产 return 链无故障时四部分同时落地', async (t) => {
  const f = ready(t)
  const beforeState = fourParts(f.db)

  const result = await produce(f.db, f)

  assert.equal(result.status, 'confirmed', '生产链必须真的返回 confirmed，否则下面所有故障用例都是空转')
  assert.equal(result.replayed, false)

  const after = fourParts(f.db)
  assert.equal(after.trip.status, 'done')
  assert.equal(after.trip.ended_at, ended)
  assert.equal(after.messages.length, 1, '恰好一条自动 Message')
  assert.equal(after.messages[0].created_at, ended, 'Message 时间必须等于 trip 结束时间')
  assert.ok(after.messages[0].text.trim().length > 0)
  assert.ok(f.finds.some(find => find.id === after.messages[0].mentions_find_id),
    'Message 引用的 Find 必须来自本次已确认的成员')
  assert.equal(after.material[0].consumed_trip_id, 'trip_a')
  assert.equal(after.material[0].consumed_at, ended)
  assert.equal(after.binding[0].message_id, after.messages[0].id)
  assert.equal(after.binding[0].consumed_at, ended)

  // 四部分在成功前都还是「未发生」—— 反向对照必须能证明状态真的变了。
  assert.equal(beforeState.trip.status, 'running')
  assert.equal(beforeState.messages.length, 0)
  assert.equal(beforeState.material[0].consumed_trip_id, null)
  assert.equal(beforeState.binding[0].message_id, null)
})

// ───────────── 组 2：消费第二段 UPDATE 失败 ─────────────

test('D5 事务 · 第二段 UPDATE 失败：四部分全部回到失败前，且不留悬挂事务', async (t) => {
  const f = ready(t)
  const baseline = fourParts(f.db)

  await assert.rejects(produce(failingOn(f.db, SECOND_UPDATE, 'second update'), f),
    /injected failure: second update/)

  // 用真实连接读：注入的是 Proxy，不能让「坏连接」自证清白。
  assert.deepEqual(fourParts(f.db), baseline, '四部分必须逐字段回到事务开始前')
  assertNoDanglingTransaction(f.db)
})

test('D5 事务 · 第一段 UPDATE 失败：同样整体回退（证明不是只保住最后一步）', async (t) => {
  const f = ready(t)
  const baseline = fourParts(f.db)

  await assert.rejects(produce(failingOn(f.db, FIRST_UPDATE, 'first update'), f),
    /injected failure: first update/)

  assert.deepEqual(fourParts(f.db), baseline)
  assertNoDanglingTransaction(f.db)
})

// ───────────── 组 3：自动 Message 写入失败 ─────────────

test('D5 事务 · Message 写入失败：已写的 trip done 也必须退回 running', async (t) => {
  const f = ready(t)
  const baseline = fourParts(f.db)

  await assert.rejects(produce(failingOn(f.db, INSERT_MESSAGE, 'insert message'), f),
    /injected failure: insert message/)

  // 这条最关键：INSERT 之前 transition('done') 已经写过 trip，
  // 若没有整事务回滚，trip 会停在 done 但没有 Message —— 正是「半事务」。
  assert.deepEqual(fourParts(f.db), baseline, 'trip 的 done 与 ended_at 必须一并退回')
  assertNoDanglingTransaction(f.db)
})

// ───────────── 组 4：COMMIT 失败（写入段，不是准备段） ─────────────

test('D5 事务 · [口径] 准备段 COMMIT 早于任何写入，不能当作「提交失败」证据', async (t) => {
  const f = ready(t)
  const baseline = fourParts(f.db)

  // 只拦第一次 COMMIT —— 这是旧写法命中位置。它发生在写入阶段之前。
  let commits = 0
  const firstOnly = failingOn(f.db, sql => {
    if (sql.trim().toUpperCase() !== 'COMMIT') return false
    commits += 1
    return commits === 1
  }, 'prep commit')

  await assert.rejects(produce(firstOnly, f), /injected failure: prep commit/)

  // 此时库里从来没有过写入，四部分当然等于基线：这条证明「只按 SQL 文本拦 COMMIT」是空转，
  // 不能拿它宣称「提交失败后整体回退」。真正验提交的是下面两条。
  assert.deepEqual(fourParts(f.db), baseline, '准备段失败时本就无写入可回退')
  assertNoDanglingTransaction(f.db)
})

test('D5 事务 · COMMIT 失败：写入已全部执行，靠协调器 ROLLBACK 整体退回', async (t) => {
  const f = ready(t)
  const baseline = fourParts(f.db)

  const { db, observed } = failAtWriteCommit(f.db, 'commit')
  await assert.rejects(produce(db, f), /injected failure: commit/)

  // 自证：确实走了两段事务，且失败点在第二次 COMMIT。
  assert.equal(observed.length, 2, '生产链是两段事务：只读准备 + 写入提交')
  assert.equal(observed[0].trip.status, 'running', '第一段 COMMIT 时还没有任何写入')
  assert.equal(observed[0].messages, 0)
  assert.equal(observed[0].consumed, null)
  // 关键：抛错之前，四部分已经在事务里全部写完 —— 这才是「提交失败」而不是「准备失败」。
  assert.equal(observed[1].trip.status, 'done')
  assert.equal(observed[1].trip.ended_at, ended)
  assert.equal(observed[1].messages, 1)
  assert.equal(observed[1].consumed, 'trip_a')
  assert.ok(observed[1].bindingMessage, '绑定回执在提交前也已写好')

  assert.deepEqual(fourParts(f.db), baseline, 'COMMIT 失败后四部分必须整体退回')
  assertNoDanglingTransaction(f.db)
})

test('D5 事务 · COMMIT 失败后未提交的写入不会被后续连接读到', async (t) => {
  const f = ready(t)
  const { db, observed } = failAtWriteCommit(f.db, 'commit')
  await assert.rejects(produce(db, f), /injected failure: commit/)
  assert.equal(observed.at(-1)?.trip.status, 'done', '必须是在写完之后的提交点失败')

  // 换一条独立连接读：证明不是「只有本连接的视图没提交」。
  const { DatabaseSync } = await import('node:sqlite')
  const fresh = new DatabaseSync(f.path, { readOnly: true })
  try {
    assert.equal(fresh.prepare("SELECT status FROM trip WHERE id='trip_a'").get().status, 'running')
    assert.equal(fresh.prepare('SELECT count(*) n FROM message').get().n, 0)
    assert.equal(fresh.prepare('SELECT consumed_trip_id FROM reply_material').get().consumed_trip_id, null)
    assert.equal(fresh.prepare('SELECT message_id FROM trip_reply_material').get().message_id, null)
  } finally {
    fresh.close()
  }
  // 未提交是一回事，连接留在悬挂事务里是另一回事：这条也得管。
  assertNoDanglingTransaction(f.db)
})

// ───────────── 组 5：失败后可恢复，且只消费一次 ─────────────

test('D5 事务 · 故障移除后同趟重试成功，且材料只消费一次', async (t) => {
  const f = ready(t)

  // 先失败一次（第二段 UPDATE），确认已回滚。
  await assert.rejects(produce(failingOn(f.db, SECOND_UPDATE, 'second update'), f), /injected failure/)
  assert.equal(fourParts(f.db).trip.status, 'running')

  // 再走真实连接重试 —— 失败不该把这一趟变成永久不可用。
  const retried = await produce(f.db, f)
  assert.equal(retried.status, 'confirmed')
  assert.equal(retried.replayed, false, '这是首次成功，不是重放')

  const afterRetry = fourParts(f.db)
  assert.equal(afterRetry.trip.status, 'done')
  assert.equal(afterRetry.messages.length, 1, '重试后仍然只有一条 Message')
  assert.equal(afterRetry.material[0].consumed_trip_id, 'trip_a')

  // 第三次调用必须是重放，且不得再次消费。
  const replayed = await produce(f.db, f)
  assert.equal(replayed.status, 'confirmed')
  assert.equal(replayed.replayed, true)
  const afterReplay = fourParts(f.db)
  assert.deepEqual(afterReplay, afterRetry, '重放不该再写任何一行')
})

test('D5 事务 · COMMIT 失败后重试同样成功，不产生第二条 Message', async (t) => {
  const f = ready(t)
  const { db, observed } = failAtWriteCommit(f.db, 'commit')
  await assert.rejects(produce(db, f), /injected failure: commit/)
  assert.equal(observed.at(-1)?.messages, 1, '失败点必须在 Message 已写入之后')

  const retried = await produce(f.db, f)
  assert.equal(retried.status, 'confirmed')
  assert.equal(fourParts(f.db).messages.length, 1)
  assert.equal(fourParts(f.db).material[0].consumed_trip_id, 'trip_a')
})

// ───────────── 组 6：并发窗口 —— 失败事务不该把锁带走 ─────────────

test('D5 事务 · 故障回滚后另一条连接能立刻取得写锁', async (t) => {
  const f = ready(t)
  await assert.rejects(produce(failingOn(f.db, SECOND_UPDATE, 'second update'), f), /injected failure/)

  const { DatabaseSync } = await import('node:sqlite')
  const other = new DatabaseSync(f.path)
  try {
    other.exec('BEGIN IMMEDIATE')
    other.exec('ROLLBACK')
  } finally {
    other.close()
  }
})
