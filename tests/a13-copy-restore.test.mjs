import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDatabase } from '../lib/db/bootstrap.ts'
import { a4Migrations } from '../lib/db/migrations-a4.ts'
import { openAutonomyDatabase } from '../lib/db/autonomy-mode.ts'
import { insertDog } from './helpers/mailbox-fixtures.mjs'
import { fixtureSession } from './helpers/owner-session.mjs'
import { createTripService } from '../lib/trips/service.ts'

test('offline v12 copy preserves every historical row and original remains a usable paired recovery', t => {
  const root = resolve(tmpdir()), directory = mkdtempSync(join(root, 'a13-copy-'))
  const source = join(directory, 'original-v12.sqlite'), target = join(directory, 'candidate-v13.sqlite')
  t.after(() => { assert.ok(directory.startsWith(root + sep)); rmSync(directory, { recursive: true, force: true }) })
  const db = openDatabase(source, a4Migrations)
  const { sessionId } = fixtureSession(db)
  insertDog(db, 'copy-owner', sessionId)
  const service = createTripService(db, { now: () => new Date('2026-12-05T01:00:00.000Z') })
  const trip = service.create('copy-owner', sessionId, 'auto')
  service.start(trip.id, sessionId)
  service.finish(trip.id, sessionId, 'failed')
  db.prepare('INSERT INTO chat_message(id,owner_id,client_message_id,dog_id,text,created_at) VALUES(?,?,?,?,?,?)')
    .run('copy-chat', sessionId, 'copy-message-1', 'copy-owner', '复制恢复验收原文', '2026-12-05T01:01:00.000Z')
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name)
  const dump = connection => Object.fromEntries(tables.map(name => [name, connection.prepare(`SELECT * FROM "${name}"`).all()]))
  const rows = dump(db)
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close()
  const hash = () => createHash('sha256').update(readFileSync(source)).digest('hex')
  const before = hash()
  assert.throws(() => openAutonomyDatabase(source), /offline migration/)
  const command = spawnSync(process.execPath, ['scripts/autonomy/migrate-copy.mjs', source, target], { encoding: 'utf8', windowsHide: true })
  assert.equal(command.status, 0, command.stderr)
  assert.equal(hash(), before, 'original snapshot unchanged')
  const candidate = openAutonomyDatabase(target)
  assert.deepEqual(dump(candidate), rows, 'all historical table rows and values preserved')
  assert.equal(candidate.prepare('PRAGMA user_version').get().user_version, 13)
  assert.equal(candidate.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.deepEqual(candidate.prepare('PRAGMA foreign_key_check').all(), [])
  candidate.close()
  const restored = new DatabaseSync(source, { readOnly: true })
  assert.equal(restored.prepare('PRAGMA user_version').get().user_version, 12)
  assert.deepEqual(dump(restored), rows, 'old application/data pair retained for recovery')
  restored.close()
  const reuse = spawnSync(process.execPath, ['scripts/autonomy/migrate-copy.mjs', source, target], { encoding: 'utf8', windowsHide: true })
  assert.notEqual(reuse.status, 0, 'existing target must never be overwritten')
  const same = spawnSync(process.execPath, ['scripts/autonomy/migrate-copy.mjs', source, source], { encoding: 'utf8', windowsHide: true })
  assert.notEqual(same.status, 0, 'source cannot be the destination')
})
