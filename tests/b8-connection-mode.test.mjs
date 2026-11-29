import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'

test('B8 HTTP connection opt-in isolates mode/path and rejects production before opening a file', t => {
  const root = resolve(tmpdir())
  const dir = mkdtempSync(join(root, 'b8-mode-'))
  t.after(() => { assert.ok(dir.startsWith(root + sep)); rmSync(dir, { recursive: true, force: true }) })
  const run = (name, overrides, code) => {
    const env = { ...process.env, DATABASE_PATH: join(dir, name) }
    delete env.B8_ISOLATED_CANDIDATE
    delete env.APP_IDENTITY_PROVIDER
    Object.assign(env, overrides)
    return execFileSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', windowsHide: true })
  }
  const module = './lib/db/connection.ts'
  const version = `import {getDatabase} from '${module}'; const db=getDatabase(); console.log(db.prepare('PRAGMA user_version').get().user_version); db.close();`
  assert.equal(run('default.sqlite', {}, version).trim(), '8')
  const opt = { NODE_ENV: 'development', APP_IDENTITY_PROVIDER: 'development', B8_ISOLATED_CANDIDATE: '1' }
  assert.equal(run('a5-development-b8-test.sqlite', opt, version).trim(), '10')
  const rejected = `import assert from 'node:assert/strict'; import {getDatabase} from '${module}'; assert.throws(()=>getDatabase(),/isolated development/);`
  run('a5-development-b8-production.sqlite', { ...opt, NODE_ENV: 'production' }, rejected)
  assert.equal(existsSync(join(dir, 'a5-development-b8-production.sqlite')), false)
  run('app.sqlite', opt, rejected)
  assert.equal(existsSync(join(dir, 'app.sqlite')), false)
  run('badflag.sqlite', { B8_ISOLATED_CANDIDATE: 'yes' }, rejected)
  assert.equal(existsSync(join(dir, 'badflag.sqlite')), false)
  run('a5-development-b8-mode.sqlite', opt, `import assert from 'node:assert/strict'; import {getDatabase} from '${module}'; const db=getDatabase(); process.env.B8_ISOLATED_CANDIDATE='0'; assert.throws(()=>getDatabase(),/Restart the server/); db.close();`)
  run('a5-development-b8-path.sqlite', opt, `import assert from 'node:assert/strict'; import {getDatabase} from '${module}'; const db=getDatabase(); process.env.DATABASE_PATH+='-changed'; assert.throws(()=>getDatabase()); db.close();`)
})
