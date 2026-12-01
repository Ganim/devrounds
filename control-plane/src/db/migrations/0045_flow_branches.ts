import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import type { MigrationOptions } from './index.ts'

// join and race flow nodes (P4-T20, flows/engine.ts). A join or race node run stays open while its branches run; a
// node run inside a branch names it (parent_id) and the branch's label (branch). A run now has several open node runs
// at once, so 0029's one-open-per-run index becomes one open per run and branch: the block itself sits at the level
// it was entered on, each branch of an open block holds one open node run.
//
// A branch a race lost (or one still out when another branch parked the run) closes with outcome cancelled; a job
// node whose job may still run gets `stop: pending` in its data, and the scheduler stops that job's live run after
// the commit (flows/stops.ts), then writes `stop: sent`.
//
// Why security definer: the scheduler tick looks for those stops across tenants before any tenant is chosen, as
// due_flow_waits (0029) does; each stop then happens inside its tenant. Same hardening as resolve_token (0001).
const FLOW_JOB_STOPS = `create function flow_job_stops()
  returns table (tenant_id uuid, node_run_id uuid, run_id uuid)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$
    select n.tenant_id, n.id, r.id from public.flow_node_runs n
    join lateral (
      select id from public.runs where runs.job_id = n.job_id order by attempt desc limit 1
    ) r on true
    where n.data->>'stop' = 'pending'
  $$`

export function flowBranches({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      const statements = [
        'alter table flow_node_runs drop constraint flow_node_runs_kind_check',
        `alter table flow_node_runs add constraint flow_node_runs_kind_check
          check (kind in ('job', 'wait', 'branch', 'park', 'finish', 'join', 'race'))`,
        'alter table flow_node_runs add column parent_id uuid',
        `alter table flow_node_runs add column branch text check (branch ~ '^[a-z][a-z0-9_-]{0,63}$')`,
        'alter table flow_node_runs add check ((parent_id is null) = (branch is null))',
        `alter table flow_node_runs add constraint flow_node_runs_parent_fk
          foreign key (tenant_id, parent_id) references flow_node_runs (tenant_id, id)`,
        // Same reason as 0007_fk_indexes.
        'create index flow_node_runs_parent_id on flow_node_runs (tenant_id, parent_id)',
        'drop index flow_node_runs_open',
        `create unique index flow_node_runs_open on flow_node_runs
          (flow_run_id, coalesce(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), coalesce(branch, ''))
          where ended_at is null`,
        // Read across tenants by every tick; only pending stops are in it.
        `create index flow_node_runs_stop_pending on flow_node_runs (id) where data->>'stop' = 'pending'`,
        FLOW_JOB_STOPS,
        'revoke all on function flow_job_stops() from public',
      ]
      for (const statement of statements) await sql.raw(statement).execute(db)
      await sql`grant execute on function flow_job_stops() to ${sql.id(appRole)}`.execute(db)
    },
  }
}
