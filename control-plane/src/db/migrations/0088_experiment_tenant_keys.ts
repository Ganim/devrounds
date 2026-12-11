import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// F-0123: 0086_experiments referenced tenant tables by id alone, so a row could point at another tenant's project,
// machine, member, job, run, gate or experiment. Every such key becomes (tenant_id, x_id) -> (tenant_id, id), the
// experiment tables gain the unique (tenant_id, id) their children reference, and each single-column index gives way
// to one leading with tenant_id (catalog.ts foreignKeysWithoutIndex). Where a unique constraint already leads with the
// key's columns, the old index is dropped without a replacement.
const KEYS: { table: string; column: string; parent: string; constraint: string }[] = [
  { table: 'experiment_datasets', column: 'project_id', parent: 'projects', constraint: 'project_id' },
  { table: 'experiment_datasets', column: 'created_by', parent: 'members', constraint: 'created_by' },
  { table: 'experiment_cases', column: 'dataset_id', parent: 'experiment_datasets', constraint: 'dataset_id' },
  { table: 'experiments', column: 'project_id', parent: 'projects', constraint: 'project_id' },
  { table: 'experiments', column: 'dataset_id', parent: 'experiment_datasets', constraint: 'dataset_id' },
  { table: 'experiments', column: 'machine_id', parent: 'machines', constraint: 'machine_id' },
  { table: 'experiments', column: 'created_by', parent: 'members', constraint: 'created_by' },
  { table: 'experiment_results', column: 'experiment_id', parent: 'experiments', constraint: 'experiment_id' },
  { table: 'experiment_results', column: 'case_id', parent: 'experiment_cases', constraint: 'case_id' },
  { table: 'experiment_results', column: 'checkout_job_id', parent: 'jobs', constraint: 'checkout_job_id' },
  { table: 'experiment_results', column: 'agent_job_id', parent: 'jobs', constraint: 'agent_job_id' },
  { table: 'experiment_results', column: 'discard_job_id', parent: 'jobs', constraint: 'discard_job_id' },
  { table: 'experiment_results', column: 'review_job_id', parent: 'jobs', constraint: 'review_job_id' },
  { table: 'experiment_results', column: 'run_id', parent: 'runs', constraint: 'run_id' },
  { table: 'experiment_results', column: 'gate_run_id', parent: 'gates', constraint: 'gate_run_id' },
  { table: 'experiment_results', column: 'review_run_id', parent: 'runs', constraint: 'review_run_id' },
  { table: 'job_types', column: 'experiment_id', parent: 'experiments', constraint: 'experiment_id' },
]

const STATEMENTS = [
  'alter table experiment_datasets add unique (tenant_id, id)',
  'alter table experiment_cases add unique (tenant_id, id)',
  'alter table experiments add unique (tenant_id, id)',
  ...KEYS.map(
    ({ table, column, parent, constraint }) =>
      `alter table ${table} drop constraint ${table}_${constraint}_fkey,
        add constraint ${table}_${constraint}_fkey foreign key (tenant_id, ${column}) references ${parent} (tenant_id, id)`,
  ),
  // Covered by unique (tenant_id, project_id, key, version), (tenant_id, dataset_id, task_key) and
  // (tenant_id, experiment_id, case_id, arm). experiment_results_live stays: running_experiments() reads across tenants.
  'drop index experiment_datasets_project',
  'drop index experiment_cases_dataset',
  'drop index experiment_results_experiment',
  'drop index experiments_project',
  'create index experiments_project on experiments (tenant_id, project_id, created_at desc)',
  ...[
    ['experiment_datasets_created_by', 'experiment_datasets', 'created_by'],
    ['experiments_dataset', 'experiments', 'dataset_id'],
    ['experiments_machine', 'experiments', 'machine_id'],
    ['experiments_created_by', 'experiments', 'created_by'],
    ['experiment_results_case', 'experiment_results', 'case_id'],
    ['experiment_results_checkout_job', 'experiment_results', 'checkout_job_id'],
    ['experiment_results_agent_job', 'experiment_results', 'agent_job_id'],
    ['experiment_results_discard_job', 'experiment_results', 'discard_job_id'],
    ['experiment_results_review_job', 'experiment_results', 'review_job_id'],
    ['experiment_results_run', 'experiment_results', 'run_id'],
    ['experiment_results_gate', 'experiment_results', 'gate_run_id'],
    ['experiment_results_review_run', 'experiment_results', 'review_run_id'],
    ['job_types_experiment', 'job_types', 'experiment_id'],
  ].flatMap(([index, table, column]) => [
    `drop index ${index}`,
    `create index ${index} on ${table} (tenant_id, ${column})`,
  ]),
]

export const experimentTenantKeys: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
