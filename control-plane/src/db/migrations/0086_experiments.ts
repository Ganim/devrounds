import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'
import type { MigrationOptions } from './index.ts'

// Agent experiments (P6-T09, P6 design §2.G 27-28, §3.I; experiments/service.ts).
//
// - experiment_datasets: one row per frozen version of a dataset; a version is never changed, a new case makes the
//   next version (experiment_cases copies the earlier version's cases).
// - experiments: a baseline and a candidate agent block of one job type over one dataset version, with its budget,
//   thresholds, the machine every case runs on (its throwaway checkouts are local to it), the gate file the arms are
//   scored with and the optional review job type. candidate_hash is experiments/file.ts agentHash of the candidate,
//   which `jobtype set` compares with the block it stores.
// - experiment_results: one row per case and arm, moved step by step by the scheduler tick (experiments/driver.ts):
//   checkout → agent → score (gate, review) → discard → done. The job ids of each step are kept so the tick reads the
//   step's outcome; `attempts` counts the one retry an infra failure gets.
// - jobs.experiment: { experiment, arm, agent } on a job an experiment made. Dispatch runs `agent` instead of the job
//   type's block, withholds the job type's own secrets (the code host token a ship step would push with) and mints
//   the run's hub token with experiment = true, so a publish-external hub tool answers a recorded stub.
// - job_types.experiment_id: the passed experiment the job type's current agent block shipped with.
// - running_experiments: what the tick polls, across tenants (security definer like due_flow_maps).
const TABLES = [
  `create table experiment_datasets (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null references projects (id),
    key text not null check (key ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
    version int not null check (version >= 1),
    created_by uuid not null references members (id),
    created_at timestamptz not null default now(),
    unique (tenant_id, project_id, key, version)
  )`,
  'create index experiment_datasets_project on experiment_datasets (project_id)',
  'create index experiment_datasets_created_by on experiment_datasets (created_by)',
  `create table experiment_cases (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    dataset_id uuid not null references experiment_datasets (id),
    task_key text not null,
    repo text not null check (length(repo) between 1 and 1000),
    base_ref text not null check (base_ref ~ '^[0-9a-f]{40}$'),
    reference_sha text not null check (reference_sha ~ '^[0-9a-f]{40}$'),
    input jsonb not null default '{}',
    unique (tenant_id, dataset_id, task_key)
  )`,
  'create index experiment_cases_dataset on experiment_cases (dataset_id)',
  `create table experiments (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null references projects (id),
    dataset_id uuid not null references experiment_datasets (id),
    job_type text not null,
    baseline jsonb not null,
    candidate jsonb not null,
    candidate_hash text not null check (candidate_hash ~ '^[0-9a-f]{64}$'),
    thresholds jsonb,
    budget_usd numeric not null check (budget_usd > 0),
    machine_id uuid not null references machines (id),
    workdir text not null,
    gate jsonb not null,
    review_job_type text,
    state text not null default 'queued' check (state in ('queued', 'running', 'done', 'cancelled')),
    verdict text check (verdict in ('passed', 'scored', 'failed')),
    verdict_reason text,
    summary jsonb,
    created_by uuid not null references members (id),
    created_at timestamptz not null default now(),
    started_at timestamptz,
    finished_at timestamptz,
    check ((state in ('done', 'cancelled')) = (finished_at is not null)),
    check ((state = 'done') = (verdict is not null))
  )`,
  'create index experiments_project on experiments (project_id, created_at desc)',
  'create index experiments_dataset on experiments (dataset_id)',
  'create index experiments_machine on experiments (machine_id)',
  'create index experiments_created_by on experiments (created_by)',
  `create index experiments_live on experiments (state) where state in ('queued', 'running')`,
  `create table experiment_results (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    experiment_id uuid not null references experiments (id),
    case_id uuid not null references experiment_cases (id),
    arm text not null check (arm in ('baseline', 'candidate')),
    step text not null default 'checkout'
      check (step in ('checkout', 'agent', 'score', 'discard', 'done', 'failed', 'cancelled')),
    attempts int not null default 0,
    path text not null,
    checkout_job_id uuid references jobs (id),
    agent_job_id uuid references jobs (id),
    discard_job_id uuid references jobs (id),
    review_job_id uuid references jobs (id),
    run_id uuid references runs (id),
    gate_run_id uuid references gates (id),
    review_run_id uuid references runs (id),
    ci_green boolean,
    pr_opened boolean,
    findings jsonb,
    tokens_in bigint,
    tokens_out bigint,
    cost_usd numeric,
    wall_s int,
    reason text,
    unique (tenant_id, experiment_id, case_id, arm)
  )`,
  'create index experiment_results_experiment on experiment_results (experiment_id)',
  `create index experiment_results_live on experiment_results (experiment_id)
    where step in ('checkout', 'agent', 'score', 'discard')`,
  'create index experiment_results_case on experiment_results (case_id)',
  'create index experiment_results_checkout_job on experiment_results (checkout_job_id)',
  'create index experiment_results_agent_job on experiment_results (agent_job_id)',
  'create index experiment_results_discard_job on experiment_results (discard_job_id)',
  'create index experiment_results_review_job on experiment_results (review_job_id)',
  'create index experiment_results_run on experiment_results (run_id)',
  'create index experiment_results_gate on experiment_results (gate_run_id)',
  'create index experiment_results_review_run on experiment_results (review_run_id)',
]

// A cancelled experiment, or one its budget stopped, stays polled until every checkout it made is discarded.
const LIVE_STEPS = `'checkout', 'agent', 'score', 'discard'`

const RUNNING_EXPERIMENTS = `create function running_experiments()
  returns table (tenant_id uuid, experiment_id uuid)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$
    select e.tenant_id, e.id from public.experiments e
    where e.state in ('queued', 'running')
      or exists (select 1 from public.experiment_results r where r.experiment_id = e.id and r.step in (${LIVE_STEPS}))
  $$`

export function experiments({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      const statements = [
        ...TABLES,
        ...isolate('experiment_datasets', 'tenant_id'),
        ...isolate('experiment_cases', 'tenant_id'),
        ...isolate('experiments', 'tenant_id'),
        ...isolate('experiment_results', 'tenant_id'),
        'alter table jobs add column experiment jsonb',
        'alter table job_types add column experiment_id uuid references experiments (id)',
        'create index job_types_experiment on job_types (experiment_id)',
        RUNNING_EXPERIMENTS,
        'revoke all on function running_experiments() from public',
      ]
      for (const statement of statements) await sql.raw(statement).execute(db)
      await sql`grant execute on function running_experiments() to ${sql.id(appRole)}`.execute(db)
    },
  }
}
