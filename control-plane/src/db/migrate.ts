import { type Kysely, sql } from 'kysely'
import { type MigrationProvider, Migrator } from 'kysely/migration'
import pg from 'pg'
import { migrateAuth } from '../auth/auth-migrate.ts'
import { fail } from '../errors/error.ts'
import { createDb } from './connection.ts'
import { migrations } from './migrations/index.ts'
import type { Database } from './schema.ts'

// authSecret is the Better Auth secret (server.json authSecret), written by `devrounds-admin migrate` before it migrates.
export type MigrateOptions = { appRole: string; appPassword?: string; authSecret: string }

// Why a plain identifier: the role name ends up in DDL, which cannot take bind parameters.
const PLAIN_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/

// Why a separate schema: the app role gets DML on every table in public, and must not rewrite migration history.
const MIGRATION_SCHEMA = 'devrounds_migrations'

// Arbitrary constant shared by every process that migrates this database.
const MIGRATION_LOCK = 4_992_001

// The owner role of every deployment (P6-T10): owns the database and every DevRounds object, and is not a superuser.
export const OWNER_ROLE = 'devrounds_owner'
// The app role of a deployment; `devrounds-admin` and the server share the name.
export const APP_ROLE = 'devrounds_app'

// Why BYPASSRLS: resolve_token reads across tenants only because its owner bypasses RLS. Without it every token would
// silently resolve to nothing. Why CREATEROLE: the app role is created and its password rotated on every migrate.
// A superuser has both, so a database that predates the owner role still migrates until `owner init` moves it.
// Why refuse instead of demote: an app role that is the admin itself or another superuser is a config
// mistake, and demoting it would lock the operator out.
async function assertRoles(db: Kysely<Database>, appRole: string): Promise<void> {
  const { rows } = await sql<{ admin: string; admin_ok: boolean; app_is_super: boolean | null }>`
    select current_user as admin,
      (select rolsuper or (rolbypassrls and rolcreaterole) from pg_roles where rolname = current_user) as admin_ok,
      (select rolsuper from pg_roles where rolname = ${appRole}) as app_is_super`.execute(db)
  const [{ admin, admin_ok, app_is_super }] = rows
  if (!admin_ok) {
    fail('DR502', { reason: `admin connection must have BYPASSRLS and CREATEROLE (connected as "${admin}")` })
  }
  if (appRole === admin) fail('DR502', { reason: `app role "${appRole}" must differ from the admin role` })
  if (app_is_super) fail('DR502', { reason: `app role "${appRole}" is an existing superuser` })
}

// Roles are cluster-wide, so each database names its own app role. Runs on every migrate so a new
// password from `devrounds-admin init` reaches an existing role, and a role edited by hand loses BYPASSRLS.
//
// Roles are cluster-wide but MIGRATION_LOCK is per database, so runs on two databases of one cluster (parallel test
// lanes) can write the same pg_authid row at once and fail with "tuple concurrently updated". The role is therefore
// only written when it differs from what is wanted, and a lost race is retried once after re-reading.
async function ensureAppRole(db: Kysely<Database>, adminUrl: string, options: MigrateOptions): Promise<void> {
  try {
    await applyAppRole(db, adminUrl, options)
  } catch (err) {
    if (!isRoleRace(err)) throw err
    await applyAppRole(db, adminUrl, options)
  }
}

function isRoleRace(err: unknown): boolean {
  const { code, message } = err as { code?: string; message?: string }
  return code === '23505' || code === '42710' || /tuple concurrently updated/.test(message ?? '')
}

// True when `password` logs `role` in on the database of `adminUrl`. Why a login and not a look at the stored verifier:
// pg_authid is superuser-only, and the owner is not one. Any other failure (a missing role, a wrong password, a role
// that cannot log in) counts as different and just causes a harmless alter.
async function passwordMatches(adminUrl: string, role: string, password: string): Promise<boolean> {
  const url = new URL(adminUrl)
  url.username = role
  url.password = password
  const client = new pg.Client({ connectionString: url.toString() })
  try {
    await client.connect()
    return true
  } catch (err) {
    // 28P01: password authentication failed. 28000: the role is not allowed to log in.
    const code = (err as { code?: string }).code
    if (code === '28P01' || code === '28000') return false
    throw err
  } finally {
    await client.end().catch(() => {})
  }
}

