import { a4Migrations } from './migrations-a4.ts'
import { autonomyMigration } from './migrations/013-autonomy.ts'
export const autonomyMigrations = [...a4Migrations, autonomyMigration]
