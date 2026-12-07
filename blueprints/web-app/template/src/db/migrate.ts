import { type Kysely, sql } from 'kysely'
import { type Migration, Migrator } from 'kysely/migration'
import type { Database } from './schema.ts'

// Migrations run in key order and are never edited once applied; the next change is a new key.
const migrations: Record<string, Migration> = {
  '0001_app_info': {
    async up(db) {
      await sql`create table app_info (key text primary key, value text not null)`.execute(db)
    },
  },
}

export async function migrate(db: Kysely<Database>): Promise<void> {
  const { error } = await new Migrator({ db, provider: { getMigrations: async () => migrations } }).migrateToLatest()
  if (error) throw error
}
