import { migrations } from './migrations.ts'
import type { Migration } from './migrations.ts'
import { chatMessageMigration } from './migrations/009-chat-message.ts'
import { replyMaterialMigration } from './migrations/010-reply-material.ts'

/** Explicit isolated B8 candidate only. The default bootstrap remains schema8. */
export const b8Migrations: readonly Migration[] = [...migrations, chatMessageMigration, replyMaterialMigration]
