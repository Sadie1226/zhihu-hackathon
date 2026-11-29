import type { DatabaseSync } from 'node:sqlite'
import { databasePath, openDatabase } from './bootstrap.ts'
import { b8Migrations } from './migrations-b8.ts'

const state = globalThis as typeof globalThis & {
  zhihuDatabase?: { path: string; mode?: string; connection: DatabaseSync }
}

/** One successful connection per server process, including development reloads. */
export function getDatabase(): DatabaseSync {
  const path = databasePath()
  const flag = process.env.B8_ISOLATED_CANDIDATE
  const mode = flag === undefined || flag === '0' ? 'default' : flag === '1' ? 'b8' : 'invalid'
  if (mode === 'invalid' || (mode === 'b8' && (process.env.NODE_ENV === 'production' ||
      process.env.APP_IDENTITY_PROVIDER !== 'development' ||
      !/(?:^|[\\/])a5-development-b8-[a-z0-9-]+\.sqlite$/i.test(path)))) {
    throw new Error('B8 candidate requires an isolated development identity database named a5-development-b8-*.sqlite')
  }
  if (state.zhihuDatabase && (state.zhihuDatabase.path !== path ||
      (state.zhihuDatabase.mode ?? 'default') !== mode)) {
    throw new Error('Restart the server after changing DATABASE_PATH or B8 candidate mode')
  }
  if (!state.zhihuDatabase) {
    state.zhihuDatabase = { path, mode, connection: openDatabase(path, mode === 'b8' ? b8Migrations : undefined) }
  }
  return state.zhihuDatabase.connection
}
