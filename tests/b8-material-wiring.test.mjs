import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { b8Migrations } from '../lib/db/migrations-b8.ts'
import { migrations } from '../lib/db/migrations.ts'
import { mailboxDatabase, ownedDog, insertExchange } from './helpers/mailbox-fixtures.mjs'
import { resolveAuthContext, revokeSession } from '../lib/auth/session.ts'
import { submitReplyInTransaction } from '../lib/replies/submit.ts'
import { materializeReplyInTransaction } from '../lib/replies/material-store.ts'
import { extractReplyMaterial, isMaterialBlocked } from '../lib/replies/material.ts'

// B8 第3项专项：真实持久化 reply → reply_material，两类来源 + 反例 + 失败恢复。
// 证据级别：真实 SQLite（b8Migrations opt-in schema10）+ 真实 Request/Cookie +
// 真实 resolveAuthContext + 真实 A reader，受控 now/newId，无外部模型/网络。
const request = dog => new Request('http://local.test/api/replies', {
  method: 'POST', headers: { cookie: dog.cookie }, body: '{}',
})

function fixture(t) {
  const { db, path } = mailboxDatabase(t, b8Migrations)
  const owner = ownedDog(db, 'dog_owner')
  const peer = ownedDog(db, 'dog_peer')
  // invitation 来源（本狗的邀请）
  db.prepare('INSERT INTO invitation(id,dog_id,text,created_at) VALUES (?,?,?,?)')
    .run('inv-1', owner.id, '下次看到秋天的树，拍给我', '2026-11-29T00:00:00Z')
  db.prepare('INSERT INTO invitation(id,dog_id,text,created_at) VALUES (?,?,?,?)')
    .run('inv-photo', owner.id, '拍张照片给我', '2026-11-29T00:00:00Z')
  // exchange 来源（朋友寄来、已送达）
  insertExchange(db, 'ex-1', peer.id, owner.id, 1,
    { kind: 'find', findTitle: '老城区的街边小店', findExcerpt: null, sourceUrl: null }, '2026-11-29T00:00:00Z')
  db.prepare('UPDATE exchange SET delivered_at = ? WHERE id = ?').run('2026-11-29T00:01:00Z', 'ex-1')
  return { db, path, owner, peer }
}

function auth(dog, db) { return resolveAuthContext(request(dog), db) }
const sourceOf = kind => kind === 'invitation'
  ? { kind: 'invitation', id: 'inv-1' }
  : { kind: 'exchange', id: 'ex-1' }

function submit(db, dog, source, text, deps = {}) {
  return submitReplyInTransaction(db, {
    request: request(dog), source, text, photoUrl: null, initialAuth: auth(dog, db),
  }, deps)
}

test('B8-3 extractReplyMaterial is deterministic, skips filler/photo/unknown, six categories', () => {
  assert.deepEqual(extractReplyMaterial(null), null)
  assert.deepEqual(extractReplyMaterial('   '), null)
  assert.deepEqual(extractReplyMaterial('好的，谢谢'), null)
  assert.deepEqual(extractReplyMaterial('我想去一个地方'), null) // 无类目关键词
  const m = extractReplyMaterial('我想看秋天的树，拍给我')
  assert.equal(m.category, '自然风景')
  assert.ok(m.text.includes('秋天的树'))
  const city = extractReplyMaterial('老城区的街边小店真好看')
  assert.equal(city.category, '城市角落')
  assert.equal(isMaterialBlocked('秋天的树', ['树叶']), false)
  assert.equal(isMaterialBlocked('秋天的树', ['秋天']), true)
  assert.equal(isMaterialBlocked('秋天的树', ['  ']), false)
})

