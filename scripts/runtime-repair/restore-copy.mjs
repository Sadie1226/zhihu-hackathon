import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { APPLICATION_ID } from '../../lib/db/bootstrap.ts'

// Restore the retained ORIGINAL snapshot into a new path. Never downgrade v16.
const [sourceArg, receiptArg, targetArg, ...extra] = process.argv.slice(2)
if (!sourceArg || !receiptArg || !targetArg || extra.length) {
  throw new Error('Usage: node scripts/runtime-repair/restore-copy.mjs ORIGINAL-SNAPSHOT.sqlite V16.migration.json NEW-RESTORED.sqlite')
}
const source = realpathSync(sourceArg), target = resolve(targetArg)
const receipt = JSON.parse(readFileSync(receiptArg, 'utf8'))
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')
assert(receipt.targetVersion === 16 && [12,13,14,15].includes(receipt.sourceVersion) && receipt.sourceTouched === false,
  'A verified v15 migration receipt is required')
assert.equal(hash(source), receipt.sourceSha256, 'Original snapshot hash does not match migration pair')
assert(!['-wal', '-shm', '-journal'].some(suffix => existsSync(source + suffix)), 'Original snapshot must be offline')
assert(source.toLowerCase() !== target.toLowerCase() &&
  !['', '-wal', '-shm', '-journal', '.restore.json'].some(suffix => existsSync(target + suffix)),
  'Restore destination must be a new, distinct path')
copyFileSync(source, target, constants.COPYFILE_EXCL)
assert.equal(hash(source), receipt.sourceSha256, 'Source changed during restore')
const restored = new DatabaseSync(target, { readOnly: true })
try {
  assert.equal(Number(restored.prepare('PRAGMA application_id').get().application_id), APPLICATION_ID)
  assert.equal(Number(restored.prepare('PRAGMA user_version').get().user_version), receipt.sourceVersion)
  assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.equal(restored.prepare('PRAGMA foreign_key_check').all().length, 0)
} finally { restored.close() }
const proof = { sourceVersion: receipt.sourceVersion, targetVersion: receipt.sourceVersion, sourceTouched: false,
  restoredFromOriginal: true, pairedApplicationMode: {12:'production-v12',13:'autonomy-v13',14:'encounter-v14',15:'program-gifts-v15'}[receipt.sourceVersion],
  sourceSha256: receipt.sourceSha256, restoredSha256: hash(target), integrity: 'ok', foreignKeys: 0 }
writeFileSync(target + '.restore.json', JSON.stringify(proof, null, 2), { flag: 'wx', mode: 0o600 })
console.log(JSON.stringify(proof))
