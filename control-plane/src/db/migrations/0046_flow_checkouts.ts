import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'
import type { MigrationOptions } from './index.ts'

// task-to-pr (P4-T10, P4 design §2.G 33, 37). checkouts are the worktrees a run reported for a task (/work's handoff
// reports `worktree` and `branch`; flows/engine.ts recordCheckout), on the machine the run ran on: live while the
// task's work is in it. path_key is the path as Windows compares it (case and slash direction ignored), so the same
// worktree reported twice is one live row. A removed checkout stays as history and does not hold its path.
//
// flow_node_runs gains the pull_request kind: the node that links a pull request to the run's task and starts its
// flow (flows/document.ts).
const TABLES = [
  `create table checkouts (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    task_id uuid not null,
    machine_id uuid,
    run_id uuid,
    path text not null check (length(path) between 1 and 1000),
    path_key text generated always as (lower(rtrim(replace(path, '\\', '/'), '/'))) stored,
    branch text not null check (length(branch) between 1 and 300),
    state text not null default 'live' check (state in ('live', 'merged', 'removed')),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (tenant_id, id),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, task_id) references tasks (tenant_id, id),
    foreign key (tenant_id, machine_id) references machines (tenant_id, id),
    foreign key (tenant_id, run_id) references runs (tenant_id, id)
  )`,
  // One checkout holds a path at a time; recordCheckout's upsert targets this index.
  `create unique index checkouts_live_path on checkouts (project_id, path_key) where state <> 'removed'`,
]

// Same reason as 0007_fk_indexes: one index per composite FK the constraints above do not already lead with.
const FK_INDEXES: [table: string, column: string][] = [
  ['checkouts', 'project_id'],
  ['checkouts', 'task_id'],
  ['checkouts', 'machine_id'],
  ['checkouts', 'run_id'],
]

const NODE_KINDS = ['job', 'wait', 'branch', 'park', 'finish', 'join', 'race', 'pull_request', 'cleanup']
const FIRE_OUTCOMES = ['started', 'running', 'throttled', 'no_task', 'failed', 'pending', 'superseded']
const list = (values: string[]) => values.map((value) => `'${value}'`).join(', ')

// pr-round (P4-T17, P4 design §2.G 36). A cleanup node (flows/document.ts) waits on a job as a job node does. A wait
// with wake_on_fire also ends when a fire of its run's flow and source key is due (flows/engine.ts wakeDueFlowWaits).
// A trigger with debounce_s holds its fire `pending` until due_at, and a fire that met a live run of its flow waits
// pending for it to end; the newer pending fire of a flow and subject supersedes the older one (triggers.ts).
const PR_ROUND = [
  'alter table flow_node_runs add column wakes_on_fire boolean not null default false',
  `alter table flow_node_runs add constraint flow_node_runs_wakes_on_fire_check check (kind = 'wait' or not wakes_on_fire)`,
  // 0029's unnamed `kind = 'job' or job_id is null`.
  'alter table flow_node_runs drop constraint flow_node_runs_check1',
  `alter table flow_node_runs add constraint flow_node_runs_job_check check (kind in ('job', 'cleanup') or job_id is null)`,
  'alter table triggers add column debounce_s integer not null default 0 check (debounce_s between 0 and 3600)',
  'alter table trigger_fires drop constraint trigger_fires_outcome_check',
  `alter table trigger_fires add constraint trigger_fires_outcome_check check (outcome in (${list(FIRE_OUTCOMES)}))`,
  'alter table trigger_fires add column due_at timestamptz',
  'alter table trigger_fires add column input jsonb',
  'alter table trigger_fires add column pull_request_id uuid',
  `alter table trigger_fires add constraint trigger_fires_pending_check
    check (outcome <> 'pending' or (due_at is not null and input is not null))`,
  `alter table trigger_fires add constraint trigger_fires_pull_request_fkey
    foreign key (tenant_id, pull_request_id) references pull_requests (tenant_id, id)`,
  'create index trigger_fires_pull_request_id on trigger_fires (tenant_id, pull_request_id)',
  // Read across tenants by every tick; only pending fires are in it.
  `create index trigger_fires_due on trigger_fires (due_at) where outcome = 'pending'`,
]

// 0029's function (0045 kept it), plus the waits a due pending fire of their run's flow and source key wakes. Same
// hardening. One row per due wait: since 0045 each branch of a join or race can hold its own open wait, and the tick
// wakes all of a run's due waits in one pass (flows/engine.ts wakeDueFlowWaits).
const DUE_FLOW_WAITS = `create or replace function due_flow_waits(p_now timestamptz)
  returns table (tenant_id uuid, flow_run_id uuid)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$
    select n.tenant_id, n.flow_run_id from public.flow_node_runs n
    where n.ended_at is null and n.wake_at is not null
      and (n.wake_at <= p_now or (n.wakes_on_fire and exists (
        select 1 from public.flow_runs r
        join public.triggers t on t.project_id = r.project_id and t.flow_key = r.flow_key
        join public.trigger_fires f on f.trigger_id = t.id
        where r.id = n.flow_run_id and f.subject = r.source_key and f.outcome = 'pending' and f.due_at <= p_now)))
  $$`

// The pending fires due at p_now whose flow has no live run for their subject (that run ends first, and its end
// notifies the scheduler). Security definer for the reason of due_flow_waits: the tick reads every tenant's.
const DUE_TRIGGER_FIRES = `create function due_trigger_fires(p_now timestamptz)
  returns table (tenant_id uuid, fire_id uuid)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$
    select f.tenant_id, f.id from public.trigger_fires f
    join public.triggers t on t.id = f.trigger_id
    where f.outcome = 'pending' and f.due_at <= p_now
      and not exists (
        select 1 from public.flow_runs r
        where r.project_id = t.project_id and r.flow_key = t.flow_key and r.source_key = f.subject
          and r.state = 'running')
    order by f.due_at
  $$`

export function flowCheckouts({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      const statements = [
        ...TABLES,
        ...isolate('checkouts', 'tenant_id'),
        ...FK_INDEXES.map(([table, column]) => `create index ${table}_${column} on ${table} (tenant_id, ${column})`),
        'alter table flow_node_runs drop constraint flow_node_runs_kind_check',
        `alter table flow_node_runs add constraint flow_node_runs_kind_check check (kind in (${list(NODE_KINDS)}))`,
        ...PR_ROUND,
        DUE_FLOW_WAITS,
        DUE_TRIGGER_FIRES,
        'revoke all on function due_trigger_fires(timestamptz) from public',
      ]
      for (const statement of statements) await sql.raw(statement).execute(db)
      await sql`grant execute on function due_trigger_fires(timestamptz) to ${sql.id(appRole)}`.execute(db)
    },
  }
}
