/**
 * d11 屏蔽写服务 —— D 自己的回归，补 A 的公共验收（`scripts/a01/verify-d-service.mjs`）没覆盖的三处：
 *
 *   1. **锁等待期间撤销**：初验通过、还没拿到写锁时会话被撤销 —— 必须在锁内拦住；
 *   2. **持锁后源变化**：初验时那封来信已到达，取到锁时它变了（撤销投递 / 换了收件人）—— 必须拒绝；
 *   3. **并发回执**：两个真连接同时屏蔽同一对 —— 只能一行、一个时间，两边都拿到同一份回执。
 *
 * 另外补两条 A 只写进合同、没写成用例的：
 *   · 旧 8 + 无 relation → 明确 CONFLICT，**不假造表、不假造关系**；
 *   · 新 11 + 无 relation → 只写 partner_block，**绝不新增 relation 行**（不造相遇历史）。
 *
 * 与 A 的公共验收重复的部分（持久化、首次时间、反向重放、SQL 失败）只在必要时引用，
 * 不在这里重写一遍 —— 同一件事两份断言会让人不知道该信哪份。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { blockPartner } from '../lib/social/relations.ts'
import { readPartnerBlock } from '../lib/social/block-contract.ts'
import { revokeSession } from '../lib/auth/session.ts'
import { migrations } from '../lib/db/migrations.ts'
import { closeoutMigrations } from '../lib/db/migrations-closeout.ts'
import { mailboxDatabase, ownedDog, insertExchange, createdAt } from './helpers/mailbox-fixtures.mjs'

function fixture(t, versions, withRelation) {
  const { db, path } = mailboxDatabase(t, versions)
  const owner = ownedDog(db, 'dog_a')
  const peer = ownedDog(db, 'dog_b')
  const outsider = ownedDog(db, 'dog_c')
  insertExchange(db, 'incoming', peer.id, owner.id, 1)
  insertExchange(db, 'another', peer.id, owner.id, 1)
  insertExchange(db, 'reverse', owner.id, peer.id, 1)
  db.prepare('UPDATE exchange SET delivered_at = ?').run(createdAt)
  if (withRelation) {
    db.prepare(`INSERT INTO relation(id,dog_a,dog_b,first_met_at,last_met_at,met_count,is_blocked,blocked_at)
      VALUES('real_pair','dog_a','dog_b',?,?,3,0,NULL)`).run(createdAt, createdAt)
  }
  const input = {
    dogId: owner.id,
    exchangeId: 'incoming',
    request: new Request('http://localhost/api/dogs/dog_a/block', { headers: { cookie: owner.cookie } }),
  }
  return { db, path, owner, peer, outsider, input }
}

/**
 * 把「取写锁」这一瞬间挖出来做注入点：初验已完成，`BEGIN IMMEDIATE` 还没执行。
 *
 * 这不是伪造链路 —— 撤销与源变化都由真实函数/真实 SQL 完成，只是把发生时机钉在
 * 那个窗口上。不这样做，这个窗口在不加 sleep 的情况下根本打不中。
 * 除 `exec` 外所有方法都绑回真实连接，保住 `isTransaction` 这类 getter 的语义。
 */
