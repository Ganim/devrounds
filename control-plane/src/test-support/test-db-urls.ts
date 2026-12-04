import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sql } from 'kysely'
import { createDb } from '../db/connection.ts'
import { migrations } from '../db/migrations/index.ts'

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
export const TEST_ADMIN_URL =
  process.env.DEVROUNDS_TEST_ADMIN_DATABASE_URL ??
  `postgres://postgres:postgres@127.0.0.1:15433/${TEST_DEFAULT_DATABASE}`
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
  const server = createDb(withDatabase(adminUrl, 'postgres'))
  try {
    await server.connection().execute(async (conn) => {
      await sql`select pg_advisory_lock(${ENSURE_LOCK})`.execute(conn)
      try {
        if (own && (await hasRefusedHistory(adminUrl))) {
          await sql`drop database ${sql.id(database)} with (force)`.execute(conn)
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
