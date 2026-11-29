import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'
import type { MigrationOptions } from './index.ts'

// Webhook intake and the code host's state (engines/webhooks, P4 design §2.G 34-35). The control plane is never
// reachable from the internet: a relay receives the deliveries and the control plane pulls them (engines/webhooks/
// loop.ts), verifies each signature again on the raw body with the vault's webhook secret, and writes it here before it
// acknowledges it to the relay. The unique (tenant, provider, delivery_id) is the dedup: a delivery pulled twice (two
// serves, an ack lost) is stored and routed once. A delivery whose signature fails is kept without its body, never
// applied or routed, so a forged or misconfigured one is visible instead of silently dropped. origin `reconcile` rows
// are the events the reconciliation pass made up for a state change no delivery told (a dropped one); their
// delivery_id is derived from the state, so two passes over the same change store it once, and their
// signature_ok is true: the control plane read them from the host itself with its own credentials.
//
// vcs_installations mirrors what the code host says of each installation of the App (permissions, events, repos), so a
// drift from the App's manifest is visible. vcs_repos is the human decision of which project a repository's events
// belong to; a repository with no row is stored but neither applied nor routed. pull_requests is the code host's state
// per pull request as the deliveries and the reconciliation told it: ci_suites holds the result per check suite of the
// current head (reset when the head moves), and ci is their aggregate.
//
// triggers route an event to a flow: a match on provider, event, action and literal field values starts the flow for
// the pull request's task (or a finding opened for it). trigger_fires is the journal of every match, throttled ones
// included, and what the throttle counts.
const TABLES = [
  `create table webhook_deliveries (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    provider text not null,
    delivery_id text not null check (delivery_id ~ '^[A-Za-z0-9._:-]{1,120}$'),
    origin text not null check (origin in ('relay', 'reconcile')),
    event text not null,
    action text,
    repo text,
    project_id uuid,
    signature_ok boolean not null,
    body jsonb,
    received_at timestamptz not null,
    pulled_at timestamptz not null default now(),
    processed_at timestamptz,
    note text,
    check (signature_ok or body is null),
    unique (tenant_id, id),
    unique (tenant_id, provider, delivery_id),
    foreign key (tenant_id, project_id) references projects (tenant_id, id)
  )`,
  `create index webhook_deliveries_pulled_at on webhook_deliveries (tenant_id, pulled_at desc)`,
  // One row per tenant: the last pull from its relay and the last reconciliation pass, with the error each ended with.
  `create table webhook_status (
    tenant_id uuid primary key references tenants (id),
    last_pull_at timestamptz,
    last_pull_ok_at timestamptz,
    last_pull_error jsonb,
    last_reconcile_at timestamptz,
    last_reconcile_ok_at timestamptz,
    last_reconcile_error jsonb
  )`,
  `create table vcs_installations (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    provider text not null,
    installation_id bigint not null,
    account text,
    permissions jsonb not null default '{}',
    events text[] not null default '{}',
    repos text[] not null default '{}',
    suspended boolean not null default false,
    removed boolean not null default false,
    updated_at timestamptz not null default now(),
    unique (tenant_id, provider, installation_id)
  )`,
  `create table vcs_repos (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    provider text not null,
    repo text not null check (repo ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'),
    project_id uuid not null,
    created_by uuid not null,
    created_at timestamptz not null default now(),
    unique (tenant_id, provider, repo),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, created_by) references members (tenant_id, id)
  )`,
  `create table pull_requests (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    provider text not null,
    repo text not null,
    number integer not null check (number >= 1),
    task_id uuid,
    title text,
    state text not null default 'open' check (state in ('open', 'closed', 'merged')),
    draft boolean,
    head_ref text,
    head_sha text,
    base_ref text,
    mergeable boolean,
    review text check (review in ('approved', 'changes_requested')),
    ci text check (ci in ('pending', 'success', 'failure')),
    ci_suites jsonb not null default '{}',
    source_updated_at timestamptz,
    last_event_at timestamptz not null default now(),
    last_delivery_id uuid,
    unique (tenant_id, id),
    unique (tenant_id, provider, repo, number),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, task_id) references tasks (tenant_id, id),
    foreign key (tenant_id, last_delivery_id) references webhook_deliveries (tenant_id, id)
  )`,
  `create table triggers (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    key text not null check (key ~ '^[a-z][a-z0-9-]{0,99}$'),
    source text not null default 'webhook' check (source in ('webhook')),
    provider text not null,
    event text not null,
    actions text[] not null default '{}',
    filter jsonb not null default '{}',
    flow_key text not null,
    task text not null,
    throttle_per_h integer not null check (throttle_per_h between 1 and 1000),
    enabled boolean not null default true,
    updated_by uuid not null,
    updated_at timestamptz not null default now(),
    unique (tenant_id, id),
    unique (project_id, key),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, updated_by) references members (tenant_id, id)
  )`,
  `create table trigger_fires (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    trigger_id uuid not null,
    delivery_id uuid not null,
    subject text not null,
    outcome text not null check (outcome in ('started', 'running', 'throttled', 'no_task', 'failed')),
    flow_run_id uuid,
    task_id uuid,
    error_code text,
    error_data jsonb,
    at timestamptz not null default now(),
    check ((outcome = 'failed') = (error_code is not null)),
    foreign key (tenant_id, trigger_id) references triggers (tenant_id, id),
    foreign key (tenant_id, delivery_id) references webhook_deliveries (tenant_id, id),
    foreign key (tenant_id, flow_run_id) references flow_runs (tenant_id, id),
    foreign key (tenant_id, task_id) references tasks (tenant_id, id)
  )`,
  // The throttle counts a trigger's fires per subject over the last hour.
  'create index trigger_fires_subject on trigger_fires (tenant_id, trigger_id, subject, at desc)',
]

