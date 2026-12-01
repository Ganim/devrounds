import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// Patrols (P4-T22, patrols/*). 0051 and 0052 are left to the P4-T05 and F-0024 lanes; Kysely only refuses a name below
// one already applied, so the gap is harmless.
//
// schedules: a schedule now starts either a job (as since 0014) or a flow run: flow_key on task_id with input. The
// flow's columns and the job's are exclusive, and last_flow_run_id is the run the previous fire started, which the
// next fire waits on while it runs, as last_job_id does for a job.
//
// patrol_versions: every patrol document as stored, never changed; `request` is the natural-language sentence it was
// compiled from, when it was. patrols: one row per patrol key, naming the armed version (null: disarmed), the work
// task its runs belong to and the schedule that starts them.
//
// review_comments: the inline review comments a code host delivered for a linked repository, one row per comment
// (an edit replaces the body). The review_comments source of a patrol reads them by author and day.
const STATEMENTS = [
  'alter table schedules alter column job_type_id drop not null',
  'alter table schedules alter column queue_id drop not null',
  'alter table schedules alter column cwd drop not null',
  `alter table schedules add column flow_key text check (flow_key ~ '^[a-z][a-z0-9-]{0,99}$')`,
  'alter table schedules add column task_id uuid',
  'alter table schedules add column input jsonb',
  'alter table schedules add column last_flow_run_id uuid',
  'alter table schedules add foreign key (tenant_id, task_id) references tasks (tenant_id, id)',
  'alter table schedules add foreign key (tenant_id, last_flow_run_id) references flow_runs (tenant_id, id)',
  `alter table schedules add constraint schedules_target_check check (
    (flow_key is null and task_id is null and input is null and last_flow_run_id is null
      and job_type_id is not null and queue_id is not null and cwd is not null)
    or (flow_key is not null and task_id is not null and input is not null
      and job_type_id is null and queue_id is null and cwd is null and machine_id is null and last_job_id is null))`,
  'create index schedules_task_id on schedules (tenant_id, task_id)',
  'create index schedules_last_flow_run_id on schedules (tenant_id, last_flow_run_id)',

  `create table patrol_versions (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    key text not null check (key ~ '^[a-z][a-z0-9-]{0,99}$'),
    version int not null check (version >= 1),
    document jsonb not null,
    document_sha text not null,
    request text check (length(request) between 1 and 4000),
    created_by uuid not null,
    created_at timestamptz not null default now(),
    unique (tenant_id, id),
    unique (project_id, key, version),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, created_by) references members (tenant_id, id)
  )`,
  ...isolate('patrol_versions', 'tenant_id'),
  'create index patrol_versions_project_id on patrol_versions (tenant_id, project_id)',
  'create index patrol_versions_created_by on patrol_versions (tenant_id, created_by)',

  `create table patrols (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    key text not null check (key ~ '^[a-z][a-z0-9-]{0,99}$'),
    armed_version_id uuid,
    task_id uuid,
    schedule_id uuid,
    armed_by uuid,
    armed_at timestamptz,
    updated_at timestamptz not null default now(),
    unique (tenant_id, id),
    unique (project_id, key),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, armed_version_id) references patrol_versions (tenant_id, id),
    foreign key (tenant_id, task_id) references tasks (tenant_id, id),
    foreign key (tenant_id, schedule_id) references schedules (tenant_id, id),
    foreign key (tenant_id, armed_by) references members (tenant_id, id),
    check ((armed_version_id is null) = (armed_by is null) and (armed_by is null) = (armed_at is null))
  )`,
  ...isolate('patrols', 'tenant_id'),
  'create index patrols_project_id on patrols (tenant_id, project_id)',
  'create index patrols_armed_version_id on patrols (tenant_id, armed_version_id)',
  'create index patrols_task_id on patrols (tenant_id, task_id)',
  'create index patrols_schedule_id on patrols (tenant_id, schedule_id)',
  'create index patrols_armed_by on patrols (tenant_id, armed_by)',

  `create table review_comments (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    provider text not null,
    repo text not null,
    number int not null check (number > 0),
    comment_id text not null check (length(comment_id) between 1 and 100),
    author text not null check (length(author) between 1 and 200),
    body text not null,
    path text,
    commented_at timestamptz not null,
    received_at timestamptz not null default now(),
    unique (tenant_id, id),
    unique (tenant_id, provider, repo, comment_id),
    foreign key (tenant_id, project_id) references projects (tenant_id, id)
  )`,
  ...isolate('review_comments', 'tenant_id'),
  // The source reads one project's comments of one repository by day.
  'create index review_comments_project_day on review_comments (tenant_id, project_id, repo, commented_at)',

  // The node kinds of 0050 plus patrol (flows/document.ts).
  'alter table flow_node_runs drop constraint flow_node_runs_kind_check',
  `alter table flow_node_runs add constraint flow_node_runs_kind_check check (kind in (
    'job', 'wait', 'branch', 'park', 'finish', 'join', 'race', 'pull_request', 'cleanup', 'measure', 'revert', 'patrol'))`,
]

export const patrols: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