test('B8-3 invitation source: real reply persisted then material created with truthful DTO', t => {
  const { db, owner } = fixture(t)
  const r = submit(db, owner, sourceOf('invitation'), '我想看秋天的树', {
    now: () => new Date('2026-11-29T00:10:00Z'), newId: (() => { let n = 0; return () => `r_${++n}` })(),
  })
  assert.equal(r.ok, true)
  assert.equal(r.reply.kind, 'created')
  assert.equal(r.material.kind, 'created')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply').get().n, 1)
  const mat = db.prepare('SELECT * FROM reply_material').get()
  assert.equal(mat.reply_id, r.reply.reply.id)
  assert.equal(mat.dog_id, owner.id)
  assert.equal(mat.category, '自然风景')
  assert.equal(mat.created_at, '2026-11-29T00:10:00.000Z')
  assert.equal(mat.revoked_at, null)
  assert.equal(mat.consumed_trip_id, null)
  const proc = db.prepare('SELECT * FROM reply_material_processing').get()
  assert.equal(proc.state, 'materialized')
  assert.equal(proc.reason, null)
  assert.equal(proc.attempt_count, 1)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('B8-3 exchange source: material belongs to receiving dog, undelivered refused before reply', t => {
  const { db, owner } = fixture(t)
  const r = submit(db, owner, sourceOf('exchange'), '老城区的街边小店有意思')
  assert.equal(r.ok, true)
  assert.equal(r.material.kind, 'created')
  assert.equal(db.prepare('SELECT dog_id FROM reply_material').get().dog_id, owner.id)
  // 未送达 exchange：锁内 source guard 在写 reply 之前拒绝（R3），reply 与材料都不写。
  insertExchange(db, 'ex-pending', 'dog_peer', owner.id, 1, { kind: 'gift', giftName: '纸船' }, '2026-11-29T00:00:00Z')
  const blocked = submit(db, owner, { kind: 'exchange', id: 'ex-pending' }, '想看秋天的树')
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'CONFLICT')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 1)
  assert.equal(db.prepare("SELECT COUNT(*) n FROM reply WHERE exchange_id='ex-pending'").get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material_processing').get().n, 1)
})

test('B8-3 malformed blocked-topic JSON fails closed as source-unavailable, keeps reply and is retryable', t => {
  const { db, owner } = fixture(t)
  // A reader 对坏 JSON fail closed（CONFLICT），写桥不得把它伪装成 blocked 跳过。
  db.prepare("UPDATE dog SET blocked_topics='[42]' WHERE id=?").run(owner.id)
  const first = submit(db, owner, sourceOf('invitation'), '我想看秋天的树')
  assert.equal(first.ok, true)
  assert.equal(first.material.kind, 'failed')
  assert.equal(first.material.reason, 'source-unavailable')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 0)
  assert.ok(db.prepare("SELECT 1 FROM reply WHERE invitation_id='inv-1'").get())
  const ledger = db.prepare("SELECT state,reason,attempt_count FROM reply_material_processing WHERE reply_id=?")
    .get(first.reply.reply.id)
  assert.equal(ledger.state, 'failed')
  assert.equal(ledger.reason, 'source-unavailable')
  assert.equal(ledger.attempt_count, 1)
  // 修复屏蔽规则后重放同一 reply：真实创建材料，不写第二条 reply。
  db.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run('[]', owner.id)
  const retry = submit(db, owner, sourceOf('invitation'), '任意正文')
  assert.equal(retry.ok, true)
  assert.equal(retry.reply.kind, 'duplicate')
  assert.equal(retry.material.kind, 'created')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply').get().n, 1)
})

test('B8-3 duplicate replay returns real stored material, never refreshes createdAt or changes dog', t => {
  const { db, owner } = fixture(t)
  let n = 0
  const deps = { now: () => new Date('2026-11-29T00:10:00Z'), newId: () => `r_${++n}` }
  const first = submit(db, owner, sourceOf('invitation'), '我想看秋天的树', deps)
  const at = db.prepare('SELECT created_at FROM reply_material').get().created_at
  const second = submit(db, owner, sourceOf('invitation'), '带新正文也不能改旧材料', {
    now: () => new Date('2026-11-29T09:00:00Z'), newId: () => 'r_should_not_be_used',
  })
  assert.equal(second.ok, true)
  assert.equal(second.reply.kind, 'duplicate')
  assert.equal(second.material.kind, 'replayed')
  assert.equal(second.material.material.createdAt, at)
  assert.equal(second.material.material.text, first.material.material.text)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 1)
})

