import { mkdirSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BUSY_TIMEOUT_MS, initializeDatabase } from './bootstrap.ts'
import { runtimeRepairMigrations } from './migrations-runtime-repair.ts'

/** v16 is opt-in; all earlier modes retain their existing registries. */
export function runtimeRepairDatabaseMode(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.APP_DATABASE_MODE !== 'runtime-repair-v16') return false
  const path = env.DATABASE_PATH
  const production = env.NODE_ENV === 'production' && env.APP_IDENTITY_PROVIDER === 'zhihu' &&
    !!path && !/^a5-development(?:[.-]|$)/i.test(basename(path))
  const isolated = env.NODE_ENV !== 'production' && env.APP_IDENTITY_PROVIDER === 'development' &&
    !!path && /(?:^|[\\/])a5-development-autonomy-[a-z0-9-]+\.sqlite$/i.test(path)
  if (!path || path !== path.trim() || !isAbsolute(path) || !(production || isolated) ||
      [env.A4_ISOLATED_CANDIDATE, env.B8_ISOLATED_CANDIDATE, env.CLOSEOUT_ISOLATED_CANDIDATE]
        .some(value => value !== undefined && value !== '0')) {
    throw new Error('Runtime repair v16 requires paired production identity or an isolated autonomy development database')
  }
  return true
}

/** No implicit upgrade of an existing v12/v13/v14 file, even when freshly selected. */
export function openRuntimeRepairDatabase(path: string): DatabaseSync {
  const absolute = resolve(path)
  mkdirSync(dirname(absolute), { recursive: true })
  const db = new DatabaseSync(absolute, { timeout: BUSY_TIMEOUT_MS })
  try {
    db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`)
    let fresh = false
    initializeDatabase(db, () => {
      fresh = true
      return readFileSync(resolve('contracts/schema.sql'), 'utf8')
    }, runtimeRepairMigrations.map(migration => ({ ...migration, sql: (connection: DatabaseSync) => {
      if (!fresh) throw new Error('Existing database requires offline migration to runtime repair v16')
      return typeof migration.sql === 'function' ? migration.sql(connection) : migration.sql
    } })))
    if (Number(db.prepare('PRAGMA user_version').get()!.user_version) !== 16 ||
        ['trip_degraded_return', 'search_quota_hold', 'trip_program_journey', 'trip_gift_receipt', 'trip_encounter', 'trip_task', 'autonomy_plan', 'chat_reply', 'chat_message', 'reply_material',
          'partner_block', 'trip_reply_material'].some(name => !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))) {
      throw new Error('Incomplete runtime repair v16 schema')
    }
    db.exec('PRAGMA journal_mode=WAL')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
