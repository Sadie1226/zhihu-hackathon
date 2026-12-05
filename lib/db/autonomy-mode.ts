import { mkdirSync, readFileSync } from 'node:fs'
import { basename,dirname, isAbsolute, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BUSY_TIMEOUT_MS, initializeDatabase } from './bootstrap.ts'
import { autonomyMigrations } from './migrations-autonomy.ts'

export function autonomyDatabaseMode(env: NodeJS.ProcessEnv = process.env): boolean {
 if (env.APP_DATABASE_MODE !== 'autonomy-v13') return false
 const path = env.DATABASE_PATH
 const prod = env.NODE_ENV === 'production' && env.APP_IDENTITY_PROVIDER === 'zhihu' && !!path && !/^a5-development(?:[.-]|$)/i.test(basename(path))
 const isolated = env.NODE_ENV !== 'production' && env.APP_IDENTITY_PROVIDER === 'development' &&
   !!path && /(?:^|[\\/])a5-development-autonomy-[a-z0-9-]+\.sqlite$/i.test(path)
 if (!path || path!==path.trim() || !isAbsolute(path) || !(prod || isolated) ||
   [env.A4_ISOLATED_CANDIDATE,env.B8_ISOLATED_CANDIDATE,env.CLOSEOUT_ISOLATED_CANDIDATE].some(x=>x && x!=='0')) {
   throw new Error('Autonomy v13 requires paired production identity or an isolated autonomy development database')
 }
 return true
}

/** Existing v12 may only be migrated by the explicit offline copy tool. */
export function openAutonomyDatabase(path: string): DatabaseSync {
 mkdirSync(dirname(resolve(path)),{recursive:true})
 const db = new DatabaseSync(resolve(path),{timeout:BUSY_TIMEOUT_MS})
 try {
   db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`)
   let fresh = false
   initializeDatabase(db,()=>{ fresh=true; return readFileSync(resolve('contracts/schema.sql'),'utf8') },
    autonomyMigrations.map(m=>({...m,sql:(connection:DatabaseSync)=>{
      if (!fresh) throw new Error('Existing database requires offline migration to autonomy v13')
      return typeof m.sql==='function'?m.sql(connection):m.sql
    }})))
   if (Number(db.prepare('PRAGMA user_version').get()!.user_version)!==13 ||
     ['trip_task','autonomy_plan','chat_reply','chat_message','reply_material','partner_block','trip_reply_material']
      .some(name=>!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))) throw new Error('Incomplete autonomy v13 schema')
   db.exec('PRAGMA journal_mode=WAL')
   return db
 } catch(error) { db.close(); throw error }
}