test('B8-3 concurrent same reply yields exactly one material and one reply row', async t => {
  const { db, path, owner } = fixture(t)
  // 用两个 OS 进程并发提交同一来源，验证最终只有一行 reply 与一行 material。
  const { spawn } = await import('node:child_process')
  const results = await Promise.all([0, 1].map(() => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { openDatabase } from './lib/db/bootstrap.ts';
      import { b8Migrations } from './lib/db/migrations-b8.ts';
      import { resolveAuthContext } from './lib/auth/session.ts';
      import { submitReplyInTransaction } from './lib/replies/submit.ts';
      const [path, cookie] = JSON.parse(process.argv[1]);
      const db = openDatabase(path, b8Migrations);
      try {
        const request = new Request('http://local.test', { headers: { cookie } });
        const result = submitReplyInTransaction(db, {
          request, initialAuth: resolveAuthContext(request, db),
          source: { kind: 'invitation', id: 'inv-1' }, text: '我想看秋天的树', photoUrl: null,
        });
        console.log(JSON.stringify(result));
      } finally { db.close(); }
    `, JSON.stringify([path, owner.cookie])], { windowsHide: true })
    let out = '', err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)))
  })))
  for (const r of results) assert.equal(r.ok, true)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 1)
})

test('B8-3 session revoked between initial auth and transaction is refused, no reply/material', t => {
  const { db, owner } = fixture(t)
  const initialAuth = auth(owner, db)
  // 模拟读 body 期间会话被撤销：初验快照仍有效，但事务内实时复验失败。
  revokeSession(request(owner), db)
  const result = submitReplyInTransaction(db, {
    request: request(owner), source: sourceOf('invitation'), text: '我想看秋天的树', photoUrl: null, initialAuth,
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'UNAUTHORIZED')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 0)
})

test('B8-3 wrong owner / wrong dog are refused before any reply write', t => {
  const { db, owner, peer } = fixture(t)
  // R3 纠正：错主人（peer 会话回应 owner 邀请）必须在写 reply 前拒绝，不得留下 reply。
  const wrong = submit(db, peer, sourceOf('invitation'), '我想看秋天的树')
  assert.equal(wrong.ok, false)
  assert.equal(wrong.code, 'NOT_FOUND')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 0)
  // 错狗：owner 会话回应归属 other owner 的 invitation。
  const foreign = ownedDog(db, 'dog_foreign')
  assert.notEqual(foreign.sessionId, owner.sessionId)
  db.prepare('INSERT INTO invitation(id,dog_id,text,created_at) VALUES (?,?,?,?)')
    .run('inv-foreign', 'dog_foreign', '秋天的树', '2026-11-29T00:00:00Z')
  const wrongDog = submit(db, owner, { kind: 'invitation', id: 'inv-foreign' }, '我想看秋天的树')
  assert.equal(wrongDog.ok, false)
  assert.equal(wrongDog.code, 'NOT_FOUND')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply').get().n, 0)
})

test('B8-3 blocked topic at material time skips material but keeps reply', t => {
  const { db, owner } = fixture(t)
  db.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run('["秋天"]', owner.id)
  const r = submit(db, owner, sourceOf('invitation'), '我想看秋天的树')
  assert.equal(r.ok, true)
  assert.equal(r.material.kind, 'skipped')
  assert.equal(r.material.reason, 'blocked')
  assert.ok(db.prepare("SELECT 1 FROM reply WHERE invitation_id='inv-1'").get())
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 0)
  assert.equal(db.prepare('SELECT state,reason FROM reply_material_processing').get().state, 'skipped')
})

test('B8-3 filler and pure-photo replies keep reply but skip material with reason', t => {
  const { db, owner } = fixture(t)
  const filler = submit(db, owner, sourceOf('invitation'), '好的，谢谢')
  assert.equal(filler.ok, true)
  assert.equal(filler.material.kind, 'skipped')
  assert.equal(filler.material.reason, 'no-searchable-intent')
  // 纯照片（text=null、有 photoUrl）——材料层按无文字跳过，照片不进搜索词。
  const photo = submitReplyInTransaction(db, {
    request: request(owner), source: { kind: 'invitation', id: 'inv-photo' },
    text: null, photoUrl: 'photo.png', initialAuth: auth(owner, db),
  })
  assert.equal(photo.ok, true)
  assert.equal(photo.material.kind, 'skipped')
  assert.equal(photo.material.reason, 'no-searchable-intent')
})

test('B8-3 failed material is retryable and replay after revoke does not revive', t => {
  const { db, owner } = fixture(t)
  db.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run('["秋天"]', owner.id)
  const first = submit(db, owner, sourceOf('invitation'), '我想看秋天的树')
  assert.equal(first.material.kind, 'skipped')
  // 撤销屏蔽后重放同一 reply：材料应真实创建（可重试）。
  db.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run('[]', owner.id)
  const retry = submit(db, owner, sourceOf('invitation'), '任意正文')
  assert.equal(retry.ok, true)
  assert.equal(retry.reply.kind, 'duplicate')
  assert.equal(retry.material.kind, 'created')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 1)
  // 撤销材料后重放不复活。
  db.prepare("UPDATE reply_material SET revoked_at='2026-11-29T10:00:00Z' WHERE reply_id=?")
    .run(retry.material.material.replyId)
  const afterRevoke = submit(db, owner, sourceOf('invitation'), '再放一次')
  assert.equal(afterRevoke.material.kind, 'replayed')
  assert.equal(afterRevoke.material.material.revokedAt, '2026-11-29T10:00:00Z')
})

// ---- R1 默认 schema8 兼容：无材料表时 reply 首次/重复仍真实成功，不访问新表 ----
function legacyFixture(t) {
  const { db } = mailboxDatabase(t, migrations) // 默认迁移链，版本8，无 reply_material
  const owner = ownedDog(db, 'dog_legacy')
  const peer = ownedDog(db, 'dog_legacy_peer')
  db.prepare('INSERT INTO invitation(id,dog_id,text,created_at) VALUES (?,?,?,?)')
    .run('inv-legacy', owner.id, '秋天的树', '2026-11-29T00:00:00Z')
  insertExchange(db, 'ex-legacy', peer.id, owner.id, 1,
    { kind: 'find', findTitle: '街边小店' }, '2026-11-29T00:00:00Z')
  db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run('2026-11-29T00:01:00Z', 'ex-legacy')
  return { db, owner }
}

test('B8-3 R1 default schema8: reply first/duplicate succeed with no material table or field', t => {
  const { db, owner } = legacyFixture(t)
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reply_material'").get(), undefined)
  const first = submit(db, owner, { kind: 'invitation', id: 'inv-legacy' }, '我想看秋天的树')
  assert.equal(first.ok, true)
  assert.equal(first.reply.kind, 'created')
  assert.equal(first.material, undefined) // 默认 schema8 不返回 material 字段
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply').get().n, 1)
  const again = submit(db, owner, { kind: 'invitation', id: 'inv-legacy' }, '换正文也不改')
  assert.equal(again.ok, true)
  assert.equal(again.reply.kind, 'duplicate')
  assert.equal(again.material, undefined)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply').get().n, 1)
  // exchange 路径同样兼容，首次 replied_at 保留。
  const ex = submit(db, owner, { kind: 'exchange', id: 'ex-legacy' }, '街边小店想去')
  assert.equal(ex.ok, true)
  assert.equal(ex.reply.kind, 'created')
  assert.equal(ex.material, undefined)
  assert.ok(db.prepare('SELECT replied_at FROM exchange WHERE id=?').get('ex-legacy').replied_at)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('B8-3 R1 default schema8: wrong owner still refused before reply', t => {
  const { db, owner } = legacyFixture(t)
  const peer = ownedDog(db, 'dog_legacy_foreign')
  const wrong = submit(db, peer, { kind: 'invitation', id: 'inv-legacy' }, '我想看秋天的树')
  assert.equal(wrong.ok, false)
  assert.equal(wrong.code, 'NOT_FOUND')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply').get().n, 0)
  assert.ok(owner)
})

// ---- R2 existing 回放必须先经当前 Request/source 授权 ----
test('B8-3 R2 revoked session helper call cannot replay existing material text or dogId', t => {
  const { db, owner } = fixture(t)
  const first = submit(db, owner, sourceOf('invitation'), '我想看秋天的树')
  assert.equal(first.material.kind, 'created')
  const replyId = first.reply.reply.id
  // 撤销会话后，直接调 helper（模拟绕过 HTTP 外层）也拿不到材料。
  revokeSession(request(owner), db)
  db.exec('BEGIN IMMEDIATE')
  let result
  let threw = false
  try {
    result = materializeReplyInTransaction(db, { request: request(owner), replyId })
  } catch {
    threw = true
  }
  db.exec('ROLLBACK')
  assert.equal(threw, false)
  assert.equal(result.kind, 'failed')
  assert.equal(result.reason, 'source-unavailable')
  assert.equal('material' in result, false)
  // 库中存量未被刷新。
  const before = db.prepare('SELECT created_at FROM reply_material WHERE reply_id=?').get(replyId).created_at
  assert.equal(before, first.material.material.createdAt)
})

test('B8-3 R2 wrong owner helper call cannot replay material via different session', t => {
  const { db, owner, peer } = fixture(t)
  const first = submit(db, owner, sourceOf('invitation'), '我想看秋天的树')
  assert.equal(first.material.kind, 'created')
  const replyId = first.reply.reply.id
  db.exec('BEGIN IMMEDIATE')
  const wrong = materializeReplyInTransaction(db, { request: request(peer), replyId })
  db.exec('ROLLBACK')
  assert.equal(wrong.kind, 'failed')
  assert.equal(wrong.reason, 'source-unavailable')
  assert.equal('material' in wrong, false)
})

// ---- R4 ledger 写入可观测 + 真实注入失败后重试 ----
test('B8-3 R4 material INSERT failure keeps reply and records failed/write-failed ledger', t => {
  const { db, owner } = fixture(t)
  // 注入：用触发器让 reply_material 的 INSERT 永远失败，模拟真实写库失败（不是 blocked/unblocked）。
  db.exec(`CREATE TRIGGER fail_material_insert BEFORE INSERT ON reply_material
    BEGIN SELECT RAISE(ABORT, 'injected material failure'); END`)
  const first = submit(db, owner, sourceOf('invitation'), '我想看秋天的树')
  assert.equal(first.ok, true)
  assert.equal(first.reply.kind, 'created')
  assert.equal(first.material.kind, 'failed')
  assert.equal(first.material.reason, 'write-failed')
  assert.equal(first.material.ledger, 'recorded') // processing 表仍写成
  assert.ok(db.prepare("SELECT 1 FROM reply WHERE invitation_id='inv-1'").get())
  assert.equal(db.prepare('SELECT state,reason FROM reply_material_processing').get().state, 'failed')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 0)
  // 撤销注入后，真实重试同一 reply：只生成一份材料，不写第二条 reply。
  db.exec('DROP TRIGGER fail_material_insert')
  const retry = submit(db, owner, sourceOf('invitation'), '任意正文')
  assert.equal(retry.ok, true)
  assert.equal(retry.reply.kind, 'duplicate')
  assert.equal(retry.material.kind, 'created')
  assert.equal(retry.material.ledger, 'recorded')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 1)
})

test('B8-3 R4 ledger write failure is observable as unrecorded and reply is not lost', t => {
  const { db, owner } = fixture(t)
  db.exec(`CREATE TRIGGER fail_processing_insert BEFORE INSERT ON reply_material_processing
    BEGIN SELECT RAISE(ABORT, 'injected ledger failure'); END`)
  const first = submit(db, owner, sourceOf('invitation'), '我想看秋天的树')
  assert.equal(first.ok, true)
  assert.equal(first.material.kind, 'created')
  assert.equal(first.material.ledger, 'unrecorded') // 不吞错后称持久可追踪
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material_processing').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 1)
})

// ---- R4 遗留 P2：material 成功但 ledger 失败，恢复后 duplicate 幂等补账 ----
test('B8-3 R4 existing branch backfills missing ledger after recovery without touching material', t => {
  const { db, owner } = fixture(t)
  db.exec(`CREATE TRIGGER fail_processing_insert BEFORE INSERT ON reply_material_processing
    BEGIN SELECT RAISE(ABORT, 'injected ledger failure'); END`)
  const first = submit(db, owner, sourceOf('invitation'), '我想看秋天的树', {
    now: () => new Date('2026-11-29T00:10:00Z'), newId: () => 'mat-backfill',
  })
  assert.equal(first.material.kind, 'created')
  assert.equal(first.material.ledger, 'unrecorded')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material_processing').get().n, 0)
  const matBefore = db.prepare('SELECT * FROM reply_material WHERE reply_id=?').get(first.reply.reply.id)
  // 恢复数据库，同一会话、同一原来源重放。
  db.exec('DROP TRIGGER fail_processing_insert')
  const retry = submit(db, owner, sourceOf('invitation'), '换正文也不改旧材料', {
    now: () => new Date('2026-11-29T09:00:00Z'), newId: () => 'mat-should-not-be-used',
  })
  assert.equal(retry.reply.kind, 'duplicate')
  assert.equal(retry.material.kind, 'replayed')
  assert.equal(retry.material.ledger, 'recorded') // 补账成功
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply').get().n, 1)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 1)
  const matAfter = db.prepare('SELECT * FROM reply_material WHERE reply_id=?').get(first.reply.reply.id)
  assert.deepEqual(matAfter, matBefore) // id/text/dog/createdAt/revoked/consumed 全不变
  const ledger = db.prepare('SELECT * FROM reply_material_processing WHERE reply_id=?').get(first.reply.reply.id)
  assert.equal(ledger.state, 'materialized')
  assert.equal(ledger.reason, null)
  assert.equal(ledger.attempt_count, 1)
  // 再重放一次：已有正确台账，不刷新 attempt/updatedAt。
  const third = submit(db, owner, sourceOf('invitation'), '再放一次', {
    now: () => new Date('2026-11-30T09:00:00Z'),
  })
  assert.equal(third.material.ledger, 'recorded')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material_processing').get().n, 1)
  assert.deepEqual(db.prepare('SELECT * FROM reply_material_processing WHERE reply_id=?').get(first.reply.reply.id), ledger)
})

test('B8-3 R4 existing backfill still failing stays unrecorded, no material rebuilt', t => {
  const { db, owner } = fixture(t)
  db.exec(`CREATE TRIGGER fail_processing_insert BEFORE INSERT ON reply_material_processing
    BEGIN SELECT RAISE(ABORT, 'injected ledger failure'); END`)
  const first = submit(db, owner, sourceOf('invitation'), '我想看秋天的树')
  assert.equal(first.material.kind, 'created')
  assert.equal(first.material.ledger, 'unrecorded')
  const matBefore = db.prepare('SELECT * FROM reply_material').get()
  // trigger 仍未撤销：重复提交仍补不上账，但材料/ reply 不动。
  const retry = submit(db, owner, sourceOf('invitation'), '任意正文')
  assert.equal(retry.material.kind, 'replayed')
  assert.equal(retry.material.ledger, 'unrecorded')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material_processing').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply').get().n, 1)
  assert.deepEqual(db.prepare('SELECT * FROM reply_material').get(), matBefore)
  // 恢复后再放才补账成功。
  db.exec('DROP TRIGGER fail_processing_insert')
  const recovered = submit(db, owner, sourceOf('invitation'), '任意正文')
  assert.equal(recovered.material.ledger, 'recorded')
  assert.equal(db.prepare('SELECT * FROM reply_material_processing').get().state, 'materialized')
})

// ---- P2 遗留：授权失败的 helper 不得写他人/空台账 ----
test('B8-3 R4 wrong-owner and revoked helper calls never mutate another owner ledger', t => {
  const { db, owner, peer } = fixture(t)
  const first = submit(db, owner, sourceOf('invitation'), '我想看秋天的树')
  assert.equal(first.material.kind, 'created')
  const replyId = first.reply.reply.id
  const before = db.prepare('SELECT * FROM reply_material_processing WHERE reply_id=?').get(replyId)
  assert.equal(before.state, 'materialized')
  assert.equal(before.attempt_count, 1)
  // 另一真实有效 owner 会话直接调 helper：reader 拒绝后不得借 fallback 改原台账。
  db.exec('BEGIN IMMEDIATE')
  const wrong = materializeReplyInTransaction(db, { request: request(peer), replyId })
  db.exec('ROLLBACK')
  assert.equal(wrong.kind, 'failed')
  assert.equal(wrong.ledger, 'unrecorded')
  assert.deepEqual(db.prepare('SELECT * FROM reply_material_processing WHERE reply_id=?').get(replyId), before)
  // 撤销主人会话后同样不改台账，也不泄漏材料。
  revokeSession(request(owner), db)
  db.exec('BEGIN IMMEDIATE')
  const revoked = materializeReplyInTransaction(db, { request: request(owner), replyId })
  db.exec('ROLLBACK')
  assert.equal(revoked.kind, 'failed')
  assert.equal(revoked.ledger, 'unrecorded')
  assert.equal('material' in revoked, false)
  assert.deepEqual(db.prepare('SELECT * FROM reply_material_processing WHERE reply_id=?').get(replyId), before)
})

// ---- A 取证要求：真实两连接持锁窗口，锁内复核来源变更；SUBMITTING 在 BEGIN 前，
//      故不冒称"已观测 busy 等待"，改由独立连接 busy_timeout=0 显式探测锁被持有 ----
function spawnProbe(code, arg) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, JSON.stringify(arg)], {
    windowsHide: true, cwd: process.cwd(),
  })
  let out = '', err = ''
  child.stdout.on('data', d => { out += d })
  child.stderr.on('data', d => { err += d })
  return { child, out: () => out, err: () => err }
}

async function waitMarker(probe, marker, timeoutMs = 20000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (probe.out().includes(marker)) return
    await delay(20)
  }
  throw new Error(`timeout waiting ${marker}: ${probe.out()} ${probe.err()}`)
}

const HOLDER_CODE = `
import { openDatabase } from './lib/db/bootstrap.ts'
import { b8Migrations } from './lib/db/migrations-b8.ts'
const [path, sql] = JSON.parse(process.argv[1])
const db = openDatabase(path, b8Migrations)
db.exec('BEGIN IMMEDIATE')
process.stdout.write('LOCKED\\n')
await new Promise(resolve => process.stdin.once('data', resolve))
db.exec(sql)
db.exec('COMMIT')
process.stdout.write('COMMITTED\\n')
db.close()
`

const WAITER_CODE = `
import { DatabaseSync } from 'node:sqlite'
import { openDatabase } from './lib/db/bootstrap.ts'
import { b8Migrations } from './lib/db/migrations-b8.ts'
import { resolveAuthContext } from './lib/auth/session.ts'
import { submitReplyInTransaction } from './lib/replies/submit.ts'
const [path, cookie, source] = JSON.parse(process.argv[1])
const db = openDatabase(path, b8Migrations)  // 必须先于持锁方打开，避免 initializeDatabase 自己等锁
const request = new Request('http://local.test/api/replies', { headers: { cookie } })
const initialAuth = resolveAuthContext(request, db)
process.stdout.write('AUTHED\\n')
await new Promise(resolve => process.stdin.once('data', resolve))
// SUBMITTING 仅表示初验完成、调用 submit 之前（真正 BEGIN IMMEDIATE 由 submit 内部发起），
// 不把它当作已观测 busy 等待。另起独立连接用 busy_timeout=0 明确探测写锁是否仍被他人持有。
process.stdout.write('SUBMITTING\\n')
let lockHeld = false
try {
  const probe = new DatabaseSync(path)
  probe.exec('PRAGMA busy_timeout=0')
  try {
    probe.exec('BEGIN IMMEDIATE')
    probe.exec('ROLLBACK')
  } catch (e) {
    lockHeld = /BUSY|locked/i.test(String(e))
  }
  probe.close()
} catch (e) {
  lockHeld = /BUSY|locked/i.test(String(e))
}
process.stdout.write('LOCK_PROBE ' + JSON.stringify({ lockHeld }) + '\\n')
const result = submitReplyInTransaction(db, {
  request, initialAuth, source, text: '我想看秋天的树', photoUrl: null,
})
process.stdout.write('RESULT ' + JSON.stringify(result) + '\\n')
db.close()
`

async function runLockRace(t, { mutateSql, source, expectedCode }) {
  const { db, path, owner } = fixture(t)
  // 等待方先开库并完成事务外初验；持锁方随后 BEGIN IMMEDIATE。
  const waiter = spawnProbe(WAITER_CODE, [path, owner.cookie, source])
  let holder
  try {
    await waitMarker(waiter, 'AUTHED')
    holder = spawnProbe(HOLDER_CODE, [path, mutateSql])
    await waitMarker(holder, 'LOCKED')
    // SUBMITTING 只是初验完成、调用 submit 之前的点，不能当作已观测 busy 等待。
    // 等待方另起独立连接以 busy_timeout=0 显式探测：此刻写锁确实被持锁方持有（真实 BUSY），
    // 断言该取证后再让持锁方 COMMIT，随后等待方的 submit 在真实持锁窗口内完成源复核。
    waiter.child.stdin.write('go\n')
    await waitMarker(waiter, 'SUBMITTING')
    await waitMarker(waiter, 'LOCK_PROBE ')
    const probeLine = waiter.out().split('\n').find(s => s.startsWith('LOCK_PROBE '))
    assert.ok(probeLine, `waiter produced no LOCK_PROBE: ${waiter.out()} ${waiter.err()}`)
    const lockProbe = JSON.parse(probeLine.slice('LOCK_PROBE '.length))
    assert.equal(lockProbe.lockHeld, true, 'independent connection must observe a real held write lock')
    holder.child.stdin.write('go\n')
    await waitMarker(holder, 'COMMITTED')
    await waitMarker(waiter, 'RESULT ')
    const line = waiter.out().split('\n').find(s => s.startsWith('RESULT '))
    assert.ok(line, `waiter produced no RESULT: ${waiter.out()} ${waiter.err()}`)
    const result = JSON.parse(line.slice('RESULT '.length))
    assert.equal(result.ok, false)
    assert.equal(result.code, expectedCode)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM reply').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material_processing').get().n, 0)
  } finally {
    waiter.child.kill()
    holder.child.kill()
    db.close()
  }
}

test('B8-3 real two-connection held-lock window: invitation owner changed while writer holds lock', async t => {
  // 持锁方持有写锁（独立连接显式探到 BUSY），期间把邀请改到别人名下；等待方随后进入
  // submit 内部 BEGIN IMMEDIATE，锁内 guard 必须拒写。不宣称已观测等待方自身 busy 等待时长。
  await runLockRace(t, {
    mutateSql: "UPDATE invitation SET dog_id='dog_peer' WHERE id='inv-1'",
    source: { kind: 'invitation', id: 'inv-1' },
    expectedCode: 'NOT_FOUND',
  })
})

test('B8-3 real two-connection held-lock window: exchange arrival changed while writer holds lock', async t => {
  await runLockRace(t, {
    mutateSql: "UPDATE exchange SET delivered_at=NULL WHERE id='ex-1'",
    source: { kind: 'exchange', id: 'ex-1' },
    expectedCode: 'CONFLICT',
  })
})

test('B8-3 R4 unauthorized helper does not create ledger when none exists', t => {
  const { db, owner, peer } = fixture(t)
  db.exec(`CREATE TRIGGER fail_processing_insert BEFORE INSERT ON reply_material_processing
    BEGIN SELECT RAISE(ABORT, 'injected ledger failure'); END`)
  const first = submit(db, owner, sourceOf('invitation'), '我想看秋天的树')
  assert.equal(first.material.ledger, 'unrecorded')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material_processing').get().n, 0)
  db.exec('DROP TRIGGER fail_processing_insert')
  // 错 owner 直接调 helper：空台账也不得被他人请求创建。
  db.exec('BEGIN IMMEDIATE')
  const wrong = materializeReplyInTransaction(db, { request: request(peer), replyId: first.reply.reply.id })
  db.exec('ROLLBACK')
  assert.equal(wrong.ledger, 'unrecorded')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material_processing').get().n, 0)
  // 合法主人仍可补账恢复。
  const recovered = submit(db, owner, sourceOf('invitation'), '任意正文')
  assert.equal(recovered.material.ledger, 'recorded')
  assert.equal(db.prepare('SELECT * FROM reply_material_processing').get().state, 'materialized')
})

// A 12-01 证据收口项1：现有授权失败测试先 ROLLBACK 再比台账，会掩盖事务内误写。
// 上面两条现断言原样保留；本测试新增四组合（有账/无账 × 错owner/撤销），
// 在 helper 调用后【事务内】与【COMMIT 后】分别比较，两处都不许改动他人台账。
test('B8-3 R4 evidence: unauthorized helper leaves ledger unchanged in-transaction and after COMMIT (seeded/unseeded x wrong-owner/revoked)', t => {
  for (const seeded of [true, false]) {
    for (const mode of ['wrong-owner', 'revoked']) {
      const { db, owner, peer } = fixture(t)
      let first
      if (seeded) {
        first = submit(db, owner, sourceOf('invitation'), '我想看秋天的树')
        assert.equal(first.material.kind, 'created')
      } else {
        // 无账场景：注入 ledger INSERT 失败，令材料成功但台账 0 行（不删材料，避开 A11 preserve-history 约束）。
        db.exec(`CREATE TRIGGER fail_processing_insert BEFORE INSERT ON reply_material_processing
          BEGIN SELECT RAISE(ABORT, 'injected ledger failure'); END`)
        first = submit(db, owner, sourceOf('invitation'), '我想看秋天的树')
        db.exec('DROP TRIGGER fail_processing_insert')
        assert.equal(first.material.kind, 'created')
        assert.equal(first.material.ledger, 'unrecorded')
      }
      const replyId = first.reply.reply.id
      const snapshot = () => db.prepare('SELECT * FROM reply_material_processing WHERE reply_id=?').get(replyId) ?? null
      const before = snapshot()
      assert.equal(before !== null, seeded, `seeded=${seeded}: prepared ledger mismatch`)
      if (mode === 'revoked') revokeSession(request(owner), db)
      const actor = mode === 'wrong-owner' ? peer : owner

      db.exec('BEGIN IMMEDIATE')
      const result = materializeReplyInTransaction(db, { request: request(actor), replyId })
      // 事务内立即比较：若 helper 在事务内误写，ROLLBACK 之前的这里就能抓到。
      assert.deepEqual(snapshot(), before, `${mode}/seeded=${seeded}: ledger changed inside transaction`)
      assert.equal(result.kind, 'failed')
      assert.equal(result.reason, 'source-unavailable')
      assert.equal(result.ledger, 'unrecorded')
      assert.equal('material' in result, false)
      // COMMIT 后比较：确认持久化后同样没有他人台账写入。
      db.exec('COMMIT')
      assert.deepEqual(snapshot(), before, `${mode}/seeded=${seeded}: ledger changed after COMMIT`)
    }
  }
})
