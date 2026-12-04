import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'
import type { MigrationOptions } from './index.ts'

// Fluxo's alerts, device preferences and agent proposals (F-0058, F-0059, F-0060; cx-env src/alerts and
// agent_proposals).
//
// alerts: what a rule of the alert loop (alerts/rules.ts) found in a project. One open row per (rule, key), refreshed
// while the condition holds (seen_at) and resolved the first tick it is gone. `notify` is what the delivery policy did
// with it (alerts/service.ts), once, when it opened.
//
// projects.alerts_baselined_at: the project's first alert tick, which records what already holds without pushing it
// (cx-env's `alerts.baseline` flag, per project here).
//
// push_subscriptions.prefs: what one device wants pushed (alerts/prefs.ts); null is everything.
//
// agent_proposals: a note or a flow definition an agent proposes from a run, never acted on until a human applies it
// (a definition is stored then as the flow's next version) or dismisses it. `agent` is the proposing run's job type,
// else the member's name. A definition's body carries the document and the plan made when it was proposed.
const TABLES = [
  `create table alerts (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    rule text not null check (rule ~ '^[a-z]+\\.[a-z]+$'),
    key text not null check (char_length(key) between 1 and 200),
    severity text not null check (severity in ('high', 'low')),
    title text not null check (char_length(title) between 1 and 300),
    body text check (char_length(body) <= 1000),
    url text check (url ~ '^#' and length(url) <= 300),
    opened_at timestamptz not null default now(),
    seen_at timestamptz not null default now(),
    resolved_at timestamptz,
    notify text check (notify in ('baseline', 'digest', 'pushed', 'summary', 'event', 'muted', 'capped', 'failed', 'quiet')),
    notified_at timestamptz,
    check ((notify is null) = (notified_at is null)),
    unique (tenant_id, id),
    foreign key (tenant_id, project_id) references projects (tenant_id, id)
  )`,
  `create table agent_proposals (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    kind text not null check (kind in ('note', 'definition')),
    title text not null check (char_length(title) between 1 and 240),
    body jsonb not null,
    agent text not null check (char_length(agent) between 1 and 100),
    created_by uuid not null,
    run_id uuid,
    flow_run_id uuid,
    created_at timestamptz not null default now(),
    status text not null default 'open' check (status in ('open', 'applied', 'dismissed')),
    decided_by uuid,
    decided_at timestamptz,
    decision text check (char_length(decision) <= 500),
    check ((status = 'open') = (decided_at is null) and (decided_at is null) = (decided_by is null)),
    unique (tenant_id, id),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, created_by) references members (tenant_id, id),
    foreign key (tenant_id, decided_by) references members (tenant_id, id),
    foreign key (tenant_id, run_id) references runs (tenant_id, id),
    foreign key (tenant_id, flow_run_id) references flow_runs (tenant_id, id)
  )`,
]

// Why security definer: the alert loop finds the tenants with a project before any tenant is chosen, then reads and
// writes inside each, as push_tenants (0047). Ids only.
const ALERT_TENANTS = `create function alert_tenants()
  returns table (tenant_id uuid)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$ select distinct p.tenant_id from public.projects p $$`

export function fluxoAlertsProposals({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      const statements = [
        ...TABLES,
        ...isolate('alerts', 'tenant_id'),
        ...isolate('agent_proposals', 'tenant_id'),
        `create unique index alerts_open on alerts (tenant_id, project_id, rule, key) where resolved_at is null`,
        'create index alerts_recent on alerts (tenant_id, project_id, opened_at desc)',
        'create index agent_proposals_recent on agent_proposals (tenant_id, project_id, created_at desc)',
        // FKs no other index leads with (0007_fk_indexes).
        'create index agent_proposals_created_by on agent_proposals (tenant_id, created_by)',
        'create index agent_proposals_decided_by on agent_proposals (tenant_id, decided_by)',
        'create index agent_proposals_run on agent_proposals (tenant_id, run_id)',
        'create index agent_proposals_flow_run on agent_proposals (tenant_id, flow_run_id)',
        'alter table projects add column alerts_baselined_at timestamptz',
        'alter table push_subscriptions add column prefs jsonb',
        // Propostas reads follow the conventions topic (web/src/data/topics.ts), as convention versions do.
        `create trigger agent_proposals_live after insert or update or delete on agent_proposals
          for each row execute function live_notify('conventions', 'project_id', '')`,
        ALERT_TENANTS,
        'revoke all on function alert_tenants() from public',
      ]
      for (const statement of statements) await sql.raw(statement).execute(db)
      await sql`grant execute on function alert_tenants() to ${sql.id(appRole)}`.execute(db)
    },
  }
}
