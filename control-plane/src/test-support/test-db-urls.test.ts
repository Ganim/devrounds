import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import { type Kysely, sql } from 'kysely'
import { createDb } from '../db/connection.ts'
import { migrateToLatest } from '../db/migrate.ts'
import type { Database } from '../db/schema.ts'
import {
  ensureDatabase,
  TEST_ADMIN_URL,
  TEST_APP_PASSWORD,
  TEST_APP_ROLE,
  TEST_AUTH_SECRET,
  TEST_DEFAULT_DATABASE,
  withBootstrap,
  withDatabase,
} from './test-db-urls.ts'

// A database holding a migration history of `names` in this order, as an earlier run of the checkout left it. Dropped
// before and after the test, as the superuser: FORCE as the owner role fails (42501) while a backend of another role
// is connected to it (gate 91aa1653, F-0120).
async function databaseWithHistory(t: TestContext, database: string, names: string[]): Promise<string> {
  const url = withDatabase(TEST_ADMIN_URL, database)
  const server = createDb(withDatabase(TEST_ADMIN_URL, 'postgres'))
  const drop = () =>
    withBootstrap((conn) => sql`drop database if exists ${sql.id(database)} with (force)`.execute(conn))
  t.after(async () => {
    await drop()
    await server.destroy()
  })
  await drop()
  await sql`create database ${sql.id(database)}`.execute(server)
  await onDatabase(url, async (db) => {
    await sql`create schema devrounds_migrations`.execute(db)
    await sql`create table devrounds_migrations.kysely_migration (name varchar(255) primary key, timestamp varchar(255) not null)`.execute(
      db,
    )
    for (const [index, name] of names.entries()) {
      const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()
      await sql`insert into devrounds_migrations.kysely_migration values (${name}, ${timestamp})`.execute(db)
    }
  })
  return url
}

async function onDatabase<T>(url: string, work: (db: Kysely<Database>) => Promise<T>): Promise<T> {
  const db = createDb(url)
  try {
    return await work(db)
  } finally {
    await db.destroy()
  }
}

const history = (url: string) =>
  onDatabase(url, async (db) => {
    const { rows } = await sql<{ name: string }>`
      select name from devrounds_migrations.kysely_migration order by timestamp, name`.execute(db)
    return rows.map((row) => row.name)
  })

test('a test database with a migration a rebase renumbered is rebuilt, so it migrates again', async (t) => {
  const url = await databaseWithHistory(t, `${TEST_DEFAULT_DATABASE}_renumbered`, ['0001_core', '0002_renumbered'])
  await ensureDatabase(url)
  const applied = await migrateToLatest(url, {
    appRole: TEST_APP_ROLE,
    appPassword: TEST_APP_PASSWORD,
    authSecret: TEST_AUTH_SECRET,
  })
  assert.equal(applied[0], '0001_core')
  assert.ok(!(await history(url)).includes('0002_renumbered'))
})

test('a test database whose history is the start of the checkout migrations is kept', async (t) => {
  const url = await databaseWithHistory(t, `${TEST_DEFAULT_DATABASE}_behind`, ['0001_core'])
  await ensureDatabase(url)
  assert.deepEqual(await history(url), ['0001_core'])
})

test('a database that is not the checkout own test database is never rebuilt', async (t) => {
  const url = await databaseWithHistory(t, `foreign_${TEST_DEFAULT_DATABASE}`, ['0001_gone'])
  await ensureDatabase(url)
  assert.deepEqual(await history(url), ['0001_gone'])
})
