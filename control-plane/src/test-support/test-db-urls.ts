import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sql } from 'kysely'
import { createDb } from '../db/connection.ts'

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
const DEFAULT_DATABASE =
  checkout === 'devrounds'
    ? 'devrounds_test'
    : `devrounds_test_${checkout.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`.slice(0, 63)

export const TEST_DATABASE_URL =
  process.env.DEVROUNDS_TEST_DATABASE_URL ??
  `postgres://${TEST_APP_ROLE}:${TEST_APP_PASSWORD}@127.0.0.1:15433/${DEFAULT_DATABASE}`
export const TEST_ADMIN_URL =
  process.env.DEVROUNDS_TEST_ADMIN_DATABASE_URL ?? `postgres://postgres:postgres@127.0.0.1:15433/${DEFAULT_DATABASE}`
// Signs the session cookies of the tests' Better Auth instances (auth/session.ts); any 32+ character value works.
export const TEST_AUTH_SECRET = 'devrounds-test-auth-secret-0123456789abcdef'

/** The URL `url` with its database renamed to `database`. */
export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url)
  parsed.pathname = `/${database}`
  return parsed.toString()
}

/**
 * Creates the database of `adminUrl` when it does not exist, through the server's `postgres` database. Test files run
 * in parallel processes, so two may create it at once: the loser's duplicate is not an error.
 */
export async function ensureDatabase(adminUrl: string): Promise<void> {
  const database = new URL(adminUrl).pathname.slice(1)
  const owner = createDb(withDatabase(adminUrl, 'postgres'))
  try {
    await sql`create database ${sql.id(database)}`.execute(owner)
  } catch (err) {
    // 42P04: it exists. 23505: a concurrent create won the catalog's unique index.
    const code = (err as { code?: string }).code
    if (code !== '42P04' && code !== '23505') throw err
  } finally {
    await owner.destroy()
  }
}
