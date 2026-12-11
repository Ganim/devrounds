import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Kysely, sql } from 'kysely'
import { createDb } from '../db/connection.ts'
import { OWNER_ROLE } from '../db/migrate.ts'
import { migrations } from '../db/migrations/index.ts'
import { ensureRole, grantAppRole } from '../db/owner-init.ts'
import type { Database } from '../db/schema.ts'

// Apart from db.ts so scripts (scripts/e2e) can reach the test database without db.ts's node:test hooks, which would
// turn the script into a test run.

// Tests run as their own role, not devrounds_app: roles are cluster-wide and the server sets a different password.
export const TEST_APP_ROLE = 'devrounds_test_app'
export const TEST_APP_PASSWORD = 'devrounds'

// Without the variables each checkout has its own database, devrounds_test_<directory> (devrounds_test for the main
// checkout, directory devrounds). One shared database broke the gates of every checkout: a branch whose tests ran its
// new migration there left a history the others' migrator refuses ("previously executed migration 0043_... is
// missing", F-0021), and a gate's job cannot set a variable per worktree.
const checkout = basename(resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..'))
export const TEST_DEFAULT_DATABASE =
  checkout === 'devrounds'
    ? 'devrounds_test'
    : `devrounds_test_${checkout.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`.slice(0, 63)

export const TEST_DATABASE_URL =
  process.env.DEVROUNDS_TEST_DATABASE_URL ??
  `postgres://${TEST_APP_ROLE}:${TEST_APP_PASSWORD}@127.0.0.1:15433/${TEST_DEFAULT_DATABASE}`
// The suite connects as the owner role, as the cloud deployment does (P6-T10): not a superuser, so a migration or
// test that needs one fails here and not in production.
export const TEST_OWNER_PASSWORD = 'devrounds_owner'
export const TEST_ADMIN_URL =
  process.env.DEVROUNDS_TEST_ADMIN_DATABASE_URL ??
  `postgres://${OWNER_ROLE}:${TEST_OWNER_PASSWORD}@127.0.0.1:15433/${TEST_DEFAULT_DATABASE}`
// The cluster's superuser, used only to create the owner role and to drop a test database another role owns.
const BOOTSTRAP_URL =
  process.env.DEVROUNDS_TEST_BOOTSTRAP_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:15433/postgres'
// Signs the session cookies of the tests' Better Auth instances (auth/session.ts); any 32+ character value works.
export const TEST_AUTH_SECRET = 'devrounds-test-auth-secret-0123456789abcdef'

/** The URL `url` with its database renamed to `database`. */
export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url)
  parsed.pathname = `/${database}`
  return parsed.toString()
}

// Arbitrary constant, apart from the migrator's. Advisory locks are per database, so every caller takes it on `postgres`.
const ENSURE_LOCK = 4_992_002

/**
 * Creates the database of `adminUrl` when it does not exist, through the server's `postgres` database. A test database
 * of this checkout whose history the migrator would refuse (a rebase renumbered a migration it had run, F-0065) is
 * dropped and created empty. Test files run in parallel processes, so one at a time looks and rebuilds: none drops a
 * database another has just migrated.
 */
export async function ensureDatabase(adminUrl: string): Promise<void> {
  const database = new URL(adminUrl).pathname.slice(1)
  // Only the checkout's own databases: one named through the variables may be shared with checkouts on other branches.
  const own = database === TEST_DEFAULT_DATABASE || database.startsWith(`${TEST_DEFAULT_DATABASE}_`)
  const server = await connectServer(adminUrl)
  try {
    await server.connection().execute(async (conn) => {
      await sql`select pg_advisory_lock(${ENSURE_LOCK})`.execute(conn)
      try {
        const owner = await databaseOwner(conn, database)
        if (owner !== undefined && owner.owner !== owner.me) {
          // Left by a run that connected as the superuser, before the suite moved to the owner role: its tables are
          // not ours to read or migrate, and it holds nothing but test data.
          if (!own) throw new Error(`database ${database} is owned by ${owner.owner}, not ${owner.me}`)
          await dropAsSuperuser(database)
        } else if (own && (await hasRefusedHistory(adminUrl))) {
          await dropTestDatabase(conn, database)
        }
        await sql`create database ${sql.id(database)}`.execute(conn).catch((err: { code?: string }) => {
          // 42P04: it exists.
          if (err.code !== '42P04') throw err
        })
      } finally {
        await sql`select pg_advisory_unlock(${ENSURE_LOCK})`.execute(conn)
      }
    })
  } finally {
    await server.destroy()
  }
}

