import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

test('Production v12 initializes fresh and reopens while defaults and candidate modes remain separate', t => {
  const directory = mkdtempSync(join(tmpdir(), 'production-v12-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  function run(name, flags = {}, body = '') {
    const env = { ...process.env }
    for (const key of ['APP_DATABASE_MODE', 'A4_ISOLATED_CANDIDATE', 'B8_ISOLATED_CANDIDATE', 'CLOSEOUT_ISOLATED_CANDIDATE']) delete env[key]
    Object.assign(env, { NODE_ENV: 'production', APP_IDENTITY_PROVIDER: 'zhihu', DATABASE_PATH: join(directory, name) }, flags)
    return execFileSync(process.execPath, ['--input-type=module', '-e', `import assert from 'node:assert/strict';import{getDatabase}from './lib/db/connection.ts';${body}`], { env, encoding: 'utf8', windowsHide: true }).trim()
  }
  const inspect = "const db=getDatabase();console.log(db.prepare('PRAGMA user_version').get().user_version);assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');db.close()"
  assert.equal(run('fresh.sqlite', { APP_DATABASE_MODE: 'production-v12' }, inspect), '12')
  assert.equal(run('fresh.sqlite', { APP_DATABASE_MODE: 'production-v12' }, inspect), '12')
  assert.equal(run('default.sqlite', {}, inspect), '8')
  assert.equal(run('explicit-default.sqlite', { APP_DATABASE_MODE: 'default' }, inspect), '8')
  assert.equal(run('a5-development-a4-isolated.sqlite', { NODE_ENV: 'development', APP_IDENTITY_PROVIDER: 'development', A4_ISOLATED_CANDIDATE: '1' }, inspect), '12')
  run('fresh.sqlite', { APP_DATABASE_MODE: 'production-v12' }, "const db=getDatabase();process.env.APP_DATABASE_MODE='default';assert.throws(()=>getDatabase(),/Restart/);db.close()")
})

test('Production runtime refuses old v8 unchanged; an offline-upgraded database can be opened', t => {
  const directory = mkdtempSync(join(tmpdir(), 'production-v12-existing-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'existing.sqlite')
  const env = { ...process.env, NODE_ENV: 'production', APP_IDENTITY_PROVIDER: 'zhihu', DATABASE_PATH: path }
  for (const key of ['APP_DATABASE_MODE', 'A4_ISOLATED_CANDIDATE', 'B8_ISOLATED_CANDIDATE', 'CLOSEOUT_ISOLATED_CANDIDATE']) delete env[key]
  const exec = source => execFileSync(process.execPath, ['--input-type=module', '-e', source], { env, windowsHide: true, encoding: 'utf8' })
  exec("import{openDatabase}from './lib/db/bootstrap.ts';const db=openDatabase(process.env.DATABASE_PATH);db.close()")
  const before = readFileSync(path)
  env.APP_DATABASE_MODE = 'production-v12'
  exec("import assert from 'node:assert/strict';import{getDatabase}from './lib/db/connection.ts';assert.throws(()=>getDatabase(),/offline migration/)")
  assert.deepEqual(readFileSync(path), before)
  // A controlled migration tool can use the already-reviewed chain explicitly;
  // this test does not imply permission to migrate any real target database.
  exec("import{openDatabase}from './lib/db/bootstrap.ts';import{a4Migrations}from './lib/db/migrations-a4.ts';const db=openDatabase(process.env.DATABASE_PATH,a4Migrations);db.close()")
  exec("import assert from 'node:assert/strict';import{getDatabase}from './lib/db/connection.ts';const db=getDatabase();assert.equal(db.prepare('PRAGMA user_version').get().user_version,12);db.close()")
})

test('Production settings reject unsafe or mixed modes before creating files', t => {
  const directory = mkdtempSync(join(tmpdir(), 'production-v12-reject-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const cases = [
    { APP_DATABASE_MODE: '' }, { APP_DATABASE_MODE: 'v12' },
    { NODE_ENV: 'development' }, { APP_IDENTITY_PROVIDER: 'development' },
    { APP_IDENTITY_PROVIDER: '' }, { DATABASE_PATH: '' }, { DATABASE_PATH: 'relative.sqlite' },
    { DATABASE_PATH: join(directory, 'a5-development-prod.sqlite') },
    { A4_ISOLATED_CANDIDATE: '1' }, { B8_ISOLATED_CANDIDATE: '1' },
    { CLOSEOUT_ISOLATED_CANDIDATE: '1' }, { CLOSEOUT_ISOLATED_CANDIDATE: 'false' },
  ]
  for (const [index, override] of cases.entries()) {
    const path = join(directory, `reject-${index}.sqlite`)
    const env = { ...process.env, NODE_ENV: 'production', APP_IDENTITY_PROVIDER: 'zhihu', DATABASE_PATH: path, APP_DATABASE_MODE: 'production-v12' }
    for (const key of ['A4_ISOLATED_CANDIDATE', 'B8_ISOLATED_CANDIDATE', 'CLOSEOUT_ISOLATED_CANDIDATE']) delete env[key]
    Object.assign(env, override)
    execFileSync(process.execPath, ['--input-type=module', '-e', "import assert from 'node:assert/strict';import{getDatabase}from './lib/db/connection.ts';assert.throws(()=>getDatabase())"], { env, windowsHide: true })
    assert.equal(existsSync(path), false)
    if (override.DATABASE_PATH && override.DATABASE_PATH.startsWith(directory)) assert.equal(existsSync(override.DATABASE_PATH), false)
  }
})
