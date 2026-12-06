import { programGiftMigrations } from './migrations-program-gifts.ts'
import { runtimeRepairMigration } from './migrations/016-runtime-repair.ts'
export const runtimeRepairMigrations = [...programGiftMigrations, runtimeRepairMigration]
