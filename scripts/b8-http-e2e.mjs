// B8 第3项真实 HTTP 端到端：开发身份登录 → POST /api/replies 两条来源路径 →
// 持久化原 reply/material、幂等重放、失败恢复与反例。受控 fixture 在本地隔离库准备，
// 无外部模型/网络；每次运行使用独立 ID，可在同一库重复执行。
import assert from 'node:assert/strict'
import { openDatabase } from '../lib/db/bootstrap.ts'
import { b8Migrations } from '../lib/db/migrations-b8.ts'
import { resolveAuthContext } from '../lib/auth/session.ts'

const BASE = process.env.B8_BASE ?? 'http://127.0.0.1:3201'
const DB = process.env.DATABASE_PATH
if (!DB) throw new Error('DATABASE_PATH is required')
const run = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
const at = '2026-11-29T00:00:00Z'
const assembly = '{"outfit":null,"cloth":"S02-leaf-cape","accessory":null,"face":"F01-neutral"}'

// 会话必须通过真实 HTTP 登录路由签发；后续只用这个 cookie 调 /api/replies。
const login = await fetch(`${BASE}/api/auth/development`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
})
assert.equal(login.status, 200, await login.text())
const cookie = login.headers.getSetCookie().map(item => item.split(';')[0]).join('; ')
assert.ok(cookie, 'development login did not set a cookie')

const setup = openDatabase(DB, b8Migrations)
const auth = resolveAuthContext(new Request(`${BASE}/api/replies`, { headers: { cookie } }), setup)
assert.ok(auth, 'issued cookie is not recognized by the isolated database')
const ownerId = auth.ownerId

const dogId = `dog_http_${run}`
const peerId = `dog_peer_${run}`
const foreignDogId = `dog_foreign_${run}`
const ids = {
  inv: `inv_http_${run}`,
  invConcurrent: `inv_concurrent_${run}`,
  invBlocked: `inv_blocked_${run}`,
  invFiller: `inv_filler_${run}`,
  invMalformed: `inv_malformed_${run}`,
  invForeign: `inv_foreign_${run}`,
  ex: `ex_http_${run}`,
  exPending: `ex_pending_${run}`,
  exForeign: `ex_foreign_${run}`,
}
for (const [id, sessionId, owner] of [
  [dogId, ownerId, ownerId],
  [peerId, `peer_${run}`, null],
  [foreignDogId, `foreign_${run}`, null],
]) {
  setup.prepare(`INSERT INTO dog(id,session_id,owner_id,personality_tags,assembly,is_sample,created_at)
    VALUES(?,?,?,'["好奇","看物","直给"]',?,0,?)`).run(id, sessionId, owner, assembly, at)
}
for (const id of [ids.inv, ids.invConcurrent, ids.invBlocked, ids.invFiller, ids.invMalformed]) {
  setup.prepare('INSERT INTO invitation(id,dog_id,text,created_at) VALUES(?,?,?,?)')
    .run(id, dogId, '秋天的树', at)
}
setup.prepare('INSERT INTO invitation(id,dog_id,text,created_at) VALUES(?,?,?,?)')
  .run(ids.invForeign, foreignDogId, '秋天的树', at)
const exchange = (id, toDog, deliveredAt) => setup.prepare(
  `INSERT INTO exchange(id,from_dog,to_dog,kind,payload,deliver_after_trip_seq,created_at,delivered_at)
   VALUES(?,?,?,'find',?,1,?,?)`,
).run(id, peerId, toDog, JSON.stringify({ kind: 'find', findTitle: '老城区的街边小店' }), at, deliveredAt)
exchange(ids.ex, dogId, at)
exchange(ids.exPending, dogId, null)
exchange(ids.exForeign, foreignDogId, at)
setup.close()

