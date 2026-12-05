import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../lib/db/bootstrap.ts'
import { a4Migrations } from '../lib/db/migrations-a4.ts'
import { autonomyMigrations } from '../lib/db/migrations-autonomy.ts'
import { encounterMigrations } from '../lib/db/migrations-encounter.ts'
import { encounterDatabaseMode, openEncounterDatabase } from '../lib/db/encounter-mode.ts'
import { productionDatabaseMode } from '../lib/db/production-mode.ts'
import { openAutonomyDatabase } from '../lib/db/autonomy-mode.ts'
import { ownedDog } from './helpers/mailbox-fixtures.mjs'
import { createTripService } from '../lib/trips/service.ts'

function directory(t) {
  const root = resolve(tmpdir()), dir = mkdtempSync(join(root, 'encounter-migration-'))
  t.after(() => { assert(dir.startsWith(root + sep)); rmSync(dir, { recursive: true, force: true }) })
  return dir
}
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const tableNames = db => db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name)
const dump = (db, tables) => Object.fromEntries(tables.map(name => [name, db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"').all()]))
const copy = (source, target) => spawnSync(process.execPath, ['scripts/autonomy/migrate-encounter-copy.mjs', source, target],
  { encoding: 'utf8', windowsHide: true })

for (const version of [12, 13]) test(`v${version} copy to v14 preserves every old row and leaves the source paired`, t => {
  const dir = directory(t), source = join(dir, `source-v${version}.sqlite`), target = join(dir, 'new-v14.sqlite')
  const db = openDatabase(source, version === 12 ? a4Migrations : autonomyMigrations)
  const owner = ownedDog(db, 'owner_copy'), peer = ownedDog(db, 'peer_copy')
  const service = createTripService(db, { now: () => new Date('2026-12-05T01:00:00.000Z') })
  const running = service.createAndStart(owner.id, owner.sessionId, 'auto')
  service.finish(running.id, owner.sessionId, 'failed')
  const other = service.createAndStart(peer.id, peer.sessionId, 'auto')
  db.prepare('INSERT INTO chat_message(id,owner_id,client_message_id,dog_id,text,created_at) VALUES(?,?,?,?,?,?)')
    .run('copy_chat', owner.sessionId, 'copy_intent', owner.id, '主人原文必须原样保留', '2026-12-05T01:01:00.000Z')
  const tables = tableNames(db), previous = dump(db, tables)
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close()
  const beforeHash = hash(source)
  assert.throws(() => openEncounterDatabase(source), /offline migration/)
  const result = copy(source, target)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(hash(source), beforeHash)
  const next = openEncounterDatabase(target)
  try {
    assert.equal(Number(next.prepare('PRAGMA user_version').get().user_version), 14)
    assert.deepEqual(dump(next, tables), previous)
    assert.equal(next.prepare('SELECT COUNT(*) n FROM trip_encounter').get().n, 0)
    assert.equal(next.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(next.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(next.prepare('SELECT status FROM trip WHERE id=?').get(other.id).status, 'running')
  } finally { next.close() }
  const receipt = JSON.parse(readFileSync(target + '.migration.json', 'utf8'))
  assert.equal(receipt.sourceVersion, version); assert.equal(receipt.targetVersion, 14)
  assert.equal(receipt.allOldRowsUnchanged, true); assert.equal(receipt.sourceTouched, false)
  assert.doesNotMatch(JSON.stringify(receipt), /主人原文/)
  const retained = new DatabaseSync(source, { readOnly: true })
  try {
    assert.equal(Number(retained.prepare('PRAGMA user_version').get().user_version), version)
    assert.deepEqual(dump(retained, tables), previous)
  } finally { retained.close() }
  assert.notEqual(copy(source, source).status, 0, 'in-place upgrade refused')
  assert.notEqual(copy(source, target).status, 0, 'existing destination refused')
})

test('fresh v14 and migrated v13 have identical registered encounter schema and reopen as v14 only', t => {
  const dir = directory(t), freshPath = join(dir, 'fresh.sqlite'), oldPath = join(dir, 'old13.sqlite'), copied = join(dir, 'copy14.sqlite')
  const fresh = openEncounterDatabase(freshPath)
  const old = openDatabase(oldPath, autonomyMigrations); old.close()
  assert.equal(copy(oldPath, copied).status, 0)
  const next = openEncounterDatabase(copied)
  const schema = db => db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name LIKE 'trip_encounter%' ORDER BY type,name").all()
  try { assert.deepEqual(schema(fresh), schema(next)); assert.equal(encounterMigrations.at(-1).version, 14) }
  finally { fresh.close(); next.close() }
  const reopened = openEncounterDatabase(freshPath); reopened.close()
  assert.throws(() => openAutonomyDatabase(freshPath), /newer/)
})

test('encounter receipt enforces running trip ownership, single outcome, time and immutability', t => {
  const dir = directory(t), db = openEncounterDatabase(join(dir, 'constraints.sqlite'))
  try {
  const owner = ownedDog(db, 'receipt_owner'), peer = ownedDog(db, 'receipt_peer')
  const service = createTripService(db, { now: () => new Date('2026-12-05T01:00:00.000Z') })
  const pending = service.create(owner.id, owner.sessionId, 'auto')
  const insert = db.prepare('INSERT INTO trip_encounter(trip_id,dog_id,peer_dog_id,outcome,created_at) VALUES(?,?,?,?,?)')
  const at = '2026-12-05T01:00:00.000Z'
  assert.throws(() => insert.run(pending.id, owner.id, peer.id, 'met', at), /running/)
  service.start(pending.id, owner.sessionId)
  assert.throws(() => insert.run(pending.id, peer.id, owner.id, 'met', at), /running/)
  assert.throws(() => insert.run(pending.id, owner.id, peer.id, 'met', 'not-a-date'), /running/)
  assert.throws(() => insert.run(pending.id, owner.id, peer.id, 'met', '2026-12-05T00:59:59.000Z'), /running/)
  assert.throws(() => insert.run(pending.id, owner.id, owner.id, 'met', at), /CHECK/)
  assert.throws(() => insert.run(pending.id, owner.id, null, 'met', at), /CHECK/)
  assert.throws(() => insert.run(pending.id, owner.id, peer.id, 'empty', at), /CHECK/)
  insert.run(pending.id, owner.id, peer.id, 'met', at)
  assert.throws(() => insert.run(pending.id, owner.id, null, 'empty', at), /UNIQUE/)
  assert.throws(() => db.prepare('UPDATE trip_encounter SET peer_dog_id=NULL,outcome=\'empty\' WHERE trip_id=?').run(pending.id), /immutable/)
  assert.throws(() => db.prepare('DELETE FROM trip_encounter WHERE trip_id=?').run(pending.id), /immutable/)
  service.finish(pending.id, owner.sessionId, 'failed')
  const next = service.createAndStart(peer.id, peer.sessionId, 'auto')
  service.finish(next.id, peer.sessionId, 'failed')
  assert.throws(() => insert.run(next.id, peer.id, owner.id, 'met', at), /running/)
  } finally { db.close() }
})

test('explicit v14 environment rejects mixed identity, candidate flags and unsafe paths', t => {
  const dir = directory(t), path = join(dir, 'production.sqlite')
  const prod = { APP_DATABASE_MODE: 'encounter-v14', NODE_ENV: 'production', APP_IDENTITY_PROVIDER: 'zhihu', DATABASE_PATH: path }
  assert.equal(encounterDatabaseMode(prod), true)
  assert.equal(productionDatabaseMode(prod), false)
  assert.equal(encounterDatabaseMode({ APP_DATABASE_MODE: 'autonomy-v13' }), false)
  const dev = { APP_DATABASE_MODE: 'encounter-v14', NODE_ENV: 'development', APP_IDENTITY_PROVIDER: 'development',
    DATABASE_PATH: join(dir, 'a5-development-autonomy-two-dogs.sqlite') }
  assert.equal(encounterDatabaseMode(dev), true)
  for (const change of [
    { DATABASE_PATH: 'relative.sqlite' }, { DATABASE_PATH: ' ' + path },
    { APP_IDENTITY_PROVIDER: 'development' }, { A4_ISOLATED_CANDIDATE: '1' },
    { B8_ISOLATED_CANDIDATE: '1' }, { CLOSEOUT_ISOLATED_CANDIDATE: '' },
    { DATABASE_PATH: join(dir, 'a5-development-autonomy-real.sqlite') },
  ]) assert.throws(() => encounterDatabaseMode({ ...prod, ...change }), /Encounter v14/)
  assert.throws(() => encounterDatabaseMode({ ...dev, DATABASE_PATH: path }), /Encounter v14/)
})

test('v14 connection selects the explicit registry and refuses changing modes without restart', t => {
  const dir = directory(t), path = join(dir, 'a5-development-autonomy-connection.sqlite')
  const code = `
    import assert from 'node:assert/strict';
    import { getDatabase } from './lib/db/connection.ts';
    const db=getDatabase();
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version),14);
    assert.equal(getDatabase(),db);
    process.env.APP_DATABASE_MODE='autonomy-v13';
    assert.throws(()=>getDatabase(),/Restart/);
    db.close();
  `
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', windowsHide: true,
    env: { ...process.env, NODE_ENV: 'development', APP_IDENTITY_PROVIDER: 'development', APP_DATABASE_MODE: 'encounter-v14',
      DATABASE_PATH: path, A4_ISOLATED_CANDIDATE: '0', B8_ISOLATED_CANDIDATE: '0', CLOSEOUT_ISOLATED_CANDIDATE: '0' } })
  assert.equal(child.status, 0, child.stderr)
})

test('copy refuses stale target sidecars and unsupported source without overwriting files', t => {
  const dir = directory(t), source = join(dir, 'v13.sqlite'), target = join(dir, 'stale-v14.sqlite')
  const db = openDatabase(source, autonomyMigrations); db.close()
  const before = hash(source)
  for (const suffix of ['-wal', '-shm', '-journal', '.migration.json']) {
    const sibling = target + suffix
    writeFileSync(sibling, 'existing evidence')
    assert.notEqual(copy(source, target).status, 0)
    assert.equal(readFileSync(sibling, 'utf8'), 'existing evidence')
    assert.equal(hash(source), before)
    rmSync(sibling)
  }
  const fresh = join(dir, 'unversioned.sqlite')
  const unsupported = new DatabaseSync(fresh); unsupported.close()
  assert.notEqual(copy(fresh, target).status, 0)
})
