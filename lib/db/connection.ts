import type { DatabaseSync } from 'node:sqlite'
import { databasePath, openDatabase } from './bootstrap.ts'
import { closeoutMigrations } from './migrations-closeout.ts'
import { b8Migrations } from './migrations-b8.ts'
import { a4Migrations } from './migrations-a4.ts'
import { openProductionDatabase, productionDatabaseMode } from './production-mode.ts'
import { openAutonomyDatabase, autonomyDatabaseMode } from './autonomy-mode.ts'
import { openEncounterDatabase, encounterDatabaseMode } from './encounter-mode.ts'
import { openRuntimeRepairDatabase, runtimeRepairDatabaseMode } from './runtime-repair-mode.ts'
import { openProgramGiftsDatabase, programGiftsDatabaseMode } from './program-gifts-mode.ts'

const state = globalThis as typeof globalThis & {
  zhihuDatabase?: { path: string; connection: DatabaseSync; mode?: string }
}

/** One successful connection per server process, including development reloads. */
export function getDatabase(): DatabaseSync {
  const repair = runtimeRepairDatabaseMode()
  const programGifts = programGiftsDatabaseMode()
  const encounter = encounterDatabaseMode()
  const autonomy = autonomyDatabaseMode()
  const production = (repair || programGifts) ? false : productionDatabaseMode()
  const path = databasePath()
  const flag = process.env.CLOSEOUT_ISOLATED_CANDIDATE
  const b8 = process.env.B8_ISOLATED_CANDIDATE ?? '0'
  const a4 = process.env.A4_ISOLATED_CANDIDATE ?? '0'
  if (!['0', '1'].includes(a4) || (a4 === '1' && (flag === '1' || b8 === '1'))) {
    throw new Error('Choose one isolated development candidate mode')
  }
  if (!['0', '1'].includes(b8) || (b8 === '1' && flag === '1')) {
    throw new Error('Choose one isolated development candidate mode')
  }
  const mode = flag === undefined || flag === '0' ? 'default' : flag === '1' ? 'closeout' : 'invalid'
  if (mode === 'invalid' || (mode === 'closeout' && (process.env.NODE_ENV === 'production' ||
      process.env.APP_IDENTITY_PROVIDER !== 'development' ||
      !/(?:^|[\\/])a5-development-closeout-[a-z0-9-]+\.sqlite$/i.test(path)))) {
    throw new Error('Closeout candidate requires an isolated development database named a5-development-closeout-*.sqlite')
  }
  if (b8 === '1' && (process.env.NODE_ENV === 'production' ||
      process.env.APP_IDENTITY_PROVIDER !== 'development' ||
      !/(?:^|[\\/])a5-development-b8-[a-z0-9-]+\.sqlite$/i.test(path))) {
    throw new Error('B8 candidate requires an isolated development database with its matching mode name')
  }
  if (a4 === '1' && (process.env.NODE_ENV === 'production' ||
      process.env.APP_IDENTITY_PROVIDER !== 'development' ||
      !/(?:^|[\\/])a5-development-a4-[a-z0-9-]+\.sqlite$/i.test(path))) {
    throw new Error('A4 candidate requires an isolated development database with its matching mode name')
  }
  const pairedMode = repair ? 'runtime-repair-v16' : programGifts ? 'program-gifts-v15' : encounter ? 'encounter-v14' : autonomy ? 'autonomy-v13' : production ? 'production-v12' : a4 === '1' ? 'a4' : b8 === '1' ? 'b8' : mode
  if (state.zhihuDatabase && (state.zhihuDatabase.mode ?? 'default') !== pairedMode) {
    throw new Error('Restart the server after changing closeout candidate mode')
  }
  if (state.zhihuDatabase && state.zhihuDatabase.path !== path) {
    throw new Error('Restart the server after changing DATABASE_PATH')
  }
  if (!state.zhihuDatabase) {
    state.zhihuDatabase = { path, mode: pairedMode, connection: repair ? openRuntimeRepairDatabase(path) : programGifts ? openProgramGiftsDatabase(path) : encounter ? openEncounterDatabase(path) : autonomy ? openAutonomyDatabase(path) : production ? openProductionDatabase(path) : openDatabase(path,
      a4 === '1' ? a4Migrations : mode === 'closeout' ? closeoutMigrations : b8 === '1' ? b8Migrations : undefined) }
  }
  return state.zhihuDatabase.connection
}
