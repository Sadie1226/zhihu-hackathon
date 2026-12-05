import { encounterMigrations } from './migrations-encounter.ts'
import { programGiftMigration } from './migrations/015-program-gifts.ts'

export const programGiftMigrations = [...encounterMigrations, programGiftMigration]
