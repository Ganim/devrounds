import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'kysely'
import { testDb } from '../test-support/db.ts'
import {
  TEST_ADMIN_URL,
  TEST_AUTH_SECRET,
  TEST_DEFAULT_DATABASE,
  withBootstrap,
  withDatabase,
} from '../test-support/test-db-urls.ts'
import { createDb } from './connection.ts'
import { migrateToLatest } from './migrate.ts'
import { ownerInit } from './owner-init.ts'

const DATABASE = `${TEST_DEFAULT_DATABASE}_owner_init`
const OWNER = 'devrounds_t10_owner'
const APP = 'devrounds_t10_app'
const PASSWORD = 'owner-init-test'

async function cleanup(): Promise<void> {
  await withBootstrap(async (conn) => {
    await sql`drop database if exists ${sql.id(DATABASE)} with (force)`.execute(conn)
    for (const role of [APP, OWNER]) await sql`drop role if exists ${sql.id(role)}`.execute(conn)
  })
}

// A database as the P0 setup left it (everything owned by the superuser) is moved to the owner role, and the owner then
// migrates it and keeps the cross-tenant lookups working.
test('owner init hands a superuser-owned database to the owner role, which then migrates it', async (t) => {
  await cleanup()
  t.after(cleanup)
  await withBootstrap((conn) => sql`create database ${sql.id(DATABASE)}`.execute(conn))
  const superuserUrl = withDatabase('postgres://postgres:postgres@127.0.0.1:15433/postgres', DATABASE)
  const options = { appRole: APP, appPassword: PASSWORD, authSecret: TEST_AUTH_SECRET }
  await migrateToLatest(superuserUrl, options)

  const { ownerUrl } = await ownerInit({ superuserUrl, ownerPassword: PASSWORD, ownerRole: OWNER, appRole: APP })

  const owner = createDb(ownerUrl)
  try {
    const { rows } = await sql<{ kind: string; name: string }>`
      select 'table' as kind, c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname in ('public', 'auth', 'devrounds_migrations') and c.relkind in ('r', 'p', 'v', 'm', 'S')
          and pg_get_userbyid(c.relowner) <> ${OWNER}
      union all
      select 'function', p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('public', 'auth', 'devrounds_migrations') and pg_get_userbyid(p.proowner) <> ${OWNER}
      union all
      select 'schema', nspname from pg_namespace
        where nspname in ('public', 'auth', 'devrounds_migrations') and pg_get_userbyid(nspowner) <> ${OWNER}`.execute(
      owner,
    )
    // Sequences owned by a column follow their table; anything else listed here was left behind.
    assert.deepEqual(rows, [])

    assert.deepEqual(await migrateToLatest(ownerUrl, options), [])

    const tenant = await owner
      .insertInto('tenants')
      .values({ name: 'owner-init' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const member = await owner
      .insertInto('members')
      .values({ tenant_id: tenant.id, kind: 'agent', name: 'agent' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const hash = randomBytes(32)
    await owner
      .insertInto('api_tokens')
      .values({ tenant_id: tenant.id, member_id: member.id, token_hash: hash })
      .execute()
    const app = createDb(ownerUrl.replace(OWNER, APP))
    try {
      const found = await sql<{ tenant_id: string }>`select * from resolve_token(${hash})`.execute(app)
      assert.deepEqual(
        found.rows.map((row) => row.tenant_id),
        [tenant.id],
      )
    } finally {
      await app.destroy()
    }
  } finally {
    await owner.destroy()
  }
})

// A cloud database starts with no app role, and only the owner role connects there. Local clusters always had the role
// from the superuser era, so this path went untested until linux-1's fresh Postgres 17 refused the first migrate.
test('the owner role migrates a fresh database whose app role does not exist yet', async (t) => {
  const database = `${TEST_DEFAULT_DATABASE}_fresh_app`
  const app = 'devrounds_t10_fresh_app'
  const drop = () =>
    withBootstrap(async (conn) => {
      await sql`drop database if exists ${sql.id(database)} with (force)`.execute(conn)
      await sql`drop role if exists ${sql.id(app)}`.execute(conn)
    })
  await testDb()
  await drop()
  t.after(drop)
  await withBootstrap((conn) => sql`create database ${sql.id(database)} owner devrounds_owner`.execute(conn))
  const ownerUrl = withDatabase(TEST_ADMIN_URL, database)
  const options = { appRole: app, appPassword: PASSWORD, authSecret: TEST_AUTH_SECRET }
  await migrateToLatest(ownerUrl, options)

  const owner = createDb(ownerUrl)
  try {
    const { rows } = await sql<{ rolcanlogin: boolean; rolsuper: boolean; rolbypassrls: boolean }>`
      select rolcanlogin, rolsuper, rolbypassrls from pg_roles where rolname = ${app}`.execute(owner)
    assert.deepEqual(rows, [{ rolcanlogin: true, rolsuper: false, rolbypassrls: false }])
  } finally {
    await owner.destroy()
  }
})

test('owner init refuses a connection that is not a superuser', async () => {
  await testDb()
  await assert.rejects(
    ownerInit({
      superuserUrl: withDatabase('postgres://devrounds_owner:devrounds_owner@127.0.0.1:15433/postgres', 'postgres'),
      ownerPassword: PASSWORD,
    }),
    { code: 'DR502', message: /needs a superuser/ },
  )
})
