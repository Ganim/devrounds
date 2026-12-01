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

const NODE_KINDS = ['job', 'wait', 'branch', 'park', 'finish', 'join', 'race', 'pull_request']

export function flowCheckouts(_options: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      const statements = [
        ...TABLES,
        ...isolate('checkouts', 'tenant_id'),
        ...FK_INDEXES.map(([table, column]) => `create index ${table}_${column} on ${table} (tenant_id, ${column})`),
        'alter table flow_node_runs drop constraint flow_node_runs_kind_check',
        `alter table flow_node_runs add constraint flow_node_runs_kind_check
          check (kind in (${NODE_KINDS.map((kind) => `'${kind}'`).join(', ')}))`,
      ]
      for (const statement of statements) await sql.raw(statement).execute(db)
    },
  }
}