// True when the migrations the database ran are not the first ones of this checkout, in order.
async function hasRefusedHistory(adminUrl: string): Promise<boolean> {
  const db = createDb(adminUrl)
  try {
    const table = 'devrounds_migrations.kysely_migration'
    const { rows: found } = await sql<{ exists: boolean }>`select to_regclass(${table}) is not null as exists`.execute(
      db,
    )
    if (!found[0].exists) return false
    const { rows } = await sql<{ name: string }>`select name from ${sql.table(table)} order by timestamp, name`.execute(
      db,
    )
    // The role only shapes what the migrations run, not their names.
    const names = Object.keys(migrations({ appRole: TEST_APP_ROLE })).sort()
    return rows.some((row, index) => row.name !== names[index])
  } catch (err) {
    // 3D000: no such database yet.
    if ((err as { code?: string }).code === '3D000') return false
    throw err
  } finally {
    await db.destroy()
  }
}

// The server's `postgres` database as the owner. On a cluster that never had the owner role (a fresh checkout of the
// docker volume predating T10, or a new machine) the login fails and the superuser creates it once.
async function connectServer(adminUrl: string) {
  const url = withDatabase(adminUrl, 'postgres')
  const server = createDb(url)
  try {
    await sql`select 1`.execute(server)
    return server
  } catch (err) {
    await server.destroy()
    // 28P01: password authentication failed (the role does not exist, or has another password).
    if ((err as { code?: string }).code !== '28P01' || decodeURIComponent(new URL(url).username) !== OWNER_ROLE) {
      throw err
    }
  }
  await withBootstrap(async (conn) => {
    await sql`select pg_advisory_lock(${ENSURE_LOCK + 1})`.execute(conn)
    try {
      await ensureRole(conn, OWNER_ROLE, TEST_OWNER_PASSWORD, true)
      // The app role of the suite may predate the owner (created by the superuser).
      await grantAppRole(conn, OWNER_ROLE, TEST_APP_ROLE)
    } finally {
      await sql`select pg_advisory_unlock(${ENSURE_LOCK + 1})`.execute(conn)
    }
  })
  return createDb(url)
}

async function databaseOwner(
  conn: Kysely<Database>,
  database: string,
): Promise<{ owner: string; me: string } | undefined> {
  const { rows } = await sql<{ owner: string; me: string }>`
    select pg_get_userbyid(datdba) as owner, current_user as me from pg_database where datname = ${database}`.execute(
    conn,
  )
  return rows[0]
}

/**
 * Drops `database` as a role that is not a superuser, ending the sessions still on it. `with (force)` refuses (42501)
 * when an autovacuum worker is on the database: it advertises no role, and the owner role may not terminate it (F-0112,
 * one red gate on 17.11; the owner is no superuser and lacks pg_signal_backend). A plain drop stops autovacuum workers
 * itself and waits up to 5 s for the other sessions, so it is the second try.
 */
async function dropTestDatabase(conn: Kysely<Database>, database: string): Promise<void> {
  try {
    await sql`drop database if exists ${sql.id(database)} with (force)`.execute(conn)
  } catch (err) {
    if ((err as { code?: string }).code !== '42501') throw err
    await sql`drop database if exists ${sql.id(database)}`.execute(conn)
  }
}

async function dropAsSuperuser(database: string): Promise<void> {
  await withBootstrap((conn) => sql`drop database ${sql.id(database)} with (force)`.execute(conn))
}

export async function withBootstrap(work: (conn: Kysely<Database>) => Promise<unknown>): Promise<void> {
  const db = createDb(BOOTSTRAP_URL)
  try {
    await db.connection().execute(work)
  } finally {
    await db.destroy()
  }
}
