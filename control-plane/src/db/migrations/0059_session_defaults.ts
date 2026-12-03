import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// What "Novo terminal" opens in a project (P5-T45, sessions/defaults.ts): the cx-env V2 panel opens a terminal in one
// click, so the job type, directory, machine pin, model and start commands are the project's, set once in its
// advanced settings instead of a form before each open. One row per project; without one a launch repeats the newest
// top-level session's job (launchSession).
// - model: switched to after the first turn with the job type's model command (as the web's open dialog did).
// - start_commands: instructions queued in order right after the open (a slash command, a first prompt).
const TABLES = [
  `create table session_defaults (
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    job_type_id uuid not null,
    cwd text not null check (length(cwd) between 1 and 1000),
    machine_id uuid,
    model text check (length(model) between 1 and 200),
    start_commands jsonb not null default '[]' check (jsonb_typeof(start_commands) = 'array'),
    updated_by uuid not null,
    updated_at timestamptz not null default now(),
    primary key (tenant_id, project_id),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, job_type_id) references job_types (tenant_id, id),
    foreign key (tenant_id, machine_id) references machines (tenant_id, id),
    foreign key (tenant_id, updated_by) references members (tenant_id, id)
  )`,
]

export const sessionDefaults: Migration = {
  async up(db: Kysely<unknown>) {
    const statements = [
      ...TABLES,
      ...isolate('session_defaults', 'tenant_id'),
      // The FKs that do not lead the primary key need their own index (0007_fk_indexes).
      'create index session_defaults_job_type_id on session_defaults (tenant_id, job_type_id)',
      'create index session_defaults_machine_id on session_defaults (tenant_id, machine_id)',
      'create index session_defaults_updated_by on session_defaults (tenant_id, updated_by)',
    ]
    for (const statement of statements) await sql.raw(statement).execute(db)
  },
}
