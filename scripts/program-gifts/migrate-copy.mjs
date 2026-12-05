import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { APPLICATION_ID, initializeDatabase } from '../../lib/db/bootstrap.ts'
import { programGiftMigrations } from '../../lib/db/migrations-program-gifts.ts'

// Run on a consistently backed-up, stopped-writer snapshot. Never upgrade its source.
const [sourceArg, targetArg, ...extra] = process.argv.slice(2)
if (!sourceArg || !targetArg || extra.length) {
  throw new Error('Usage: node scripts/program-gifts/migrate-copy.mjs V12-OR-V13-OR-V14-SNAPSHOT.sqlite NEW-V15.sqlite')
}
const source = realpathSync(sourceArg), target = resolve(targetArg)
if (source.toLowerCase() === target.toLowerCase() ||
    ['', '-wal', '-shm', '-journal', '.migration.json'].some(suffix => existsSync(target + suffix))) {
  throw new Error('Destination must be a new, distinct database copy')
}
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')
if (['-wal', '-shm', '-journal'].some(suffix => existsSync(source + suffix))) {
  throw new Error('Source must be an offline, checkpointed snapshot without sidecars')
}
const snapshot = readFileSync(source)
assert(snapshot.length >= 100 && snapshot.subarray(0, 16).toString('binary') === 'SQLite format 3\0', 'Invalid SQLite snapshot')
const identifiedVersion = snapshot.readUInt32BE(60)
assert([12, 13, 14].includes(identifiedVersion), 'Only explicitly identified v12/v13/v14 snapshots are supported')
assert.equal(snapshot.readUInt32BE(68), APPLICATION_ID, 'Snapshot belongs to another application')
const sourceHash = createHash('sha256').update(snapshot).digest('hex')
const quoted = name => '"' + name.replaceAll('"', '""') + '"'
const serialize = row => JSON.stringify(row, (_, value) => typeof value === 'bigint' ? { bigint: String(value) } : value)
const rows = (db, table) => db.prepare('SELECT * FROM ' + quoted(table)).all().map(serialize).sort()
function integrity(db) {
  const check = db.prepare('PRAGMA integrity_check').all()
  assert.equal(check.length, 1, 'Integrity check failed')
  assert.equal(check[0].integrity_check, 'ok', 'Integrity check failed')
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0, 'Foreign key check failed')
}
// Offline byte-copy avoids SQLite opening or creating sidecars on the retained source.
copyFileSync(source, target, constants.COPYFILE_EXCL)
let sourceVersion
const db = new DatabaseSync(target)
let receipt
try {
  db.exec('PRAGMA foreign_keys=ON')
  sourceVersion = Number(db.prepare('PRAGMA user_version').get().user_version)
  assert([12, 13, 14].includes(sourceVersion), 'Only explicitly identified v12/v13/v14 snapshots are supported')
  assert.equal(Number(db.prepare('PRAGMA application_id').get().application_id), APPLICATION_ID)
  integrity(db)
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name)
  const before = new Map(tables.map(name => [name, rows(db, name)]))
  initializeDatabase(db, () => { throw new Error('Source may not be fresh') }, programGiftMigrations)
  integrity(db)
  for (const table of tables) {
    const after = rows(db, table), previous = before.get(table)
    // Never include actual row values (including private owner text) in a failure.
    assert(after.length === previous.length && after.every((row, index) => row === previous[index]),
      'Historical table changed: ' + table)
  }

  for (const table of ['trip_program_journey', 'trip_gift_receipt']) {
    assert.equal(db.prepare('SELECT COUNT(*) n FROM ' + table).get().n, 0, 'Historical journeys must not get program gifts')
  }
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  receipt = { source, target, sourceVersion, targetVersion: 15, oldTablesCompared: tables.length,
    oldRowsCompared: [...before.values()].reduce((sum, value) => sum + value.length, 0),
    allOldRowsUnchanged: true, integrity: 'ok', foreignKeys: 0, historicalProgramGiftsBackfilled: false,
    sourceSha256: sourceHash }
} finally { db.close() }
assert.equal(hash(source), sourceHash, 'Source snapshot changed; do not use this result')
assert(!['-wal', '-shm', '-journal'].some(suffix => existsSync(source + suffix)), 'Source became active; do not use this result')
receipt.sha256 = hash(target)
receipt.sourceTouched = false
writeFileSync(target + '.migration.json', JSON.stringify(receipt, null, 2), { flag: 'wx', mode: 0o600 })
console.log(JSON.stringify(receipt))
