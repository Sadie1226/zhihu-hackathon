import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

test('A4 explicit12 pairs application and isolated DB; legacy8/10/11 stay unchanged and mixed modes reject before opening', t => {
  const dir=mkdtempSync(join(tmpdir(),'a4-mode-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const run=(name,flags,body)=>{
    const env={...process.env,NODE_ENV:'development',APP_IDENTITY_PROVIDER:'development',DATABASE_PATH:join(dir,name)}
    for(const key of ['A4_ISOLATED_CANDIDATE','B8_ISOLATED_CANDIDATE','CLOSEOUT_ISOLATED_CANDIDATE'])delete env[key]
    Object.assign(env,flags)
    return execFileSync(process.execPath,['--input-type=module','-e',`import assert from 'node:assert/strict';import{getDatabase}from './lib/db/connection.ts';${body}`],{env,encoding:'utf8',windowsHide:true})
  }
  const version="const db=getDatabase();console.log(db.prepare('PRAGMA user_version').get().user_version);db.close()"
  for(const [name,flags,expected] of [
    ['default.sqlite',{},'8'],['a5-development-b8-old.sqlite',{B8_ISOLATED_CANDIDATE:'1'},'10'],
    ['a5-development-closeout-old.sqlite',{CLOSEOUT_ISOLATED_CANDIDATE:'1'},'11'],
    ['a5-development-a4-new.sqlite',{A4_ISOLATED_CANDIDATE:'1'},'12'],
  ])assert.equal(run(name,flags,version).trim(),expected)
  for(const flags of [
    {A4_ISOLATED_CANDIDATE:'true'},{A4_ISOLATED_CANDIDATE:'1',B8_ISOLATED_CANDIDATE:'1'},
    {A4_ISOLATED_CANDIDATE:'1',CLOSEOUT_ISOLATED_CANDIDATE:'1'},
    {A4_ISOLATED_CANDIDATE:'1',NODE_ENV:'production'},
    {A4_ISOLATED_CANDIDATE:'1',APP_IDENTITY_PROVIDER:'zhihu'},
  ]){
    const name='a5-development-a4-reject.sqlite'
    run(name,flags,'assert.throws(()=>getDatabase())');assert.equal(existsSync(join(dir,name)),false)
  }
  run('wrong.sqlite',{A4_ISOLATED_CANDIDATE:'1'},'assert.throws(()=>getDatabase())')
  assert.equal(existsSync(join(dir,'wrong.sqlite')),false)
  run('a5-development-a4-new.sqlite',{},'assert.throws(()=>getDatabase())')
  run('a5-development-a4-restart.sqlite',{A4_ISOLATED_CANDIDATE:'1'},"const db=getDatabase();process.env.A4_ISOLATED_CANDIDATE='0';assert.throws(()=>getDatabase(),/Restart/);db.close()")
})
