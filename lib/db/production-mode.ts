import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve, basename } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { a4Migrations } from './migrations-a4.ts'
import { BUSY_TIMEOUT_MS, initializeDatabase } from './bootstrap.ts'

/** Production is an explicit pairing, never an alias for a development candidate. */
export function productionDatabaseMode(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = env.APP_DATABASE_MODE
  if (mode === undefined || mode === 'default' || mode === 'autonomy-v13' || mode === 'encounter-v14') return false
  if (mode !== 'production-v12') throw new Error('Unknown APP_DATABASE_MODE')
  const path = env.DATABASE_PATH
  if (env.NODE_ENV !== 'production' || env.APP_IDENTITY_PROVIDER !== 'zhihu' ||
      !path || path !== path.trim() || !isAbsolute(path) ||
      /^a5-development(?:[.-]|$)/i.test(basename(path)) ||
      [env.A4_ISOLATED_CANDIDATE, env.B8_ISOLATED_CANDIDATE, env.CLOSEOUT_ISOLATED_CANDIDATE]
        .some(value => value !== undefined && value !== '0')) {
    throw new Error('Production v12 requires production, zhihu identity, an absolute non-development database path and no candidate flags')
  }
  return true
}

/** Existing databases need an offline migration; fresh databases alone may initialize. */
export function openProductionDatabase(path: string): DatabaseSync {
  const absolutePath = resolve(path)
  mkdirSync(dirname(absolutePath), { recursive: true })
  const db = new DatabaseSync(absolutePath, { timeout: BUSY_TIMEOUT_MS })
  try {
    db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`)
    let fresh = false
    // The schema callback runs only for an empty application database, inside the
    // same BEGIN IMMEDIATE as all migrations. Existing v1-v11 cannot auto-upgrade.
    const migrations = a4Migrations.map(migration => ({ ...migration, sql: (connection: DatabaseSync) => {
      if (!fresh) throw new Error('Existing database requires an explicit offline migration to v12')
      return typeof migration.sql === 'function' ? migration.sql(connection) : migration.sql
    } }))
    initializeDatabase(db, () => {
      fresh = true
      return readFileSync(resolve('contracts/schema.sql'), 'utf8')
    }, migrations)
    const required = ['chat_message', 'reply_material', 'partner_block', 'trip_reply_material']
    if (required.some(name => !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))) {
      throw new Error('Production v12 schema is incomplete')
    }
    db.prepare('PRAGMA journal_mode=WAL').get()
    if (db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 1) {
      throw new Error('Foreign key enforcement is unavailable')
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
