import { type Kysely, sql } from 'kysely'
import { fail } from '../errors/error.ts'
import { APP_ROLE } from './migrate.ts'
import { migrations } from './migrations/index.ts'
import type { Database } from './schema.ts'

// Why a named constant: the check below reads the history through the function this migration creates, so a database
// that lacks the function is known to lack at least this one.
const HISTORY_READER = '0082_migration_history'

/** The migrations of this code the database has not applied, oldest first; none means serve may start (F-0107). */
export async function pendingMigrations(db: Kysely<Database>): Promise<string[]> {
  const expected = Object.keys(migrations({ appRole: APP_ROLE })).sort()
  let applied: Set<string>
  try {
    const { rows } = await sql<{ name: string }>`select name from applied_migrations()`.execute(db)
    applied = new Set(rows.map((row) => row.name))
  } catch (err) {
    // 42883: undefined_function, a database from before the function existed. Anything else (the database down) is
    // not news about migrations.
    if ((err as { code?: string }).code !== '42883') throw err
    return [HISTORY_READER]
  }
  return expected.filter((name) => !applied.has(name))
}

/** Refuses to start (DR508) while the database is behind: serve never migrates, and a missing column is DR501 later. */
export async function assertMigrated(db: Kysely<Database>): Promise<void> {
  const pending = await pendingMigrations(db)
  if (pending.length > 0) fail('DR508', { count: pending.length, first: pending[0] })
}
