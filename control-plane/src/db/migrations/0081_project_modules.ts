import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// The modules a project has from its blueprint (P7-T02, P7 design §2.B). `proposed` is a module whose pull request is
// open; `installed` is one that came with the first commit of `project new`. One row per project and module: adding
// a module again while its pull request is open updates that row.
const STATEMENTS = [
  `create table project_modules (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    module text not null check (module ~ '^[a-z][a-z0-9-]{0,49}$'),
    version integer not null check (version >= 1),
    options jsonb not null,
    state text not null check (state in ('proposed', 'installed')),
    pr_number integer check (pr_number > 0),
    installed_by uuid not null,
    created_at timestamptz not null default now(),
    unique (tenant_id, id),
    unique (tenant_id, project_id, module),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, installed_by) references members (tenant_id, id)
  )`,
  ...isolate('project_modules', 'tenant_id'),
  'create index project_modules_installed_by on project_modules (tenant_id, installed_by)',
]

export const projectModules: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
