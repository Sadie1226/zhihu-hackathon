import type { DatabaseSync } from 'node:sqlite'
import { databasePath, openDatabase } from './bootstrap.ts'
import { closeoutMigrations } from './migrations-closeout.ts'

const state = globalThis as typeof globalThis & {
  zhihuDatabase?: { path: string; connection: DatabaseSync; mode?: string }
}

/** One successful connection per server process, including development reloads. */
export function getDatabase(): DatabaseSync {
  const path = databasePath()
  const flag = process.env.CLOSEOUT_ISOLATED_CANDIDATE
  const mode = flag === undefined || flag === '0' ? 'default' : flag === '1' ? 'closeout' : 'invalid'
  if (mode === 'invalid' || (mode === 'closeout' && (process.env.NODE_ENV === 'production' ||
      process.env.APP_IDENTITY_PROVIDER !== 'development' ||
      !/(?:^|[\\/])a5-development-closeout-[a-z0-9-]+\.sqlite$/i.test(path)))) {
    throw new Error('Closeout candidate requires an isolated development database named a5-development-closeout-*.sqlite')
  }
  if (state.zhihuDatabase && (state.zhihuDatabase.mode ?? 'default') !== mode) {
    throw new Error('Restart the server after changing closeout candidate mode')
  }
  if (state.zhihuDatabase && state.zhihuDatabase.path !== path) {
    throw new Error('Restart the server after changing DATABASE_PATH')
  }
  if (!state.zhihuDatabase) {
    state.zhihuDatabase = { path, mode, connection: openDatabase(path, mode === 'closeout' ? closeoutMigrations : undefined) }
  }
  return state.zhihuDatabase.connection
}
