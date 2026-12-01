import type { Migration } from './migrations.ts'
import { closeoutMigrations } from './migrations-closeout.ts'
import { replyMaterialUseMigration } from './migrations/012-reply-material-use.ts'

/** Explicit A4 isolated candidate only; default and older opt-in chains remain unchanged. */
export const a4Migrations: readonly Migration[] = [...closeoutMigrations, replyMaterialUseMigration]
