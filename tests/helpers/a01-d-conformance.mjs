import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { mailboxDatabase, ownedDog, insertExchange, createdAt } from './mailbox-fixtures.mjs'
import { migrations } from '../../lib/db/migrations.ts'
import { closeoutMigrations } from '../../lib/db/migrations-closeout.ts'
import { readPartnerBlock } from '../../lib/social/block-contract.ts'
import { revokeSession } from '../../lib/auth/session.ts'

function fixture(t, versions, relation) {
  const { db, path } = mailboxDatabase(t, versions)
  const owner = ownedDog(db, 'dog_a')
  const peer = ownedDog(db, 'dog_b')
  const outsider = ownedDog(db, 'dog_c')
  insertExchange(db, 'incoming', peer.id, owner.id, 1)
  insertExchange(db, 'reverse', owner.id, peer.id, 1)
  db.prepare('UPDATE exchange SET delivered_at=?').run(createdAt)
  if (relation) db.prepare(`INSERT INTO relation
    (id,dog_a,dog_b,first_met_at,last_met_at,met_count,is_blocked,blocked_at)
    VALUES('real_pair','dog_a','dog_b',?,?,3,0,NULL)`).run(createdAt, createdAt)
  const input = { dogId: owner.id, exchangeId: 'incoming',
    request: new Request('http://localhost/api/dogs/dog_a/block', { headers: { cookie: owner.cookie } }) }
  return { db, path, owner, peer, outsider, input }
}

/** Run only against D's real exported service. No mock, fallback, or fixture writer. */
export function registerDConformance(service) {
  for (const mode of ['existing8', 'missing11']) {
    test(`D service ${mode}: persisted receipt, first timestamp, bilateral replay and unchanged history`, t => {
      const existing = mode === 'existing8'
      const { db, path, peer, input } = fixture(t, existing ? migrations : closeoutMigrations, existing)
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
      insertExchange(db, 'another-incoming', peer.id, input.dogId, 1)
      db.prepare('UPDATE exchange SET delivered_at=? WHERE id=?').run(createdAt, 'another-incoming')
      const before = db.prepare('SELECT * FROM exchange ORDER BY id').all()
      const encounter = db.prepare('SELECT first_met_at,last_met_at,met_count FROM relation').get()
      const first = service(db, input)
      assert.equal(first.dogId, 'dog_a')
      assert.equal(first.partnerDogId, 'dog_b')
      assert.equal(first.blocked, true)
      assert.ok(Number.isFinite(Date.parse(first.blockedAt)))
      assert.equal(db.isTransaction, false)
      const separate = new DatabaseSync(path)
      try { assert.equal(readPartnerBlock(separate, 'dog_b', 'dog_a').blockedAt, first.blockedAt) }
      finally { separate.close() }
      t.mock.timers.tick(5000)
      assert.deepEqual(service(db, input), first)
      t.mock.timers.tick(5000)
      assert.deepEqual(service(db, { ...input, exchangeId: 'another-incoming' }), first)
      t.mock.timers.tick(5000)
      const reverse = service(db, { dogId: peer.id, exchangeId: 'reverse',
        request: new Request('http://localhost/api/dogs/dog_b/block', { headers: { cookie: peer.cookie } }) })
      assert.equal(reverse.blockedAt, first.blockedAt)
      assert.equal(reverse.dogId, peer.id)
      assert.equal(readPartnerBlock(db, 'dog_a', 'dog_b').blockedAt, first.blockedAt)
      assert.deepEqual(db.prepare('SELECT * FROM exchange ORDER BY id').all(), before)
      assert.deepEqual(db.prepare('SELECT first_met_at,last_met_at,met_count FROM relation').get(), encounter)
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    })
  }

  test('D service: foreign caller and revoked replay are rejected, not successful duplicates', t => {
    const { db, outsider, input } = fixture(t, closeoutMigrations, false)
    assert.throws(() => service(db, { ...input,
      request: new Request('http://localhost/block', { headers: { cookie: outsider.cookie } }) }), e => e.code === 'NOT_FOUND')
    service(db, input)
    revokeSession(input.request, db)
    assert.throws(() => service(db, input), e => e.code === 'NOT_FOUND')
    assert.equal(db.isTransaction, false)
  })

  test('D service: pending source does not authorize a block', t => {
    const { db, input } = fixture(t, closeoutMigrations, false)
    db.prepare('UPDATE exchange SET delivered_at=NULL WHERE id=?').run('incoming')
    assert.throws(() => service(db, input), e => e.code === 'NOT_FOUND')
    assert.equal(readPartnerBlock(db, 'dog_a', 'dog_b'), null)
    assert.equal(db.isTransaction, false)
  })

  test('D service: actual SQLite INSERT failure returns no success receipt or partial mutation', t => {
    const { db, input } = fixture(t, closeoutMigrations, false)
    db.exec("CREATE TEMP TRIGGER fail_block BEFORE INSERT ON partner_block BEGIN SELECT RAISE(ABORT,'injected block write failure'); END")
    assert.throws(() => service(db, input))
    assert.equal(readPartnerBlock(db, 'dog_a', 'dog_b'), null)
    assert.equal(db.isTransaction, false)
    db.exec('DROP TRIGGER fail_block')
    assert.equal(service(db, input).blocked, true)
    assert.equal(db.prepare('SELECT count(*) n FROM partner_block').get().n, 1)
  })
}