function probeAtLockAcquire(db, hook) {
  return new Proxy(db, {
    get(target, property) {
      if (property === 'exec') {
        return (sql, ...rest) => {
          if (typeof sql === 'string' && /^\s*BEGIN\s+IMMEDIATE/i.test(sql)) hook()
          return target.exec(sql, ...rest)
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

const notFound = (error) => error.code === 'NOT_FOUND'

test('旧8 已有关系：写 is_blocked/blocked_at，相遇历史一个字段都不动', (t) => {
  const { db, path, input } = fixture(t, migrations, true)
  const before = db.prepare('SELECT * FROM exchange ORDER BY id').all()
  const encounter = db.prepare('SELECT first_met_at,last_met_at,met_count FROM relation').get()

  const receipt = blockPartner(db, input)
  assert.equal(receipt.blocked, true)
  assert.equal(receipt.partnerDogId, 'dog_b')
  assert.ok(Number.isFinite(Date.parse(receipt.blockedAt)))
  assert.equal(db.isTransaction, false)

  const row = db.prepare('SELECT is_blocked,blocked_at FROM relation').get()
  assert.equal(row.is_blocked, 1)
  assert.equal(row.blocked_at, receipt.blockedAt)
  assert.deepEqual(db.prepare('SELECT first_met_at,last_met_at,met_count FROM relation').get(), encounter)
  assert.deepEqual(db.prepare('SELECT * FROM exchange ORDER BY id').all(), before)

  // 独立连接读回：不是「同一条连接的内存里看着对」。
  const separate = new DatabaseSync(path)
  try { assert.equal(readPartnerBlock(separate, 'dog_b', 'dog_a').blockedAt, receipt.blockedAt) }
  finally { separate.close() }
})

test('旧8 无 relation：明确 CONFLICT，不假造表、不假造关系、不动来信', (t) => {
  const { db, input } = fixture(t, migrations, false)
  const before = db.prepare('SELECT * FROM exchange ORDER BY id').all()

  assert.throws(() => blockPartner(db, input), (error) => error.code === 'CONFLICT')
  assert.equal(db.isTransaction, false)
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='partner_block'").get(), undefined)
  assert.equal(db.prepare('SELECT count(*) n FROM relation').get().n, 0)
  assert.deepEqual(db.prepare('SELECT * FROM exchange ORDER BY id').all(), before)
})

test('新11 无 relation：只写 partner_block 回执，绝不新增 relation 行', (t) => {
  const { db, input } = fixture(t, closeoutMigrations, false)
  const before = db.prepare('SELECT * FROM exchange ORDER BY id').all()

  const receipt = blockPartner(db, input)
  assert.equal(receipt.blocked, true)

  // 关键：没有相遇就不该有 relation —— 造一行 met_count=0 的假关系会污染匹配与统计。
  assert.equal(db.prepare('SELECT count(*) n FROM relation').get().n, 0)

  const row = db.prepare('SELECT dog_a,dog_b,source_exchange_id,actor_dog_id,blocked_at FROM partner_block').get()
  assert.equal(row.dog_a, 'dog_a')
  assert.equal(row.dog_b, 'dog_b')
  assert.equal(row.actor_dog_id, 'dog_a')
  assert.equal(row.source_exchange_id, 'incoming')
  assert.equal(row.blocked_at, receipt.blockedAt)
  assert.deepEqual(db.prepare('SELECT * FROM exchange ORDER BY id').all(), before)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('重复 / 换来源 / 反向：保留首次时间，且首次发起人不被改写', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { db, peer, input } = fixture(t, closeoutMigrations, false)

  const first = blockPartner(db, input)
  t.mock.timers.tick(5000)

  // 同源重放
  assert.deepEqual(blockPartner(db, input), first)
  t.mock.timers.tick(5000)

  // 同一伙伴的另一封来信
  assert.deepEqual(blockPartner(db, { ...input, exchangeId: 'another' }), first)
  t.mock.timers.tick(5000)

  // 对方反向发起：回执的 dogId 变成对方，但时间仍是第一次的
  const reverse = blockPartner(db, {
    dogId: peer.id,
    exchangeId: 'reverse',
    request: new Request('http://localhost/api/dogs/dog_b/block', { headers: { cookie: peer.cookie } }),
  })
  assert.equal(reverse.dogId, 'dog_b')
  assert.equal(reverse.partnerDogId, 'dog_a')
  assert.equal(reverse.blockedAt, first.blockedAt)

  // 库里只有一行，actor 仍是最先发起的那只狗。
  assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 1)
  assert.equal(db.prepare('SELECT blocked_at FROM partner_block').get().blocked_at, first.blockedAt)
  assert.equal(db.prepare('SELECT actor_dog_id FROM partner_block').get().actor_dog_id, 'dog_a')
})

test('第三方 / 未登录 / 在途：一律 NOT_FOUND，且一行都不写', (t) => {
  const { db, outsider, input } = fixture(t, closeoutMigrations, false)
  const nobody = new Request('http://localhost/api/dogs/dog_a/block')

  // 第三方拿甲的狗和甲的信去屏蔽
  assert.throws(() => blockPartner(db, { ...input,
    request: new Request('http://localhost/api/dogs/dog_a/block', { headers: { cookie: outsider.cookie } }) }), notFound)
  // 未登录
  assert.throws(() => blockPartner(db, { ...input, request: nobody }), notFound)

  // 在途：这封信还没到，不能作为屏蔽依据
  db.prepare("UPDATE exchange SET delivered_at = NULL WHERE id = 'incoming'").run()
  assert.throws(() => blockPartner(db, input), notFound)

  assert.equal(db.isTransaction, false)
  assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 0)
})

test('锁等待期间撤销会话：锁内复验拦下，不留下半条记录', (t) => {
  const { db, input } = fixture(t, closeoutMigrations, false)

  // 初验已通过（prepare 在 BEGIN 之前跑完），取锁的这一刻会话被撤销。
  const probed = probeAtLockAcquire(db, () => revokeSession(input.request, db))
  assert.throws(() => blockPartner(probed, input), notFound)

  assert.equal(db.isTransaction, false)
  assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 0)
  assert.equal(readPartnerBlock(db, 'dog_a', 'dog_b'), null)

  // 反向对照必须换一本账：撤销是持久写，同一个会话在同一个库里已经死了，
  // 拿它做对照只会再红一次，证明不了「探针没坏」。
  const clean = fixture(t, closeoutMigrations, false)
  assert.equal(blockPartner(clean.db, clean.input).blocked, true)
})

test('持锁后源变化：撤销投递或换收件人，都不再算合法来源', (t) => {
  for (const mutate of [
    "UPDATE exchange SET delivered_at = NULL WHERE id = 'incoming'",
    "UPDATE exchange SET to_dog = 'dog_c' WHERE id = 'incoming'",
  ]) {
    const { db, input } = fixture(t, closeoutMigrations, false)
    const probed = probeAtLockAcquire(db, () => db.exec(mutate))
    assert.throws(() => blockPartner(probed, input), notFound, `源被改成「${mutate}」后仍放行了`)
    assert.equal(db.isTransaction, false)
    assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 0)
  }
})

test('真实 SQLite 写失败：不返回成功回执、不留残行，恢复后只写一行', (t) => {
  const { db, input } = fixture(t, closeoutMigrations, false)
  db.exec("CREATE TEMP TRIGGER fail_block BEFORE INSERT ON partner_block BEGIN SELECT RAISE(ABORT,'injected'); END")

  assert.throws(() => blockPartner(db, input))
  assert.equal(db.isTransaction, false)
  assert.equal(readPartnerBlock(db, 'dog_a', 'dog_b'), null)
  assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 0)

  db.exec('DROP TRIGGER fail_block')
  assert.equal(blockPartner(db, input).blocked, true)
  assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 1)
})

test('外层已开事务时直接拒绝，不接管别人的事务', (t) => {
  const { db, input } = fixture(t, closeoutMigrations, false)
  db.exec('BEGIN IMMEDIATE')
  try {
    assert.throws(() => blockPartner(db, input), /自己拥有事务/)
    // 拒绝发生在任何写入之前：事务还在，库里没有回执行。
    assert.equal(db.isTransaction, true)
    assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 0)
  } finally {
    db.exec('ROLLBACK')
  }
  assert.equal(blockPartner(db, input).blocked, true)
})

