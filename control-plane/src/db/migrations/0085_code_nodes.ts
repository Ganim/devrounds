import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// Code nodes (P7-T03, P7 design §2.C 12-16, §3.D).
//
// - jobs.code_node: the code node a job runs for (flows/code-node.ts CodeJob: flow, node, network, memory_mb,
//   timeout_s, secrets, output_schema); null for every other job. Dispatch reads its network, memory, timeout and
//   secrets over the engine job type's, and RunFinished checks the result against its output_schema.
// - secret_grants subject kind flow_node (flow_key + node_id): a secret granted to one node of a flow is not a grant
//   to another node of it, nor to the engine job type every code node runs as.
// - flow node kind code.
// - runs failure class output_invalid (DR370): the code node's result does not match its output_schema.
//
// No code_node_policies table: code nodes run only in a container (the engine job type's isolation), so the native
// machine list the design names has nothing to allow yet. It comes with the first tenant that needs mode none.
const CLASSES = `'check_red', 'environment', 'timeout', 'memory', 'infra', 'cancelled', 'unclassified', 'stalled',
  'no_outcome', 'limit', 'parked', 'output_invalid'`

const NODE_KINDS = `'job', 'wait', 'branch', 'park', 'finish', 'join', 'race', 'pull_request', 'cleanup', 'measure',
  'revert', 'patrol', 'approval', 'map', 'action', 'enqueue', 'code'`

const STATEMENTS = [
  'alter table flow_node_runs drop constraint flow_node_runs_kind_check',
  `alter table flow_node_runs add constraint flow_node_runs_kind_check check (kind in (${NODE_KINDS}))`,
  // 0046's: a code node waits on its job as a job node does.
  'alter table flow_node_runs drop constraint flow_node_runs_job_check',
  `alter table flow_node_runs add constraint flow_node_runs_job_check
    check (kind in ('job', 'cleanup', 'code') or job_id is null)`,
  'alter table jobs add column code_node jsonb',
  'alter table runs drop constraint runs_failure_class_check',
  `alter table runs add constraint runs_failure_class_check check (failure_class in (${CLASSES}))`,
  'alter table secret_grants add column flow_key text',
  'alter table secret_grants add column node_id text',
  'alter table secret_grants drop constraint secret_grants_subject_kind_check',
  `alter table secret_grants add constraint secret_grants_subject_kind_check
    check (subject_kind in ('job_type', 'provider', 'member', 'flow_node'))`,
  `alter table secret_grants add constraint secret_grants_flow_node_check
    check ((subject_kind = 'flow_node') = (flow_key is not null and node_id is not null))`,
  'drop index secret_grants_subject',
  // The subject columns are exclusive per kind, so the nulls of the other kinds never collide.
  `create unique index secret_grants_subject
    on secret_grants (secret_id, subject_kind, job_type_id, member_id, provider, flow_key, node_id) nulls not distinct`,
]

export const codeNodes: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
