import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'
import type { MigrationOptions } from './index.ts'

// The integration hub (engines/hub, P4 design §2.B). A run whose job type has a `hub` block gets a capability token at
// dispatch (`drh_` + 256 random bits, only its SHA-256 here), delivered once in the Offer's secret_env. There is no
// static hub token: a token is good only while its run is admitted or running on the machine it was offered to, so
// it dies with the run without a revoke. Role `client` is an agent run calling tools; role `server` is the machine's
// hub process (a run of a job type with `hub: {serve: true}`), whose token is the hub's machine identity when it
// forwards a client's call. `families`, `max_risk` and `allow_publish` are the job type's at dispatch, so editing the
// job type never widens a token already handed out.
//
// hub_calls is the audit: one row per call that got as far as a tenant (a token that resolves to none is not
// attributable). Never a value: args_digest holds each argument's name with the SHA-256 and length of its value (URLs
// keep scheme, host and path), requests the method, URL without query and status of what the provider sent, and
// error_data the DevRoundsError data with vault values redacted.
//
// providers holds a tenant's settings for one provider (enabled, config with no secrets in it); no row means enabled
// with the provider's defaults.
const TABLES = [
  `create table hub_tokens (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    run_id uuid not null,
    token_hash bytea not null unique,
    role text not null check (role in ('client', 'server')),
    families text[] not null default '{}',
    max_risk text not null default 'read' check (max_risk in ('read', 'write-internal')),
    allow_publish text[] not null default '{}',
    created_at timestamptz not null default now(),
    expires_at timestamptz not null,
    unique (tenant_id, id),
    foreign key (tenant_id, run_id) references runs (tenant_id, id)
  )`,
  `create table hub_calls (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    run_id uuid not null,
    task_id uuid,
    member_id uuid not null,
    machine_id uuid not null,
    provider text,
    tool text not null,
    risk text check (risk in ('read', 'write-internal', 'publish-external')),
    outcome text not null check (outcome in ('ok', 'error', 'refused')),
    duration_ms integer not null check (duration_ms >= 0),
    args_digest jsonb not null default '{}',
    requests jsonb not null default '[]',
    error_code text,
    error_data jsonb,
    at timestamptz not null default now(),
    check ((outcome = 'ok') = (error_code is null)),
    foreign key (tenant_id, run_id) references runs (tenant_id, id),
    foreign key (tenant_id, task_id) references tasks (tenant_id, id),
    foreign key (tenant_id, member_id) references members (tenant_id, id),
    foreign key (tenant_id, machine_id) references machines (tenant_id, id)
  )`,
  `create index hub_calls_at on hub_calls (tenant_id, at desc)`,
  `create table providers (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    engine text not null,
    provider text not null check (provider ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
    enabled boolean not null default true,
    config jsonb not null default '{}',
    updated_by uuid not null,
    updated_at timestamptz not null default now(),
    unique (tenant_id, provider),
    foreign key (tenant_id, updated_by) references members (tenant_id, id)
  )`,
]

// Same reason as 0007_fk_indexes: one index per composite FK the constraints above do not already lead with.
const FK_INDEXES: [table: string, column: string][] = [
  ['hub_tokens', 'run_id'],
  ['hub_calls', 'run_id'],
  ['hub_calls', 'task_id'],
  ['hub_calls', 'member_id'],
  ['hub_calls', 'machine_id'],
  ['providers', 'updated_by'],
]

// Why security definer: the hub presents a token before any tenant is known, the same reason as resolve_token (0001).
// It returns only the tenant and the token's id; whether the token is still good (its run's state and machine) is
// read inside that tenant (engines/hub/tokens.ts). Same hardening: qualified names, pg_temp last, app role only.
const RESOLVE_HUB_TOKEN = `create function resolve_hub_token(hash bytea)
  returns table (tenant_id uuid, token_id uuid)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$
    select t.tenant_id, t.id from public.hub_tokens t where t.token_hash = hash and t.expires_at > now()
  $$`

export function hub({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      const statements = [
        ...TABLES,
        ...['hub_tokens', 'hub_calls', 'providers'].flatMap((table) => isolate(table, 'tenant_id')),
        ...FK_INDEXES.map(([table, column]) => `create index ${table}_${column} on ${table} (tenant_id, ${column})`),
        // A job type's hub block (job-types/file.ts JobTypeHub); null: its runs get no hub token.
        'alter table job_types add column hub jsonb',
        RESOLVE_HUB_TOKEN,
        'revoke all on function resolve_hub_token(bytea) from public',
      ]
      for (const statement of statements) await sql.raw(statement).execute(db)
      await sql`grant execute on function resolve_hub_token(bytea) to ${sql.id(appRole)}`.execute(db)
    },
  }
}