test('并发两个连接同时屏蔽同一对：一行、一个时间、两份相同回执', async (t) => {
  const { db, path, owner, peer } = fixture(t, closeoutMigrations, false)
  const runs = [
    { dogId: owner.id, exchangeId: 'incoming', cookie: owner.cookie },
    { dogId: peer.id, exchangeId: 'reverse', cookie: peer.cookie },
  ].map((workerData) => {
    const worker = new Worker(new URL('./helpers/d11-block-worker.mjs', import.meta.url), { workerData: { ...workerData, path } })
    t.after(() => worker.terminate())
    // 同一个 'message' 事件只会被 once 抓一次，所以两个状态各用一个带条件的等待，
    // 不能对同一个事件挂两个 once —— 那样 ready 和 done 会拿到同一条消息。
    const waitFor = (predicate) => new Promise((resolve) => {
      const onMessage = (message) => {
        if (!predicate(message)) return
        worker.off('message', onMessage)
        resolve(message)
      }
      worker.on('message', onMessage)
    })
    return { worker, ready: waitFor((message) => message.ready === true), done: waitFor((message) => 'ok' in message) }
  })

  await Promise.all(runs.map((run) => run.ready))
  const results = await Promise.all(runs.map((run) => run.done))
  // Do not let the fixture remove SQLite/WAL files before worker connections exit.
  await Promise.all(runs.map((run) => run.worker.terminate()))

  for (const result of results) {
    assert.equal(result.ok, true, `并发调用失败：${JSON.stringify(result)}`)
    assert.equal(result.receipt.blocked, true)
  }
  // 两边拿到的是同一个首次时间，不是各写各的。
  assert.equal(results[0].receipt.blockedAt, results[1].receipt.blockedAt)
  assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 1)
  assert.equal(db.prepare('SELECT blocked_at FROM partner_block').get().blocked_at, results[0].receipt.blockedAt)
  assert.equal(readPartnerBlock(db, 'dog_a', 'dog_b').blockedAt, results[0].receipt.blockedAt)
})
