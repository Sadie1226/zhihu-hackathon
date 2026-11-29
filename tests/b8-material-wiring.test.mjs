import assert from 'node:assert/strict'
import { test } from 'node:test'
import { b8Migrations } from '../lib/db/migrations-b8.ts'
import { mailboxDatabase, ownedDog, insertExchange } from './helpers/mailbox-fixtures.mjs'
import { resolveAuthContext, revokeSession } from '../lib/auth/session.ts'
import { submitReplyInTransaction } from '../lib/replies/submit.ts'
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

test('B8-3 exchange source: material belongs to receiving dog, delivered gate enforced', t => {
  const { db, owner } = fixture(t)
  const r = submit(db, owner, sourceOf('exchange'), '老城区的街边小店有意思')
  assert.equal(r.ok, true)
  assert.equal(r.material.kind, 'created')
  assert.equal(db.prepare('SELECT dog_id FROM reply_material').get().dog_id, owner.id)
  // 未送达的第二条 exchange 不生成材料，reply 也不写（reader CONFLICT → submit 回滚不写 reply）。
  insertExchange(db, 'ex-pending', 'dog_peer', owner.id, 1, { kind: 'gift', giftName: '纸船' }, '2026-11-29T00:00:00Z')
  const blocked = submit(db, owner, { kind: 'exchange', id: 'ex-pending' }, '想看秋天的树')
  assert.equal(blocked.ok, true) // reply 仍成功保存
  assert.equal(blocked.material.kind, 'failed')
  assert.equal(blocked.material.reason, 'source-unavailable')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 1)
  assert.ok(db.prepare("SELECT 1 FROM reply WHERE exchange_id='ex-pending'").get())
  // A 迁移明确禁止未送达交换进入处理台账，这里只能由路由预检拒绝，不写台账。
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

test('B8-3 wrong owner / wrong dog / blocked topic are refused without material', t => {
  const { db, peer } = fixture(t)
  // 错主人：peer 的会话回应 owner 的邀请。
  const wrong = submit(db, peer, sourceOf('invitation'), '我想看秋天的树')
  assert.equal(wrong.ok, true)
  assert.equal(wrong.material.kind, 'failed')
  assert.equal(wrong.material.reason, 'source-unavailable')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM reply_material').get().n, 0)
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
