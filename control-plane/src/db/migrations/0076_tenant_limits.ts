import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'
import type { MigrationOptions } from './index.ts'

// Per-tenant limits and daily usage (P6-T14).
//
// tenant_limits: what the operator allows one tenant, key by key (tenancy/limits.ts lists the keys and their
// defaults for a tenant with no row). The app role may only read it: a limit is set by `devrounds-admin tenant limit
// set`, which connects as the owner, so no request can raise its own tenant's limit.
//
// tenant_usage_daily: one row per tenant and local day (the tenant's time zone). log_bytes is added to as segments
// arrive, because the log limit is checked on every segment; the other columns are recomputed by the hourly rollup
// (tenancy/usage.ts) from runs and artifacts.
//
// runs.log_truncated: the run's output went over the tenant's daily log budget, so only the lines before and the
// last segment were kept. log_segments.tail marks that last segment, which each newer segment replaces.
const TABLES = [
  `create table tenant_limits (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    key text not null check (key in (
      'api_requests_per_min', 'queued_jobs', 'machines', 'log_bytes_per_day', 'storage_bytes', 'machine_minutes_per_day'
    )),
    max bigint not null check (max >= 0),
    set_at timestamptz not null default now(),
    unique (tenant_id, key)
  )`,
  `create table tenant_usage_daily (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    day date not null,
    runs int not null default 0,
    run_seconds bigint not null default 0,
    machine_minutes bigint not null default 0,
    log_bytes bigint not null default 0,
    storage_bytes bigint not null default 0,
    tokens_in bigint not null default 0,
    tokens_out bigint not null default 0,
    cost_usd numeric not null default 0,
    unique (tenant_id, day)
  )`,
]

// Why security definer: the hourly rollup (tenancy/usage.ts) finds the tenants before any is chosen, then computes
// inside each, as alert_tenants (0075). Ids only.
const USAGE_TENANTS = `create function usage_tenants()
  returns table (tenant_id uuid)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$ select t.id from public.tenants t $$`

export function tenantLimits({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      const statements = [
        ...TABLES,
        ...isolate('tenant_limits', 'tenant_id'),
        ...isolate('tenant_usage_daily', 'tenant_id'),
        'alter table runs add column log_truncated boolean not null default false',
        'alter table log_segments add column tail boolean not null default false',
        USAGE_TENANTS,
        'revoke all on function usage_tenants() from public',
      ]
      for (const statement of statements) await sql.raw(statement).execute(db)
      await sql`revoke insert, update, delete, truncate on tenant_limits from ${sql.id(appRole)}`.execute(db)
      await sql`grant execute on function usage_tenants() to ${sql.id(appRole)}`.execute(db)
    },
  }
}
