import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// The correction loop (P4-T14, P4 design §2.H 40, §3.H). 0050 is left to the P4-T05 lane; Kysely only refuses a name
// below one already applied, so the gap is harmless.
//
// pull_requests gains merged_at and merge_commit_sha, as the code host reports them on a merged pull request: the
// measure node compares the indicator before and after merged_at, and a revert reverts merge_commit_sha. Both stay
// null on rows merged before this migration and on hosts that do not report them.
//
// measurements: one verdict per finding task and pull request (flows/correction.ts). `before` and `after` are the two
// windows as the measure node read them (value, samples, from, to); `revert_task_id` is the task the revert node opened
// for a change that did not improve its indicator. A rerun of the flow measures again and replaces the row.
const VERDICTS = `'improved', 'not_improved', 'insufficient'`

const STATEMENTS = [
  'alter table pull_requests add column merged_at timestamptz',
  `alter table pull_requests add column merge_commit_sha text check (merge_commit_sha ~ '^[0-9a-f]{40}$')`,
  `create table measurements (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    task_id uuid not null,
    flow_run_id uuid not null,
    pull_request_id uuid not null,
    indicator text not null check (length(indicator) between 1 and 300),
    threshold_pct int not null check (threshold_pct between 1 and 100),
    merged_at timestamptz not null,
    merge_commit_sha text check (merge_commit_sha ~ '^[0-9a-f]{40}$'),
    before jsonb not null,
    after jsonb not null,
    verdict text not null check (verdict in (${VERDICTS})),
    revert_task_id uuid,
    measured_at timestamptz not null default now(),
    unique (tenant_id, id),
    unique (tenant_id, task_id, pull_request_id),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, task_id) references tasks (tenant_id, id),
    foreign key (tenant_id, flow_run_id) references flow_runs (tenant_id, id),
    foreign key (tenant_id, pull_request_id) references pull_requests (tenant_id, id),
    foreign key (tenant_id, revert_task_id) references tasks (tenant_id, id),
    check (revert_task_id is null or verdict = 'not_improved')
  )`,
  ...isolate('measurements', 'tenant_id'),
  // FKs no other index leads with (0007_fk_indexes); (tenant_id, task_id) is led by the unique constraint.
  'create index measurements_project_id on measurements (tenant_id, project_id)',
  'create index measurements_flow_run_id on measurements (tenant_id, flow_run_id)',
  'create index measurements_pull_request_id on measurements (tenant_id, pull_request_id)',
  'create index measurements_revert_task_id on measurements (tenant_id, revert_task_id)',
  // The node kinds of 0046 plus measure and revert (flows/document.ts).
  'alter table flow_node_runs drop constraint flow_node_runs_kind_check',
  `alter table flow_node_runs add constraint flow_node_runs_kind_check check (kind in (
    'job', 'wait', 'branch', 'park', 'finish', 'join', 'race', 'pull_request', 'cleanup', 'measure', 'revert'))`,
]

export const measurements: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
