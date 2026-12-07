import { type Kysely, sql } from 'kysely'
import { fail } from '../errors/error.ts'
import { createDb } from './connection.ts'
import { APP_ROLE, OWNER_ROLE } from './migrate.ts'
import type { Database } from './schema.ts'

// Schemas whose objects belong to DevRounds: the tenant tables, Better Auth's, and the migration history. A constant
// spliced into the DDL below, which takes no bind parameters.
const OWNED_SCHEMAS = sql.raw(`array['public', 'auth', 'devrounds_migrations']`)

const PLAIN_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/

export type OwnerInitOptions = {
  // A connection to the database to move, as a superuser.
  superuserUrl: string
  ownerPassword: string
  ownerRole?: string
  // The app role the superuser created earlier, if any; defaults to the one `devrounds-admin init` names.
  appRole?: string
  // Only the test cluster, which creates and drops databases per checkout. A deployment's owner never needs it.
  createDb?: boolean
}

/**
 * Creates the non-superuser owner role (BYPASSRLS, CREATEROLE) and hands it the database and every DevRounds object
 * (P6-T10). The superuser is used here and nowhere else: afterwards `server.json` holds only the owner URL.
 * Idempotent, so it also finishes a run that stopped halfway. Why ownership moves here and not in a migration: a
 * migration runs as the owner, which cannot take objects it does not own.
 */
export async function ownerInit(options: OwnerInitOptions): Promise<{ ownerUrl: string }> {
  const role = options.ownerRole ?? OWNER_ROLE
  if (!PLAIN_IDENTIFIER.test(role)) fail('DR502', { reason: `owner role "${role}" must match ${PLAIN_IDENTIFIER}` })
  const url = new URL(options.superuserUrl)
  const database = decodeURIComponent(url.pathname.slice(1))
  const db = createDb(options.superuserUrl)
  try {
    await db.connection().execute(async (conn) => {
      await assertSuperuser(conn)
      await ensureRole(conn, role, options.ownerPassword, options.createDb === true)
      await sql`alter database ${sql.id(database)} owner to ${sql.id(role)}`.execute(conn)
      await grantAppRole(conn, role, options.appRole ?? APP_ROLE)
      await sql`select set_config('devrounds.owner_role', ${role}, false)`.execute(conn)
      await sql`
        do $$
        declare
          owner_name text := current_setting('devrounds.owner_role');
          r record;
        begin
          for r in
            select format('alter schema %I owner to %I', nspname, owner_name) as stmt, 0 as step
              from pg_namespace where nspname = any(${OWNED_SCHEMAS})
            union all
            select format('alter %s %I.%I owner to %I',
                case c.relkind when 'v' then 'view' when 'm' then 'materialized view' when 'S' then 'sequence'
                  when 'f' then 'foreign table' else 'table' end,
                n.nspname, c.relname, owner_name), 1
              from pg_class c join pg_namespace n on n.oid = c.relnamespace
              where n.nspname = any(${OWNED_SCHEMAS})
                and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')
                -- Partitions follow their parent; a sequence owned by a column follows its table.
                and not c.relispartition
                and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype in ('a', 'i', 'e'))
            union all
            select format('alter %s %s owner to %I',
                case p.prokind when 'p' then 'procedure' else 'function' end,
                p.oid::regprocedure, owner_name), 2
              from pg_proc p join pg_namespace n on n.oid = p.pronamespace
              where n.nspname = any(${OWNED_SCHEMAS})
                and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
            union all
            select format('alter type %I.%I owner to %I', n.nspname, t.typname, owner_name), 3
              from pg_type t join pg_namespace n on n.oid = t.typnamespace
              where n.nspname = any(${OWNED_SCHEMAS})
                and t.typtype in ('e', 'd')
            order by step
          loop
            execute r.stmt;
          end loop;
        end
        $$`.execute(conn)
    })
  } finally {
    await db.destroy()
  }
  url.username = role
  url.password = options.ownerPassword
  return { ownerUrl: url.toString() }
}

/**
 * Gives the owner ADMIN and SET on an app role that another role created. Without ADMIN the owner could not rotate its
 * password, and without SET `set local role` (admin bootstrap) fails. No-op when the role does not exist yet: the
 * owner creates it on the next migrate and is granted ADMIN as its creator.
 */
export async function grantAppRole(db: Kysely<Database>, ownerRole: string, appRole: string): Promise<void> {
  await sql`select set_config('devrounds.owner_role', ${ownerRole}, false),
    set_config('devrounds.app_role', ${appRole}, false)`.execute(db)
  await sql`
    do $$
    begin
      if exists (select 1 from pg_roles where rolname = current_setting('devrounds.app_role')) then
        execute format('grant %I to %I with admin option, set true', current_setting('devrounds.app_role'),
          current_setting('devrounds.owner_role'));
        -- Migration 0001 set these for the role that ran it (the superuser, on a database created before P6-T10); a
        -- table the owner creates from now on needs them too, or the app role cannot touch it.
        execute format('alter default privileges for role %I in schema public grant select, insert, update, delete on tables to %I',
          current_setting('devrounds.owner_role'), current_setting('devrounds.app_role'));
        execute format('alter default privileges for role %I in schema public grant usage on sequences to %I',
          current_setting('devrounds.owner_role'), current_setting('devrounds.app_role'));
      end if;
    end
    $$`.execute(db)
}

async function assertSuperuser(db: Kysely<Database>): Promise<void> {
  const { rows } = await sql<{ rolsuper: boolean }>`
    select rolsuper from pg_roles where rolname = current_user`.execute(db)
  if (!rows[0]?.rolsuper) fail('DR502', { reason: 'owner init needs a superuser connection, once' })
}

export async function ensureRole(
  db: Kysely<Database>,
  role: string,
  password: string,
  createDb: boolean,
): Promise<void> {
  // DDL takes no bind parameters; settings let format() quote the identifier and the password.
  await sql`select set_config('devrounds.owner_role', ${role}, false),
    set_config('devrounds.owner_password', ${password}, false),
    set_config('devrounds.owner_createdb', ${createDb ? 'createdb' : 'nocreatedb'}, false)`.execute(db)
  await sql`
    do $$
    declare
      role_name text := current_setting('devrounds.owner_role');
    begin
      if not exists (select 1 from pg_roles where rolname = role_name) then
        execute format('create role %I', role_name);
      end if;
      execute format('alter role %I login nosuperuser bypassrls createrole %s password %L', role_name,
        current_setting('devrounds.owner_createdb'), current_setting('devrounds.owner_password'));
    end
    $$`.execute(db)
}
