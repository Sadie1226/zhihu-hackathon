import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {mailboxDatabase,ownedDog} from './helpers/mailbox-fixtures.mjs'
import {programGiftMigrations} from '../lib/db/migrations-program-gifts.ts'
import {a4Migrations} from '../lib/db/migrations-a4.ts'
import {openRuntimeRepairDatabase} from '../lib/db/runtime-repair-mode.ts'
test('v15 copy migration preserves every historical row and source byte, restore pairs original v15',t=>{
 const {db,path}=mailboxDatabase(t,programGiftMigrations);ownedDog(db,'retained-owner')
 db.exec('PRAGMA wal_checkpoint(TRUNCATE);PRAGMA journal_mode=DELETE');db.close()
 const original=readFileSync(path),target=path+'.v16',restored=path+'.restored'
 assert.throws(()=>openRuntimeRepairDatabase(path),/offline migration/)
 const run=(...args)=>{const r=spawnSync(process.execPath,args,{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout)}
 const proof=run('scripts/runtime-repair/migrate-copy.mjs',path,target)
 assert.equal(proof.targetVersion,16);assert.equal(proof.allOldRowsUnchanged,true);assert(proof.oldRowsCompared>0)
 assert.deepEqual(readFileSync(path),original)
 const v16=openRuntimeRepairDatabase(target);try{assert.equal(v16.prepare('PRAGMA user_version').get().user_version,16)}finally{v16.close()}
 const receipt=run('scripts/runtime-repair/restore-copy.mjs',path,target+'.migration.json',restored)
 assert.equal(receipt.pairedApplicationMode,'program-gifts-v15');assert.deepEqual(readFileSync(restored),original)
 const check=new DatabaseSync(restored,{readOnly:true});try{assert.equal(check.prepare('PRAGMA user_version').get().user_version,15)}finally{check.close()}
})
test('production v12 copy migrates directly to v16 with all old rows unchanged and old restore pair',t=>{
 const {db,path}=mailboxDatabase(t,a4Migrations);ownedDog(db,'retained-production-owner')
 db.exec('PRAGMA wal_checkpoint(TRUNCATE);PRAGMA journal_mode=DELETE');db.close()
 const original=readFileSync(path),target=path+'.v16',restored=path+'.v12-restored'
 const run=(...args)=>{const r=spawnSync(process.execPath,args,{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return JSON.parse(r.stdout)}
 const proof=run('scripts/runtime-repair/migrate-copy.mjs',path,target)
 assert.equal(proof.sourceVersion,12);assert.equal(proof.targetVersion,16);assert.equal(proof.allOldRowsUnchanged,true)
 const recovery=run('scripts/runtime-repair/restore-copy.mjs',path,target+'.migration.json',restored)
 assert.equal(recovery.pairedApplicationMode,'production-v12')
 assert.deepEqual(readFileSync(path),original);assert.deepEqual(readFileSync(restored),original)
 const check=new DatabaseSync(target,{readOnly:true});try{
  assert.equal(check.prepare('PRAGMA user_version').get().user_version,16)
  assert.equal(check.prepare('SELECT count(*) n FROM autonomy_plan').get().n,1)
 }finally{check.close()}
})
