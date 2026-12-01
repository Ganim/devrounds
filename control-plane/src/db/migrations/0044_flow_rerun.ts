import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// Reruns of a flow run (P4-T19, flows/service.ts rerunFlowRun). `reruns` counts a person's reruns of the run and each
// node run carries the rerun that made it, so max_visits bounds one rerun and a rerun starts the bound again.
// `prev_id` is the node run whose outcome entered this one (null for the start, and for rows written before this
// migration): a rerun from a node enters it again with what its last visit was entered with, without running the
// nodes before it again.
const STATEMENTS = [
  'alter table flow_runs add column reruns integer not null default 0 check (reruns >= 0)',
  'alter table flow_node_runs add column rerun integer not null default 0 check (rerun >= 0)',
  'alter table flow_node_runs add column prev_id uuid',
  `alter table flow_node_runs add constraint flow_node_runs_prev_fk
    foreign key (tenant_id, prev_id) references flow_node_runs (tenant_id, id)`,
  // Same reason as 0007_fk_indexes.
  'create index flow_node_runs_prev_id on flow_node_runs (tenant_id, prev_id)',
]

export const flowRerun: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
