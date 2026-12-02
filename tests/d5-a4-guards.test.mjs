/**
 * D5 · A4 固定候选（a-b8-consume-1201@a4117ae）的独立安全/一致性验收
 *
 * 与 A 的 a4-* 用例不重复：A 验的是服务层「能不能正确采用」，
 * 这里验的是**绕过服务层之后还能不能乱来** —— 库层硬约束、越权 scope、
 * 无能力库的降级、已消费材料的排他性。
 *
 * 边界（A 在 1201 审查里点名要求写清）：
 * - 模块级，直接调 lib/trips/reply-material.ts 与裸 SQL；不是真实 HTTP、不是真机、不是真实知乎。
 * - fixture 里的 Find / receipt / reply / material 全部由本文件**合成**后按契约形状写入，
 *   用来复现「持久化状态一旦如此，消费逻辑会怎样」。它们**不是**生产 SearchProof、
 *   不是 executor、不是 return 链的产物，不能当作「真实成功链已验」。
 * - 真实 Next 入口见 scripts/d5-a4/http-gate.mjs；成功搜索链未验，见回执。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mailboxDatabase, ownedDog, insertDog, insertExchange } from './helpers/mailbox-fixtures.mjs'
import { a4Migrations } from '../lib/db/migrations-a4.ts'
import { closeoutMigrations } from '../lib/db/migrations-closeout.ts'
import {
  prepareTripReplyMaterial, recordTripReplyMaterialDiscovery, consumeTripReplyMaterial,
} from '../lib/trips/reply-material.ts'
import { insertDiscoveryReceipt, ownerDiscoveryIntent } from '../lib/trips/discovery-receipt.ts'

const before = '2026-11-30T00:00:00.000Z'
const started = '2026-12-01T00:00:00.000Z'
const confirmed = '2026-12-01T00:01:00.000Z'
const ended = '2026-12-01T00:02:00.000Z'

function fixture(t, versions = a4Migrations) {
  const { db } = mailboxDatabase(t, versions)
  const a = ownedDog(db, 'dog_a')
  const b = ownedDog(db, 'dog_b')
  const request = (actor = a) => new Request('http://localhost/trip', { headers: { cookie: actor.cookie } })
  const trip = (id = 'trip_a', seq = 1, dogId = a.id, status = 'running') =>
    db.prepare('INSERT INTO trip(id,dog_id,seq,status,trigger,created_at,started_at) VALUES(?,?,?,?,\'auto\',?,?)')
      .run(id, dogId, seq, status, started, started)

  /** 一条真实来源的材料：别的狗寄来、已送达的 co_owner_message → reply → material。 */
  function material(id = 'mat_a', at = before, query = '秋天的树', dogId = a.id) {
    const peer = dogId === a.id ? b : a
    insertExchange(db, `ex_${id}`, peer.id, dogId, 1,
      { kind: 'co_owner_message', message: '想看风景', fromOwnerOf: peer.id }, before)
    db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(before, `ex_${id}`)
    db.prepare('INSERT INTO reply(id,exchange_id,text,created_at) VALUES(?,?,?,?)').run(`reply_${id}`, `ex_${id}`, `想看${query}`, at)
    db.prepare('INSERT INTO reply_material(id,reply_id,dog_id,text,category,created_at) VALUES(?,?,?,?,?,?)')
      .run(id, `reply_${id}`, dogId, query, '自然风景', at)
  }

  const binding = (id = 'trip_a') => db.prepare('SELECT * FROM trip_reply_material WHERE trip_id=?').get(id)

  /**
   * 受控准备：按 discovery-receipt 的契约形状写入 receipt + 3 条同查询的 Find。
   * 这不是真实搜索的产物 —— 它只保证「如果 receipt 与 Find 的关系成立，后续消费逻辑如何判断」。
   * 真实 SearchProof / 网络来源 / executor 链路不在本文件范围内。
   */
  function discovery(tripId = 'trip_a', selection, intentId = ownerDiscoveryIntent(tripId)) {
    const finds = [1, 2, 3].map(i => ({ id: `find_${tripId}_${i}`, tripId, kind: 'zhihu', title: `秋天景色${i}`,
      excerpt: null, sourceUrl: `https://www.zhihu.com/question/${i}`, sourceMode: 'live',
      authorityLevel: null, voteUpCount: null, assetPath: null, createdAt: confirmed }))
    db.exec('BEGIN IMMEDIATE')
    for (const row of finds) {
      db.prepare(`INSERT INTO find(id,trip_id,kind,title,excerpt,source_url,source_mode,authority_level,
        vote_up_count,asset_path,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        .run(row.id, row.tripId, row.kind, row.title, row.excerpt, row.sourceUrl, row.sourceMode,
          row.authorityLevel, row.voteUpCount, row.assetPath, row.createdAt)
    }
    insertDiscoveryReceipt(db, { tripId, dogId: a.id, ownerId: a.sessionId, intentId }, confirmed,
      finds.map(row => ({ row, filter: ['search', selection.query, selection.category] })))
    db.exec('COMMIT')
    return finds
  }

  trip()
  material()

  return { db, a, b, request, trip, material, binding, discovery }
}

/** 已确认（find_ids 落库）的完整绑定：prepare → discovery+record → done+Message+consume。 */
function adopt(f, tripId = 'trip_a') {
  const selected = prepareTripReplyMaterial(f.db, tripId, f.request())
  assert.ok(selected, `${tripId} 应选中材料`)
  const finds = f.discovery(tripId, selected)
  f.db.exec('BEGIN IMMEDIATE')
  recordTripReplyMaterialDiscovery(f.db, tripId, f.a.sessionId, ownerDiscoveryIntent(tripId), confirmed)
  f.db.exec('COMMIT')
  f.db.exec('BEGIN IMMEDIATE')
  f.db.prepare("UPDATE trip SET status='done',ended_at=? WHERE id=?").run(ended, tripId)
  const message = { id: 'msg_auto_return_v1_' + createHash('sha256').update(JSON.stringify([
    'c10-auto-return-v1', 'owner', f.a.sessionId, f.a.id, tripId, ownerDiscoveryIntent(tripId),
  ])).digest('hex'), tripId, createdAt: ended }
  f.db.prepare('INSERT INTO message(id,trip_id,text,mentions_find_id,created_at) VALUES(?,?,?,?,?)')
    .run(message.id, tripId, '这次看见秋天的树', finds[0].id, ended)
  consumeTripReplyMaterial(f.db, tripId, f.a.sessionId, message, finds, ended)
  f.db.exec('COMMIT')
  return { selected, message, finds }
}

// ───────────── 组 1：库层硬约束（服务层被绕过也改不动） ─────────────

test('D5-A4 触发器挡住非法插入：非 running / 错 selected_at / 撤销 / 已消费 / 越 owner', (t) => {
  const { db, a, b, trip, material } = fixture(t)
  const insert = (over = {}) => {
    const row = { trip_id: 'trip_a', dog_id: a.id, owner_id: a.sessionId,
      material_id: 'mat_a', fingerprint: 'f'.repeat(64), selected_at: started, ...over }
    return db.prepare(`INSERT INTO trip_reply_material
      (trip_id,dog_id,owner_id,material_id,fingerprint,selected_at) VALUES(?,?,?,?,?,?)`)
      .run(row.trip_id, row.dog_id, row.owner_id, row.material_id, row.fingerprint, row.selected_at)
  }

  // 基线：合法插入能过，否则下面全是假绿。
  insert()
  assert.equal(db.prepare('SELECT count(*) n FROM trip_reply_material').get().n, 1)
  db.exec('DROP TRIGGER trip_reply_material_history')
  db.exec('DELETE FROM trip_reply_material')

  assert.throws(() => insert({ trip_id: 'trip_missing' }), /invalid trip scope/)
  trip('trip_done', 2)
  db.prepare("UPDATE trip SET status='done',ended_at=? WHERE id='trip_done'").run(ended)
  assert.throws(() => insert({ trip_id: 'trip_done' }), /invalid trip scope/, 'done 的趟不许新冻结选择')
  assert.throws(() => insert({ selected_at: confirmed }), /invalid trip scope/, 'selected_at 必须等于出发时刻')

  material('mat_revoked')
  db.prepare("UPDATE reply_material SET revoked_at=? WHERE id='mat_revoked'").run(confirmed)
  assert.throws(() => insert({ material_id: 'mat_revoked' }), /invalid material scope/)

  material('mat_used')
  // 消费本身有独立触发器：必须挂在同一只狗、已 done 的 trip 上，先如实造出来。
  trip('trip_used', 3)
  db.prepare("UPDATE trip SET status='done',ended_at=? WHERE id='trip_used'").run(ended)
  db.prepare("UPDATE reply_material SET consumed_trip_id='trip_used',consumed_at=? WHERE id='mat_used'").run(ended)
  assert.throws(() => insert({ material_id: 'mat_used' }), /invalid material scope/, '已消费材料不许再绑')

  // 材料属于乙的狗，却声称绑给甲的狗 —— 触发器按 dog_id 核。
  material('mat_b', before, '别人的树', b.id)
  assert.throws(() => insert({ material_id: 'mat_b' }), /invalid material scope/)

  // 越 owner（拿乙的 owner 冒充）。
  assert.throws(() => insert({ owner_id: b.sessionId }), /invalid trip scope/)

  assert.equal(db.prepare('SELECT count(*) n FROM trip_reply_material').get().n, 0, '全部拒绝之后不许留半行')
})

test('D5-A4 触发器挡住证据预置、身份篡改与历史删除', (t) => {
  const { db, a, trip } = fixture(t)
  trip('trip_b', 2)
  db.prepare(`INSERT INTO trip_reply_material(trip_id,dog_id,owner_id,material_id,fingerprint,selected_at)
    VALUES('trip_a',?,?,'mat_a',?,?)`).run(a.id, a.sessionId, 'f'.repeat(64), started)

  // 证据只能在确认那一步写，不许插入时自带（用空着的 trip_b，否则先撞主键）。
  for (const [extra, values, args] of [
    [',find_ids_json,confirmed_at', ',?,?', ['[]', confirmed]],
    [',message_id,consumed_at', ',?,?', ['msg_x', ended]],
  ]) {
    assert.throws(() => db.prepare(`INSERT INTO trip_reply_material
      (trip_id,dog_id,owner_id,material_id,fingerprint,selected_at${extra})
      VALUES('trip_b',?,?,'mat_a',?,?${values})`)
      .run(a.id, a.sessionId, 'f'.repeat(64), started, ...args), /evidence must be confirmed later/)
  }
  assert.equal(db.prepare("SELECT count(*) n FROM trip_reply_material WHERE trip_id='trip_b'").get().n, 0)

  // 身份与选择不可改。
  for (const [sql, why] of [
    ["UPDATE trip_reply_material SET material_id='mat_b'", '换材料'],
    [`UPDATE trip_reply_material SET fingerprint='${'e'.repeat(64)}'`, '换指纹'],
    [`UPDATE trip_reply_material SET owner_id='${a.sessionId === 'x' ? 'y' : 'other-owner'}'`, '换 owner'],
    [`UPDATE trip_reply_material SET selected_at='${confirmed}'`, '改出发时刻'],
  ]) {
    assert.throws(() => db.exec(sql), /immutable selection/, why)
  }

  // 证据一旦写入不可覆盖；历史行不可删。
  db.exec(`UPDATE trip_reply_material SET find_ids_json='["find_1"]',confirmed_at='${confirmed}'`)
  assert.throws(() => db.exec("UPDATE trip_reply_material SET find_ids_json='[]'"), /immutable confirmation/)
  assert.throws(() => db.exec(`UPDATE trip_reply_material SET confirmed_at='${ended}'`), /immutable confirmation/)
  assert.throws(() => db.exec('DELETE FROM trip_reply_material'), /preserve history/)

  const kept = db.prepare("SELECT * FROM trip_reply_material WHERE trip_id='trip_a'").get()
  assert.equal(kept.fingerprint, 'f'.repeat(64))
  assert.equal(kept.find_ids_json, '["find_1"]')
})

// ───────────── 组 2：越权 scope 与无能力库的降级 ─────────────

test('D5-A4 别人的会话 / 种子狗都选不到材料，且不写任何行', (t) => {
  const { db, a, b, request } = fixture(t)
  insertDog(db, 'dog_seed_07', 'seed', 1)
  db.prepare(`INSERT INTO trip(id,dog_id,seq,status,trigger,created_at,started_at)
    VALUES('trip_seed','dog_seed_07',1,'running','auto',?,?)`).run(started, started)

  assert.throws(() => prepareTripReplyMaterial(db, 'trip_a', request(b)), { code: 'NOT_FOUND' },
    '乙的 cookie 不能预选甲这趟')
  assert.throws(() => prepareTripReplyMaterial(db, 'trip_seed', request(a)), { code: 'NOT_FOUND' },
    '种子狗不是任何人的狗')
  assert.equal(db.prepare('SELECT count(*) n FROM trip_reply_material').get().n, 0)

  // 对照：本人同一趟能选 —— 否则上面两条只证明「谁都选不到」。
  assert.equal(prepareTripReplyMaterial(db, 'trip_a', request(a)).materialId, 'mat_a')
})

test('D5-A4 无 12 能力的库（schema11）静默降级：不建表、不报错、不采用', (t) => {
  const { db, a, request } = fixture(t, closeoutMigrations)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 11)
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='trip_reply_material'").get().n, 0)

  assert.equal(prepareTripReplyMaterial(db, 'trip_a', request(a)), null)
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='trip_reply_material'").get().n, 0,
    '降级路径不许顺手建表')

  // 旧链复用同一批 helper，能力缺失时事务内必须是 no-op 而不是抛错。
  db.exec('BEGIN IMMEDIATE')
  assert.doesNotThrow(() => consumeTripReplyMaterial(db, 'trip_a', a.sessionId,
    { id: 'msg_auto_return_v1_' + '0'.repeat(64), tripId: 'trip_a', createdAt: ended }, [], ended))
  db.exec('COMMIT')
  assert.equal(db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?').get('mat_a').consumed_trip_id, null,
    '没有 12 能力时不可能消费材料')
})

// ───────────── 组 3：已消费材料的排他性与幂等 ─────────────

test('D5-A4 材料被第一趟真实消费后，第二趟只能落 null 选择，不能复用', (t) => {
  const f = fixture(t)
  const { selected } = adopt(f)
  assert.equal(f.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?')
    .get(selected.materialId).consumed_trip_id, 'trip_a')
  assert.notEqual(f.binding().message_id, null, '消费与 Message 同事务落账')

  f.trip('trip_b', 2)
  assert.equal(prepareTripReplyMaterial(f.db, 'trip_b', f.request()), null, '已消费材料不能被第二趟再选')
  const second = f.binding('trip_b')
  assert.equal(second.material_id, null, '第二趟要留一条 null 决定，不能没有记录')
  assert.equal(f.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?')
    .get(selected.materialId).consumed_trip_id, 'trip_a', '消费记录只属于第一趟')
})

test('D5-A4 同趟重复消费幂等；换 Message 或换趟一律不改旧行', (t) => {
  const f = fixture(t)
  const { selected, message, finds } = adopt(f)
  const before = f.binding()

  // 同一条 Message 重放：不改任何时间/ID。
  assert.doesNotThrow(() => {
    f.db.exec('BEGIN IMMEDIATE')
    consumeTripReplyMaterial(f.db, 'trip_a', f.a.sessionId, message, finds, ended)
    f.db.exec('COMMIT')
  })
  assert.deepEqual(f.binding(), before)

  // 换一条 Message（即便同 trip 同时间）必须拒绝；调用方事务要自己回滚。
  const forged = { ...message, id: 'msg_auto_return_v1_' + 'a'.repeat(64) }
  f.db.exec('BEGIN IMMEDIATE')
  assert.throws(() => consumeTripReplyMaterial(f.db, 'trip_a', f.a.sessionId, forged, finds, ended),
    { code: 'CONFLICT' })
  f.db.exec('ROLLBACK')
  assert.deepEqual(f.binding(), before)

  // 第二趟只有 null 绑定：不能借旧的 Message 写票，也不能改第一趟的消费记录。
  f.trip('trip_b', 2)
  prepareTripReplyMaterial(f.db, 'trip_b', f.request())
  assert.doesNotThrow(() => {
    f.db.exec('BEGIN IMMEDIATE')
    consumeTripReplyMaterial(f.db, 'trip_b', f.a.sessionId, message, finds, ended)
    f.db.exec('COMMIT')
  })
  assert.equal(f.binding('trip_b').message_id, null, '没有材料绑定的趟不许借消费写票')
  assert.equal(f.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?').get(selected.materialId)
    .consumed_trip_id, 'trip_a', '旧消费记录不被第二趟改写')
})

// ───────────── 组 4：写锁内的复验（撤销 / 屏蔽 / 脏证据） ─────────────

/** 只做到「证据已确认」，停在消费之前，方便在中间插破坏。 */
function ready(f, tripId = 'trip_a') {
  const selected = prepareTripReplyMaterial(f.db, tripId, f.request())
  assert.ok(selected)
  const finds = f.discovery(tripId, selected)
  f.db.exec('BEGIN IMMEDIATE')
  recordTripReplyMaterialDiscovery(f.db, tripId, f.a.sessionId, ownerDiscoveryIntent(tripId), confirmed)
  f.db.exec('COMMIT')
  return { selected, finds }
}

function finish(f, tripId, finds) {
  f.db.exec('BEGIN IMMEDIATE')
  f.db.prepare("UPDATE trip SET status='done',ended_at=? WHERE id=?").run(ended, tripId)
  const message = { id: 'msg_auto_return_v1_' + createHash('sha256').update(JSON.stringify([
    'c10-auto-return-v1', 'owner', f.a.sessionId, f.a.id, tripId, ownerDiscoveryIntent(tripId),
  ])).digest('hex'), tripId, createdAt: ended }
  f.db.prepare('INSERT INTO message(id,trip_id,text,mentions_find_id,created_at) VALUES(?,?,?,?,?)')
    .run(message.id, tripId, '这次看见秋天的树', finds[0].id, ended)
  return message
}

test('D5-A4 材料在确认后被撤销：消费必须拒绝，且不写消费时间', (t) => {
  const f = fixture(t)
  const { selected, finds } = ready(f)

  f.db.prepare('UPDATE reply_material SET revoked_at=? WHERE id=?').run(confirmed, selected.materialId)

  const message = finish(f, 'trip_a', finds)
  assert.throws(() => consumeTripReplyMaterial(f.db, 'trip_a', f.a.sessionId, message, finds, ended), { code: 'CONFLICT' })
  f.db.exec('ROLLBACK')

  assert.equal(f.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?')
    .get(selected.materialId).consumed_trip_id, null, '撤销之后不许落消费')
  assert.equal(f.binding().message_id, null)
})

test('D5-A4 伙伴在确认后被屏蔽：消费必须拒绝（不是静默成功）', (t) => {
  const f = fixture(t)
  const { selected, finds } = ready(f)
  f.db.prepare(`INSERT INTO relation(id,dog_a,dog_b,first_met_at,last_met_at,met_count,is_blocked,blocked_at)
    VALUES('pair_ab','dog_a','dog_b',?,?,1,1,?)`).run(before, before, confirmed)

  const message = finish(f, 'trip_a', finds)
  assert.throws(() => consumeTripReplyMaterial(f.db, 'trip_a', f.a.sessionId, message, finds, ended),
    (error) => ['NOT_FOUND', 'CONFLICT'].includes(error.code))
  f.db.exec('ROLLBACK')

  assert.equal(f.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?')
    .get(selected.materialId).consumed_trip_id, null, '屏蔽只该拦下，不该消费')
})

test('D5-A4 证据被改坏（Find 内容或 receipt 成员）都不许消费', (t) => {
  // 情形一：确认之后 Find 标题被改 → 内容 hash 对不上。
  const one = fixture(t)
  const first = ready(one)
  one.db.prepare("UPDATE find SET title='被改过的标题' WHERE id=?").run(first.finds[0].id)
  const messageOne = finish(one, 'trip_a', first.finds)
  assert.throws(() => consumeTripReplyMaterial(one.db, 'trip_a', one.a.sessionId, messageOne, first.finds, ended),
    { code: 'CONFLICT' })
  one.db.exec('ROLLBACK')
  assert.equal(one.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?')
    .get(first.selected.materialId).consumed_trip_id, null)

  // 情形二：receipt 成员被替换 → 表上就有不可变触发器，替换这条路直接不存在。
  const two = fixture(t)
  const second = ready(two)
  const original = two.db.prepare('SELECT members_json FROM trip_discovery_receipt').get().members_json
  assert.throws(() => two.db.prepare("UPDATE trip_discovery_receipt SET members_json='[]'").run(),
    /trip discovery receipt is immutable/)
  assert.equal(two.db.prepare('SELECT members_json FROM trip_discovery_receipt').get().members_json, original)
  // 既然改不动，消费仍然只认原来那批成员（这里不该被上面的尝试污染）。
  const messageTwo = finish(two, 'trip_a', second.finds)
  assert.doesNotThrow(() => consumeTripReplyMaterial(two.db, 'trip_a', two.a.sessionId, messageTwo, second.finds, ended))
  two.db.exec('COMMIT')
  assert.equal(two.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?')
    .get(second.selected.materialId).consumed_trip_id, 'trip_a')
})

// ───────────── 组 5：拒绝时的写痕迹（事务内观察 + 调用者 COMMIT 探针） ─────────────

/**
 * 「拒绝后 ROLLBACK 再比较」只能证明调用方整体回滚，不能证明 helper 自己没写。
 * 这里在 helper 抛错后**不回滚**：先在事务内读一次，再故意 COMMIT 一次。
 * 若 helper 在抛错前留下半行，COMMIT 会把它固化下来 —— ROLLBACK 掩盖不了。
 *
 * 注意：提交一个已经失败的事务不是生产用法，这里只是取证探针。
 * 生产调用方仍应整事务 ROLLBACK（上面几条用例覆盖了正常用法）。
 */
function probeNoTrace(f, run, tripId = 'trip_a') {
  const snapshot = () => ({
    binding: f.db.prepare('SELECT * FROM trip_reply_material WHERE trip_id=?').get(tripId) ?? null,
    materials: f.db.prepare('SELECT id,consumed_trip_id,consumed_at FROM reply_material ORDER BY id').all(),
    trip: f.db.prepare('SELECT status,ended_at FROM trip WHERE id=?').get(tripId),
  })
  const before = snapshot()
  f.db.exec('BEGIN IMMEDIATE')
  let caught
  try { run() } catch (error) { caught = error }
  assert.ok(caught, '探针必须真的看到拒绝，否则这条用例什么都没验')
  const inside = snapshot()
  f.db.exec('COMMIT')
  return { error: caught, before, inside, afterCommit: snapshot() }
}

test('D5-A4 撤销后拒绝：事务内与 COMMIT 后都不留消费痕迹', (t) => {
  const f = fixture(t)
  const { selected, finds } = ready(f)
  f.db.prepare('UPDATE reply_material SET revoked_at=? WHERE id=?').run(confirmed, selected.materialId)
  const message = finish(f, 'trip_a', finds)
  f.db.exec('COMMIT') // finish 只造 done+Message，先落库再开探针事务

  const probe = probeNoTrace(f, () =>
    consumeTripReplyMaterial(f.db, 'trip_a', f.a.sessionId, message, finds, ended))

  assert.equal(probe.error.code, 'CONFLICT')
  assert.deepEqual(probe.inside.binding, probe.before.binding, 'helper 抛错前不许写绑定行')
  assert.deepEqual(probe.inside.materials, probe.before.materials, 'helper 抛错前不许落消费时间')
  assert.deepEqual(probe.afterCommit, probe.before, 'COMMIT 之后依然与拒绝前逐字段相同')
})

test('D5-A4 屏蔽后拒绝：事务内与 COMMIT 后都不留消费痕迹', (t) => {
  const f = fixture(t)
  const { finds } = ready(f)
  f.db.prepare(`INSERT INTO relation(id,dog_a,dog_b,first_met_at,last_met_at,met_count,is_blocked,blocked_at)
    VALUES('pair_ab','dog_a','dog_b',?,?,1,1,?)`).run(before, before, confirmed)
  const message = finish(f, 'trip_a', finds)
  f.db.exec('COMMIT') // finish 只造 done+Message，先落库再开探针事务

  const probe = probeNoTrace(f, () =>
    consumeTripReplyMaterial(f.db, 'trip_a', f.a.sessionId, message, finds, ended))

  assert.ok(['NOT_FOUND', 'CONFLICT'].includes(probe.error.code))
  assert.deepEqual(probe.inside.binding, probe.before.binding)
  assert.deepEqual(probe.inside.materials, probe.before.materials)
  assert.deepEqual(probe.afterCommit, probe.before, '屏蔽只该拦下，不该在库里留下任何消费痕迹')
})

test('D5-A4 脏证据拒绝：事务内与 COMMIT 后都不留消费痕迹', (t) => {
  const f = fixture(t)
  const { finds } = ready(f)
  f.db.prepare("UPDATE find SET title='被改过的标题' WHERE id=?").run(finds[0].id)
  const message = finish(f, 'trip_a', finds)
  f.db.exec('COMMIT') // finish 只造 done+Message，先落库再开探针事务

  const probe = probeNoTrace(f, () =>
    consumeTripReplyMaterial(f.db, 'trip_a', f.a.sessionId, message, finds, ended))

  assert.equal(probe.error.code, 'CONFLICT')
  assert.deepEqual(probe.inside.binding, probe.before.binding)
  assert.deepEqual(probe.afterCommit, probe.before)
})

// ───────────── 组 6：口径实证 —— 屏蔽没有库层兜底 ─────────────

/**
 * A 在 1201 审查里指出：「撤销、屏蔽、消费排他各三层」不准确。
 * 这条用例把事实钉住：
 *   - 撤销：绕开 helper 直接写 reply_material，被 `reply_material_consume` 触发器挡住 → 有库层兜底；
 *   - 屏蔽：同样绕开 helper 直接写，**成功** → 库层完全不看 relation.is_blocked / partner_block。
 * 所以屏蔽只有应用层一处判定（current → readReplyMaterialSourceForOwner 内的两条查询）。
 *
 * 这不是「允许这样写」，是证明这道约束**不存在**，因此不能对外称屏蔽有 SQL 兜底。
 */
test('D5-A4 口径实证：撤销有库层兜底，屏蔽没有（拦截只来自应用层）', (t) => {
  const consumeDirectly = (db, materialId) => db.prepare(
    'UPDATE reply_material SET consumed_trip_id=?,consumed_at=? WHERE id=?'
  ).run('trip_a', ended, materialId)

  // ── 撤销：裸写被触发器挡下 ──
  const revoked = fixture(t)
  const r = ready(revoked)
  revoked.db.prepare('UPDATE reply_material SET revoked_at=? WHERE id=?').run(confirmed, r.selected.materialId)
  finish(revoked, 'trip_a', r.finds)
  revoked.db.exec('COMMIT')
  assert.throws(() => consumeDirectly(revoked.db, r.selected.materialId),
    /consumption requires same dog done trip/,
    '撤销状态由 reply_material_consume 触发器兜底')
  assert.equal(revoked.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?')
    .get(r.selected.materialId).consumed_trip_id, null)

  // ── 屏蔽：同样的裸写会过，因为库层没有对应条件 ──
  const blocked = fixture(t)
  const b = ready(blocked)
  blocked.db.prepare(`INSERT INTO relation(id,dog_a,dog_b,first_met_at,last_met_at,met_count,is_blocked,blocked_at)
    VALUES('pair_ab','dog_a','dog_b',?,?,1,1,?)`).run(before, before, confirmed)
  const message = finish(blocked, 'trip_a', b.finds)
  blocked.db.exec('COMMIT')

  // 应用层会拒 —— 这是当前唯一的拦截点。
  blocked.db.exec('BEGIN IMMEDIATE')
  assert.throws(() => consumeTripReplyMaterial(blocked.db, 'trip_a', blocked.a.sessionId, message, b.finds, ended),
    (error) => ['NOT_FOUND', 'CONFLICT'].includes(error.code))
  blocked.db.exec('ROLLBACK')

  // 绕开应用层就没人拦了：库层照样接受这次消费。
  const result = consumeDirectly(blocked.db, b.selected.materialId)
  assert.equal(result.changes, 1, '库层没有屏蔽约束，裸写会成功')
  assert.equal(blocked.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?')
    .get(b.selected.materialId).consumed_trip_id, 'trip_a')
})

// ───────────── 组 7：故障注入与回滚后的恢复 ─────────────

/**
 * 让含指定片段的语句在 run() 时抛错，其余方法原样透传。
 * 用 Reflect.get 保留 DatabaseSync 的 getter（isTransaction），
 * 否则 helper 里的 `if (!db.isTransaction)` 会拿到 undefined 直接抛。
 */
function dbFailingOn(db, fragment) {
  return new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') {
        return (sql) => {
          const statement = target.prepare(sql)
          if (!sql.includes(fragment)) return statement
          return new Proxy(statement, {
            get(inner, name) {
              if (name === 'run') return () => { throw new Error('injected write failure') }
              return Reflect.get(inner, name, inner)
            },
          })
        }
      }
      return Reflect.get(target, key, target)
    },
  })
}

test('D5-A4 故障注入：第二段写失败时第一段已生效，必须靠回滚复原', (t) => {
  const f = fixture(t)
  const { selected, finds } = ready(f)
  const message = finish(f, 'trip_a', finds)
  f.db.exec('COMMIT')

  const broken = dbFailingOn(f.db, 'UPDATE trip_reply_material SET message_id')
  f.db.exec('BEGIN IMMEDIATE')
  assert.throws(() => consumeTripReplyMaterial(broken, 'trip_a', f.a.sessionId, message, finds, ended),
    /injected write failure/)

  // 故障点在第二段：此时第一段（改 reply_material）**已经写进去了**。
  // 这条断言本身就是「为什么必须整事务回滚」的证据 —— 不失败就无法回滚。
  assert.equal(f.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?')
    .get(selected.materialId).consumed_trip_id, 'trip_a', '第一段写确实生效过')
  f.db.exec('ROLLBACK')

  assert.equal(f.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?')
    .get(selected.materialId).consumed_trip_id, null, '回滚后材料恢复未消费')
  assert.equal(f.binding().message_id, null, '回滚后绑定行恢复未消费')
})

test('D5-A4 故障恢复：去掉注入后同一趟重试可以正常消费', (t) => {
  const f = fixture(t)
  const { selected, finds } = ready(f)
  const message = finish(f, 'trip_a', finds)
  f.db.exec('COMMIT')

  // 先失败一次、回滚。
  f.db.exec('BEGIN IMMEDIATE')
  assert.throws(() => consumeTripReplyMaterial(
    dbFailingOn(f.db, 'UPDATE trip_reply_material SET message_id'),
    'trip_a', f.a.sessionId, message, finds, ended), /injected write failure/)
  f.db.exec('ROLLBACK')

  // 再走真实 db 重试 —— 拒绝/失败不该把这一趟变成永久不可用。
  f.db.exec('BEGIN IMMEDIATE')
  assert.doesNotThrow(() => consumeTripReplyMaterial(f.db, 'trip_a', f.a.sessionId, message, finds, ended))
  f.db.exec('COMMIT')

  assert.equal(f.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?')
    .get(selected.materialId).consumed_trip_id, 'trip_a')
  assert.equal(f.binding().message_id, message.id)
  assert.equal(f.binding().consumed_at, ended)
})

test('D5-A4 拒绝后可恢复：Find 内容改回原样，同一趟仍能消费成功', (t) => {
  const f = fixture(t)
  const { selected, finds } = ready(f)
  const original = f.db.prepare('SELECT title FROM find WHERE id=?').get(finds[0].id).title
  f.db.prepare("UPDATE find SET title='被改过的标题' WHERE id=?").run(finds[0].id)

  const message = finish(f, 'trip_a', finds)
  f.db.exec('COMMIT')

  f.db.exec('BEGIN IMMEDIATE')
  assert.throws(() => consumeTripReplyMaterial(f.db, 'trip_a', f.a.sessionId, message, finds, ended),
    { code: 'CONFLICT' })
  f.db.exec('ROLLBACK')

  // 内容改回去之后，同一趟、同一条 Message 仍然可以正常消费。
  f.db.prepare('UPDATE find SET title=? WHERE id=?').run(original, finds[0].id)
  f.db.exec('BEGIN IMMEDIATE')
  assert.doesNotThrow(() => consumeTripReplyMaterial(f.db, 'trip_a', f.a.sessionId, message, finds, ended))
  f.db.exec('COMMIT')
  assert.equal(f.db.prepare('SELECT consumed_trip_id FROM reply_material WHERE id=?')
    .get(selected.materialId).consumed_trip_id, 'trip_a')
})

test('D5-A4 探针自检：故意先写后抛时，事务内与 COMMIT 后都必须抓到', (t) => {
  const f = fixture(t)
  const { selected, finds } = ready(f)
  finish(f, 'trip_a', finds)
  f.db.exec('COMMIT')

  // 模拟一个「改了材料才抛错」的坏 helper：如果探针抓不到它，上面三条就是假绿。
  const probe = probeNoTrace(f, () => {
    f.db.prepare('UPDATE reply_material SET consumed_trip_id=?,consumed_at=? WHERE id=?')
      .run('trip_a', ended, selected.materialId)
    throw new Error('half write then fail')
  })

  assert.notDeepEqual(probe.inside.materials, probe.before.materials, '事务内就该看见第一段写')
  assert.notDeepEqual(probe.afterCommit.materials, probe.before.materials, 'COMMIT 之后半行仍在 —— 探针确实能抓到')
  assert.equal(f.binding().message_id, null, '但绑定行没被写，说明半行只发生在一处')
})
