import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sql } from 'kysely'
import { DevRoundsError } from '../errors/error.ts'
import { isolatedTestDb } from '../test-support/db.ts'
import { assertMigrated, pendingMigrations } from './pending.ts'

// A database of its own: the test deletes history rows, which no other file may see.
test('serve refuses a database behind its code and names the migration (F-0107)', async () => {
  const { db, admin } = await isolatedTestDb('pending')
  assert.deepEqual(await pendingMigrations(db), [])
  await assertMigrated(db)

  const last = '0082_migration_history'
  await sql`delete from devrounds_migrations.kysely_migration where name = ${last}`.execute(admin)
  try {
    assert.deepEqual(await pendingMigrations(db), [last])
    await assert.rejects(assertMigrated(db), (err) => err instanceof DevRoundsError && err.code === 'DR508')
  } finally {
    await sql`insert into devrounds_migrations.kysely_migration (name, timestamp) values (${last}, ${new Date().toISOString()})`.execute(
      admin,
    )
  }
  assert.deepEqual(await pendingMigrations(db), [])
})

test('a database from before the history function counts as behind', async () => {
  const { db, admin } = await isolatedTestDb('pending')
  await sql`alter function applied_migrations() rename to applied_migrations_hidden`.execute(admin)
  try {
    assert.deepEqual(await pendingMigrations(db), ['0082_migration_history'])
  } finally {
    await sql`alter function applied_migrations_hidden() rename to applied_migrations`.execute(admin)
  }
})