async function post(body) {
  const res = await fetch(`${BASE}/api/replies`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}
const invitation = id => ({ invitationId: id, text: '我想看秋天的树，带我去看' })
const exchangeBody = id => ({ exchangeId: id, text: '老城区的街边小店我想去看看' })
const count = (db, sql, ...args) => db.prepare(sql).get(...args).n
const repliesFor = (db, column, id) => count(db, `SELECT COUNT(*) n FROM reply WHERE ${column}=?`, id)

let materialForInv
let materialForEx

// 1) invitation 真实 HTTP：原 reply 与材料均持久化，六类中文分类来自原回应。
const inv = await post(invitation(ids.inv))
assert.equal(inv.status, 200, JSON.stringify(inv))
assert.equal(inv.body.reply.invitationId, ids.inv)
assert.equal(inv.body.material.kind, 'created')
assert.equal(inv.body.material.material.category, '自然风景')
assert.equal(inv.body.material.material.dogId, dogId)
materialForInv = inv.body.material.material

// 2) 同来源重复 POST：duplicate + replayed，带新正文也不改旧材料/时间。
const invAgain = await post({ invitationId: ids.inv, text: '换正文也不能改旧材料' })
assert.equal(invAgain.status, 200)
assert.equal(invAgain.body.duplicate, true)
assert.equal(invAgain.body.material.kind, 'replayed')
assert.equal(invAgain.body.material.material.createdAt, materialForInv.createdAt)
assert.equal(invAgain.body.material.material.text, materialForInv.text)

// 3) exchange 真实 HTTP：材料归属收件狗，reply 与 replied_at 首次值保留。
const ex = await post(exchangeBody(ids.ex))
assert.equal(ex.status, 200, JSON.stringify(ex))
assert.equal(ex.body.reply.exchangeId, ids.ex)
assert.equal(ex.body.material.kind, 'created')
assert.equal(ex.body.material.material.dogId, dogId)
materialForEx = ex.body.material.material
const exReplay = await post(exchangeBody(ids.ex))
assert.equal(exReplay.body.duplicate, true)
assert.equal(exReplay.body.reply.createdAt, ex.body.reply.createdAt)

// 4) 反例：错 owner / 错狗 / 未送达均在写 reply 前拒绝。
const wrongOwner = await post(invitation(ids.invForeign))
assert.equal(wrongOwner.status, 404, JSON.stringify(wrongOwner))
const wrongDog = await post(exchangeBody(ids.exForeign))
assert.equal(wrongDog.status, 404, JSON.stringify(wrongDog))
const pending = await post(exchangeBody(ids.exPending))
assert.equal(pending.status, 409, JSON.stringify(pending))

// 5) 屏蔽变化：先 skipped/blocked 保留 reply，撤销屏蔽后重放同 reply 真实创建材料。
const db = openDatabase(DB, b8Migrations)
db.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run('["秋天"]', dogId)
const blocked = await post(invitation(ids.invBlocked))
assert.equal(blocked.status, 200, JSON.stringify(blocked))
assert.equal(blocked.body.material.kind, 'skipped')
assert.equal(blocked.body.material.reason, 'blocked')
assert.equal(repliesFor(db, 'invitation_id', ids.invBlocked), 1)
assert.equal(repliesFor(db, 'invitation_id', ids.invBlocked) > 0, true)
db.close()

const db2 = openDatabase(DB, b8Migrations)
db2.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run('[]', dogId)
db2.close()
const retry = await post({ invitationId: ids.invBlocked, text: '任意正文' })
assert.equal(retry.status, 200)
assert.equal(retry.body.duplicate, true)
assert.equal(retry.body.material.kind, 'created')
assert.equal(retry.body.material.material.dogId, dogId)

// 6) 坏屏蔽 JSON：fail closed 为 failed/source-unavailable，保留 reply，修好后真实重试。
const db3 = openDatabase(DB, b8Migrations)
db3.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run('[42]', dogId)
db3.close()
const badJson = await post(invitation(ids.invMalformed))
assert.equal(badJson.status, 200, JSON.stringify(badJson))
assert.equal(badJson.body.material.kind, 'failed')
assert.equal(badJson.body.material.reason, 'source-unavailable')
const db4 = openDatabase(DB, b8Migrations)
const badLedger = db4.prepare('SELECT state,reason FROM reply_material_processing WHERE reply_id=?')
  .get(badJson.body.reply.id)
assert.equal(badLedger?.state, 'failed')
assert.equal(badLedger?.reason, 'source-unavailable')
db4.prepare('UPDATE dog SET blocked_topics=? WHERE id=?').run('[]', dogId)
db4.close()
const badRetry = await post({ invitationId: ids.invMalformed, text: '任意正文' })
assert.equal(badRetry.body.material.kind, 'created')

// 7) 寒暄：reply 保留、材料按固定原因跳过；照片不进搜索词由专项测试覆盖。
const filler = await post({ invitationId: ids.invFiller, text: '好的，谢谢' })
assert.equal(filler.status, 200)
assert.equal(filler.body.material.kind, 'skipped')
assert.equal(filler.body.material.reason, 'no-searchable-intent')

// 8) 同来源并发 POST：最终只有一份 reply 与一份 material。
const concurrent = await Promise.all([
  post(invitation(ids.invConcurrent)), post(invitation(ids.invConcurrent)),
])
assert.ok(concurrent.every(item => item.status === 200))
assert.equal(concurrent.filter(item => item.body.duplicate === true).length, 1)

// 9) 撤销材料后重放：返回真实存量，不复活、不换狗、不新增行。
const db5 = openDatabase(DB, b8Migrations)
const revokedAt = '2026-11-29T10:00:00Z'
db5.prepare('UPDATE reply_material SET revoked_at=? WHERE reply_id=?')
  .run(revokedAt, inv.body.reply.id)
db5.close()
const afterRevoke = await post(invitation(ids.inv))
assert.equal(afterRevoke.body.material.kind, 'replayed')
assert.equal(afterRevoke.body.material.material.revokedAt, revokedAt)

// 10) 库核验：只对本次 run 的行断言，避免重复运行相互干扰。
const check = openDatabase(DB, b8Migrations)
assert.equal(repliesFor(check, 'invitation_id', ids.inv), 1)
assert.equal(repliesFor(check, 'exchange_id', ids.ex), 1)
assert.equal(count(check, 'SELECT COUNT(*) n FROM reply_material WHERE reply_id=?', inv.body.reply.id), 1)
assert.equal(count(check, 'SELECT COUNT(*) n FROM reply_material WHERE reply_id=?', ex.body.reply.id), 1)
assert.equal(count(check, 'SELECT COUNT(*) n FROM reply_material WHERE reply_id=?', blocked.body.reply.id), 1)
assert.equal(count(check, 'SELECT COUNT(*) n FROM reply_material WHERE reply_id=?', badJson.body.reply.id), 1)
assert.equal(repliesFor(check, 'invitation_id', ids.invForeign), 0)
assert.equal(repliesFor(check, 'exchange_id', ids.exForeign), 0)
assert.equal(repliesFor(check, 'exchange_id', ids.exPending), 0)
assert.equal(repliesFor(check, 'invitation_id', ids.invConcurrent), 1)
assert.equal(count(check, 'SELECT COUNT(*) n FROM reply_material_processing WHERE state=?', 'materialized') >= 2, true)
assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(), [])
check.close()

console.log(JSON.stringify({
  ok: true, run, evidence: 'HTTP development login + real POST /api/replies + isolated SQLite schema10',
  invitation: inv.body.material.kind, exchange: ex.body.material.kind,
  duplicate: invAgain.body.material.kind, blockedRetry: retry.body.material.kind,
  badJsonRetry: badRetry.body.material.kind, filler: filler.body.material.reason,
  concurrentReplies: 1, revokedReplay: afterRevoke.body.material.material.revokedAt === revokedAt,
  rejected: { wrongOwner: 404, wrongDog: 404, undelivered: 409 },
}))
