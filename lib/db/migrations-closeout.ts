import type { Migration } from './migrations.ts'
import { b8Migrations } from './migrations-b8.ts'
import { partnerBlockMigration } from './migrations/011-partner-block.ts'

/** Explicit isolated candidate only. No import from default bootstrap/connection. */
export const closeoutMigrations: readonly Migration[] = [...b8Migrations, partnerBlockMigration]