// Same reason as 0007_fk_indexes: one index per composite FK the constraints above do not already lead with.
const FK_INDEXES: [table: string, column: string][] = [
  ['webhook_deliveries', 'project_id'],
  ['vcs_repos', 'project_id'],
  ['vcs_repos', 'created_by'],
  ['pull_requests', 'project_id'],
  ['pull_requests', 'task_id'],
  ['pull_requests', 'last_delivery_id'],
  ['triggers', 'project_id'],
  ['triggers', 'updated_by'],
  ['trigger_fires', 'delivery_id'],
  ['trigger_fires', 'flow_run_id'],
  ['trigger_fires', 'task_id'],
]

const TENANT_TABLES = [
  'webhook_deliveries',
  'webhook_status',
  'vcs_installations',
  'vcs_repos',
  'pull_requests',
  'triggers',
  'trigger_fires',
]

// Why security definer: the intake loop finds the tenants to pull for before any tenant is chosen, as due_schedules
// (0014) does; each pull then happens inside its tenant. Only tenant ids come out. Same hardening as resolve_token
// (0001). A relay needs its address in the config, so a row with an empty config is not a relay to pull.
const FUNCTIONS = [
  `create function webhook_relay_tenants(p_provider text)
    returns table (tenant_id uuid)
    language sql stable security definer set search_path = pg_catalog, public, pg_temp
    as $$
      select p.tenant_id from public.providers p
      where p.provider = p_provider and p.enabled and p.config <> '{}'::jsonb
    $$`,
  `create function vcs_repo_tenants(p_provider text)
    returns table (tenant_id uuid)
    language sql stable security definer set search_path = pg_catalog, public, pg_temp
    as $$
      select distinct r.tenant_id from public.vcs_repos r where r.provider = p_provider
    $$`,
]

export function webhooks({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      const statements = [
        ...TABLES,
        ...TENANT_TABLES.flatMap((table) => isolate(table, 'tenant_id')),
        ...FK_INDEXES.map(([table, column]) => `create index ${table}_${column} on ${table} (tenant_id, ${column})`),
        ...FUNCTIONS,
        'revoke all on function webhook_relay_tenants(text) from public',
        'revoke all on function vcs_repo_tenants(text) from public',
      ]
      for (const statement of statements) await sql.raw(statement).execute(db)
      await sql`grant execute on function webhook_relay_tenants(text) to ${sql.id(appRole)}`.execute(db)
      await sql`grant execute on function vcs_repo_tenants(text) to ${sql.id(appRole)}`.execute(db)
    },
  }
}