async function applyAppRole(
  db: Kysely<Database>,
  adminUrl: string,
  { appRole, appPassword }: MigrateOptions,
): Promise<void> {
  const { rows } = await sql<{ rolsuper: boolean; rolbypassrls: boolean; rolcanlogin: boolean; can_set: boolean }>`
    select rolsuper, rolbypassrls, rolcanlogin, pg_has_role(current_user, oid, 'set') as can_set
    from pg_roles where rolname = ${appRole}`.execute(db)
  const [role] = rows
  const alterPassword = !!appPassword && !(role && (await passwordMatches(adminUrl, appRole, appPassword)))
  await db.transaction().execute(async (trx) => {
    // Only the attributes that differ are named: since Postgres 16 an ALTER ROLE naming SUPERUSER at all, even
    // NOSUPERUSER, needs a superuser, so the owner role (P6-T10) failed on every fresh database (first seen on linux-1).
    // A new role is created LOGIN and is neither superuser nor BYPASSRLS by default. An existing superuser app role
    // still needs a superuser to fix, and fails loudly.
    const attributes = !role
      ? []
      : [!role.rolcanlogin && 'login', role.rolsuper && 'nosuperuser', role.rolbypassrls && 'nobypassrls'].filter(
          (a): a is string => typeof a === 'string',
        )
    if (role && attributes.length === 0 && !alterPassword && role.can_set) return
    // DDL takes no bind parameters; passing values through settings lets format() quote them. The attribute words are
    // the fixed keywords above, never input.
    await sql`select set_config('devrounds.app_role', ${appRole}, true),
      set_config('devrounds.app_password', ${alterPassword ? (appPassword ?? '') : ''}, true),
      set_config('devrounds.alter_attributes', ${attributes.join(' ')}, true)`.execute(trx)
    await sql`do $$
      declare
        role_name text := current_setting('devrounds.app_role');
        new_password text := current_setting('devrounds.app_password');
      begin
        if not exists (select 1 from pg_roles where rolname = role_name) then
          execute format('create role %I login', role_name);
        end if;
        if current_setting('devrounds.alter_attributes') <> '' then
          execute format('alter role %I ', role_name) || current_setting('devrounds.alter_attributes');
        end if;
        if new_password <> '' then
          execute format('alter role %I password %L', role_name, new_password);
        end if;
        -- Why: a role created by a CREATEROLE owner gets ADMIN OPTION only, and SET LOCAL ROLE (admin bootstrap)
        -- needs SET. A superuser can already.
        if not pg_has_role(current_user, role_name, 'set') then
          execute format('grant %I to %I with set true', role_name, current_user);
        end if;
      end
    $$`.execute(trx)
  })
}

/** Migrates to the latest version; returns the names of the migrations this call applied, oldest first. */
export async function migrateToLatest(adminUrl: string, options: MigrateOptions): Promise<string[]> {
  if (!PLAIN_IDENTIFIER.test(options.appRole)) {
    fail('DR502', { reason: `app role "${options.appRole}" must match ${PLAIN_IDENTIFIER}` })
  }
  const provider: MigrationProvider = { getMigrations: async () => migrations({ appRole: options.appRole }) }
  const admin = createDb(adminUrl)
  const applied: string[] = []
  try {
    // A session lock on one connection serializes parallel test processes and concurrent admin runs.
    await admin.connection().execute(async (conn) => {
      await assertRoles(conn, options.appRole)
      await sql`select pg_advisory_lock(${MIGRATION_LOCK})`.execute(conn)
      try {
        await ensureAppRole(conn, adminUrl, options)
        const migrator = new Migrator({ db: conn, provider, migrationTableSchema: MIGRATION_SCHEMA })
        const { error, results } = await migrator.migrateToLatest()
        if (error) throw error
        for (const result of results ?? []) if (result.status === 'Success') applied.push(result.migrationName)
        // After ours: 0016_auth creates the schema its tables go into.
        await migrateAuth(adminUrl, options.appRole, options.authSecret)
      } finally {
        await sql`select pg_advisory_unlock(${MIGRATION_LOCK})`.execute(conn)
      }
    })
  } finally {
    await admin.destroy()
  }
  return applied
}
