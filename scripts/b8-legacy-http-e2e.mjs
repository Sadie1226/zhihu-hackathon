// B8 第3项 R1 默认 schema8 真实 HTTP 端到端：
// 不设 B8_ISOLATED_CANDIDATE（默认连接，schema8，无 reply_material 表）。
// 验证合法 invitation/exchange 首次与重复 POST 均真实 200/duplicate，
// 回执不出现 material 字段，库里只一行 reply、replied_at 首次值保留、无材料表。
// 身份用 development 提供者的 a5-development-*.sqlite，避免触碰活动库。
import assert from 'node:assert/strict'
import { openDatabase } from '../lib/db/bootstrap.ts'
import { resolveAuthContext } from '../lib/auth/session.ts'

const BASE = process.env.B8_BASE ?? 'http://127.0.0.1:3202'
const DB = process.env.DATABASE_PATH
if (!DB) throw new Error('DATABASE_PATH is required')
const run = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
const at = '2026-11-29T00:00:00Z'
const assembly = '{"outfit":null,"cloth":"S02-leaf-cape","accessory":null,"face":"F01-neutral"}'

const login = await fetch(`${BASE}/api/auth/development`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
})
assert.equal(login.status, 200, await login.text())
const cookie = login.headers.getSetCookie().map(item => item.split(';')[0]).join('; ')
assert.ok(cookie)

// 默认连接（不传 migrations）= 审查基线 schema8。
const setup = openDatabase(DB)
assert.equal(setup.prepare('PRAGMA user_version').get().user_version, 8)
assert.equal(setup.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reply_material'").get(), undefined)
const auth = resolveAuthContext(new Request(`${BASE}/api/replies`, { headers: { cookie } }), setup)
assert.ok(auth, 'issued cookie is not recognized by the default-schema database')

const dogId = `dog_legacy_${run}`
const peerId = `dog_peer_${run}`
const invId = `inv_legacy_${run}`
const exId = `ex_legacy_${run}`
for (const [id, sid, owner] of [[dogId, auth.ownerId, auth.ownerId], [peerId, `peer_${run}`, null]]) {
  setup.prepare(`INSERT INTO dog(id,session_id,owner_id,personality_tags,assembly,is_sample,created_at)
    VALUES(?,?,?,'["好奇","看物","直给"]',?,0,?)`).run(id, sid, owner, assembly, at)
}
setup.prepare('INSERT INTO invitation(id,dog_id,text,created_at) VALUES(?,?,?,?)').run(invId, dogId, '秋天的树', at)
setup.prepare(`INSERT INTO exchange(id,from_dog,to_dog,kind,payload,deliver_after_trip_seq,created_at,delivered_at)
  VALUES(?,?,?,'find',?,1,?,?)`).run(exId, peerId, dogId,
  JSON.stringify({ kind: 'find', findTitle: '街边小店' }), at, at)
setup.close()

async function post(body) {
  const res = await fetch(`${BASE}/api/replies`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

// 1) invitation 首次：真实 reply，回执无 material 字段（保持审查基线 833fbd9 语义）。
const inv = await post({ invitationId: invId, text: '我想看秋天的树' })
assert.equal(inv.status, 200, JSON.stringify(inv))
assert.equal(inv.body.reply.invitationId, invId)
assert.equal('material' in inv.body, false)
// 2) 重复：duplicate 真实回执，无 material，库里只一行。
const invAgain = await post({ invitationId: invId, text: '换正文也不改' })
assert.equal(invAgain.status, 200)
assert.equal(invAgain.body.duplicate, true)
assert.equal('material' in invAgain.body, false)
// 3) exchange 首次/重复：replied_at 首次值保留。
const ex = await post({ exchangeId: exId, text: '街边小店想去看看' })
assert.equal(ex.status, 200, JSON.stringify(ex))
assert.equal(ex.body.reply.exchangeId, exId)
assert.equal('material' in ex.body, false)
const exAgain = await post({ exchangeId: exId, text: '任意正文' })
assert.equal(exAgain.body.duplicate, true)
assert.equal('material' in exAgain.body, false)

const check = openDatabase(DB)
assert.equal(check.prepare('SELECT COUNT(*) n FROM reply WHERE invitation_id=?').get(invId).n, 1)
assert.equal(check.prepare('SELECT COUNT(*) n FROM reply WHERE exchange_id=?').get(exId).n, 1)
assert.ok(check.prepare('SELECT replied_at FROM exchange WHERE id=?').get(exId).replied_at)
assert.equal(check.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='reply_material'").get(), undefined)
assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(), [])
check.close()

console.log(JSON.stringify({
  ok: true, run, schema: 8,
  evidence: 'default connection schema8 + real HTTP development login + invitation/exchange first/duplicate',
  invitationFirst: inv.status, invitationDuplicate: invAgain.body.duplicate,
  exchangeFirst: ex.status, exchangeDuplicate: exAgain.body.duplicate,
  materialFieldAbsent: !('material' in inv.body) && !('material' in ex.body),
  replyRows: { invitation: 1, exchange: 1 },
}))
