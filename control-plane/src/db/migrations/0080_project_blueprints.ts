import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// Which blueprint a project started from (P7-T01, P7 design §2.A 6, §3.A). The catalog itself is files in the
// repository (blueprints/<key>/), so this table holds only the project's side: the blueprint and its version, the
// options chosen, the sha of the first commit and a digest of the rendered tree (`--adopt` compares it with the
// repository). One row per project: a project starts from one blueprint, once.
const STATEMENTS = [
  `create table project_blueprints (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    blueprint text not null check (blueprint ~ '^[a-z][a-z0-9-]{0,49}$'),
    version integer not null check (version >= 1),
    options jsonb not null,
    repo text not null check (char_length(repo) between 3 and 200),
    commit_sha text not null check (char_length(commit_sha) between 7 and 64),
    render_sha text not null check (char_length(render_sha) = 64),
    created_by uuid not null,
    created_at timestamptz not null default now(),
    unique (tenant_id, id),
    unique (tenant_id, project_id),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, created_by) references members (tenant_id, id)
  )`,
  ...isolate('project_blueprints', 'tenant_id'),
  'create index project_blueprints_created_by on project_blueprints (tenant_id, created_by)',
]

export const projectBlueprints: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
