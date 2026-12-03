/**
 * D-A6-01 能力隔离（独立验收）
 *
 * 口径：capabilities 只回答「当前这个 owner 现在能不能用新入口」，
 * 它不能变成授权凭证，也不能在读的时候顺手建表/写数据。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { migrations } from '../lib/db/migrations.ts'
import { b8Migrations } from '../lib/db/migrations-b8.ts'
import { closeoutMigrations } from '../lib/db/migrations-closeout.ts'
import { mailboxDatabase, ownedDog } from './helpers/mailbox-fixtures.mjs'
import { revokeSession } from '../lib/auth/session.ts'
import { bareSession, capabilitiesCall, counts, isolated } from './helpers/a6-d-fixtures.mjs'

const header = res => ({ cache: res.headers.get('cache-control'), vary: res.headers.get('vary') })

function schemaShape(db) {
  return {
    version: Number(db.prepare('PRAGMA user_version').get().user_version),
    objects: db.prepare("SELECT type,name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name")
      .all().map(row => `${row.type}:${row.name}`),
  }
}

test('D-A6-01 12 模式本人有狗且绑定表真实存在时 advance=true，且带 no-store/Vary Cookie', async t => {
  const { db } = isolated(t)
  const owner = ownedDog(db, 'd01_owner')
  const res = capabilitiesCall(db, owner)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { advance: true })
  assert.deepEqual(header(res), { cache: 'no-store', vary: 'Cookie' })
})

test('D-A6-01 未登录与撤销会话一律 404，不泄露能力值', async t => {
  const { db } = isolated(t)
  const owner = ownedDog(db, 'd01_revoked')
  const anon = capabilitiesCall(db, { cookie: 'sid=not-a-real-token' })
  assert.equal(anon.status, 404)
  assert.deepEqual(header(anon), { cache: 'no-store', vary: 'Cookie' })
  revokeSession(new Request('http://local.test/x', { headers: { cookie: owner.cookie } }), db)
  const revoked = capabilitiesCall(db, owner)
  assert.equal(revoked.status, 404)
  assert.equal((await revoked.json()).code, 'NOT_FOUND')
})

test('D-A6-01 只有会话没有本人狗：advance=false（不是 200 true 的空壳）', async t => {
  const { db } = isolated(t)
  const lonely = bareSession(db)
  const res = capabilitiesCall(db, lonely)
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { advance: false })
})

test('D-A6-01 种子狗不算「本人狗」：样本狗 owner_id 为空时仍为 false', async t => {
  const { db } = isolated(t)
  const lonely = bareSession(db)
  db.prepare(`INSERT INTO dog(id,session_id,owner_id,personality_tags,assembly,is_sample,created_at)
    VALUES('d01_seed', 'seed', NULL, '["好奇","看物","直给"]', '{"outfit":null,"cloth":"S02-leaf-cape","accessory":null,"face":"F01-neutral"}', 1, '2026-12-02T00:00:00.000Z')`).run()
  assert.deepEqual(await capabilitiesCall(db, lonely).json(), { advance: false })
})

for (const [name, versions] of [['8', migrations], ['10', b8Migrations], ['11', closeoutMigrations]]) {
  test(`D-A6-01 旧模式 ${name}：advance=false，即使 owner 有狗`, async t => {
    const { db } = mailboxDatabase(t, versions)
    const owner = ownedDog(db, `d01_legacy_${name}`)
    const res = capabilitiesCall(db, owner)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { advance: false })
  })
}

test('D-A6-01 版本号是 12 但绑定表被移除：仍为 false（不能只看 user_version）', async t => {
  const { db } = isolated(t)
  const owner = ownedDog(db, 'd01_no_table')
  db.exec('DROP TABLE trip_reply_material')
  assert.deepEqual(await capabilitiesCall(db, owner).json(), { advance: false })
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 12, '自证版本号没被动过')
})

test('D-A6-01 读能力不建表、不写数据、不改版本', async t => {
  const { db } = isolated(t)
  const owner = ownedDog(db, 'd01_readonly')
  const shape = schemaShape(db)
  const before = counts(db)
  const dogBefore = db.prepare('SELECT * FROM dog ORDER BY id').all()
  for (let i = 0; i < 3; i++) assert.equal(capabilitiesCall(db, owner).status, 200)
  capabilitiesCall(db, { cookie: 'sid=bogus' })
  assert.deepEqual(schemaShape(db), shape, '读能力不得建表或改 schema')
  assert.deepEqual(counts(db), before, '读能力不得写业务数据')
  assert.deepEqual(db.prepare('SELECT * FROM dog ORDER BY id').all(), dogBefore)
})

test('D-A6-01 非 GET 或带查询参数：409，且不返回能力值', async t => {
  const { db } = isolated(t)
  const owner = ownedDog(db, 'd01_shape')
  const queries = capabilitiesCall(db, owner, '?advance=1')
  assert.equal(queries.status, 409)
  const posted = capabilitiesCall(db, owner, '', { method: 'POST' })
  assert.equal(posted.status, 409)
  const payload = await posted.json()
  assert.equal(payload.code, 'CONFLICT')
  assert.equal(payload.advance, undefined)
})
