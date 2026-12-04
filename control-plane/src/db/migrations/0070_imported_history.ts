import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// Delivery history another system recorded before the project moved to DevRounds (P5-T75, stats/import-cx-env.ts):
// read-only facts the Métricas screen counts next to DevRounds' own, so its numbers match the old panel before the
// cut-over. `source` names that system (`cx-env`) and `source_id` its row, so a second import of the same file adds
// nothing. `kind`: `round` = a correction round of the pull request `repo#pr` (cx-env's actionable pr-round run);
// `card_start` = a run that started working the card `tag` (cx-env's task-to-pr run), the earliest being its start.
// Nothing writes these rows but the import, and nothing here is ever written back to the source.
const STATEMENTS = [
  `create table imported_history (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    source text not null check (source in ('cx-env')),
    source_id text not null check (length(source_id) between 1 and 200),
    kind text not null check (kind in ('round', 'card_start')),
    tag text check (length(tag) between 1 and 100),
    repo text check (length(repo) between 1 and 200),
    pr integer check (pr > 0),
    at timestamptz not null,
    imported_at timestamptz not null default now(),
    unique (tenant_id, project_id, source, source_id),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    check (kind <> 'round' or (repo is not null and pr is not null)),
    check (kind <> 'card_start' or tag is not null)
  )`,
  'create index imported_history_project on imported_history (tenant_id, project_id, kind)',
  // When a merged pull request's first commit was written, read once from the code host by the reconciliation's
  // backfill (engines/webhooks/loop.ts): the card start of a pull request no task ran that merged before review_detail
  // carried `firstAt`. Not in review_detail, which the PR screen reads whole and a merged one may not have.
  'alter table pull_requests add column first_commit_at timestamptz',
]

export const importedHistory: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of [...STATEMENTS, ...isolate('imported_history', 'tenant_id')])
      await sql.raw(statement).execute(db)
  },
}
