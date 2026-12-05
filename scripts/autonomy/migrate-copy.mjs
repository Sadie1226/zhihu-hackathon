import { backup,DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { existsSync,readFileSync,writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { initializeDatabase } from '../../lib/db/bootstrap.ts'
import { autonomyMigrations } from '../../lib/db/migrations-autonomy.ts'

// This tool deliberately migrates a NEW COPY, never the source/active database.
const [sourceArg,targetArg]=process.argv.slice(2)
if(!sourceArg||!targetArg)throw new Error('Usage: node scripts/autonomy/migrate-copy.mjs SOURCE.sqlite NEW-COPY.sqlite')
const source=resolve(sourceArg),target=resolve(targetArg)
if(source===target||existsSync(target))throw new Error('Destination must be a new, distinct database copy')
const original=new DatabaseSync(source,{readOnly:true})
const counts=db=>Object.fromEntries(['owner','owner_session','dog','trip','find','message','exchange','reply_material','trip_reply_material']
 .map(table=>[table,Number(db.prepare(`SELECT count(*) n FROM ${table}`).get().n)]))
const integrity=db=>{
 if(db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok'||db.prepare('PRAGMA foreign_key_check').all().length)throw new Error('Database integrity failed')
}
try{
 if(Number(original.prepare('PRAGMA user_version').get().user_version)!==12)throw new Error('Only an explicitly identified v12 source is supported')
 integrity(original)
 await backup(original,target)
}finally{original.close()}
const db=new DatabaseSync(target)
try{
 db.exec('PRAGMA foreign_keys=ON')
 const before=counts(db)
 const historical=db.prepare('SELECT id,status,started_at,ended_at FROM trip ORDER BY id').all()
 initializeDatabase(db,()=>{throw new Error('Source may not be fresh')},autonomyMigrations)
 integrity(db)
 if(JSON.stringify(before)!==JSON.stringify(counts(db))||JSON.stringify(historical)!==JSON.stringify(db.prepare('SELECT id,status,started_at,ended_at FROM trip ORDER BY id').all()))throw new Error('Historical facts changed')
 db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
 const proof={source,target,sourceVersion:12,targetVersion:13,counts:before,integrity:'ok',foreignKeys:0,
  historicalTripsUnchanged:true,sourceTouched:false}
 db.close()
 proof.sha256=createHash('sha256').update(readFileSync(target)).digest('hex')
 writeFileSync(`${target}.migration.json`,JSON.stringify(proof,null,2))
 console.log(JSON.stringify(proof))
}finally{if(db.isOpen)db.close()}
