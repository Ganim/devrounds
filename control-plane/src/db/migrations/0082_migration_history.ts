import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import type { MigrationOptions } from './index.ts'

// The names of the applied migrations, readable by the app role (F-0107). The history lives in a schema the app role
// cannot read (it must not rewrite it), and `serve` connects as the app role, so it could not tell whether the
// database is behind its code: one that started with a migration pending served DR501 on every query that touched the
// new column. Names only, no tenant data, hardened like resolve_token (0001). A database without this function is
// behind by this very migration, which `serve` reads as pending too.
export function migrationHistory({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      await sql`create function applied_migrations()
        returns table (name text)
        language sql stable security definer set search_path = pg_catalog, pg_temp
        as $$ select m.name::text from devrounds_migrations.kysely_migration m $$`.execute(db)
      await sql`revoke all on function applied_migrations() from public`.execute(db)
      await sql`grant execute on function applied_migrations() to ${sql.id(appRole)}`.execute(db)
    },
  }
}
