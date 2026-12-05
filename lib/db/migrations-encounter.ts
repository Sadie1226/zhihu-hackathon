import { autonomyMigrations } from './migrations-autonomy.ts'
import { encounterMigration } from './migrations/014-encounter.ts'

export const encounterMigrations = [...autonomyMigrations, encounterMigration]
