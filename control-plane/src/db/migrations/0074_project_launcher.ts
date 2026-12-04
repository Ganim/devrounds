import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// Projects managed from the web (P5-T124, cx-env V2 `openProjects`): a member creates, renames, removes and picks the
// default project in the header's picker, with what "Novo terminal" opens in it.
// - projects.is_default: at most one per tenant (partial unique index); listed first, and the project a device opens
//   before it picked one.
// - projects.archived_at: cx-env's "Remover" takes a project off the list only; its data stays (keys, runs, events are
//   referenced everywhere), so a removed project is archived, not deleted.
// - session_defaults.job_type_id nullable: cx-env's form sets the folder and start commands of a project that has no
//   terminal agent yet; a launch then needs one (DR336 as before).
// - session_defaults.skip_permissions: cx-env's --dangerously-skip-permissions box. A launch with it asks the runtime's
//   own "ask for nothing" permission mode, stored per job in jobs.permission_mode over the job type's agent block.
const STATEMENTS = [
  'alter table projects add column is_default boolean not null default false',
  'alter table projects add column archived_at timestamptz',
  'create unique index projects_one_default on projects (tenant_id) where is_default',
  'alter table session_defaults alter column job_type_id drop not null',
  'alter table session_defaults add column skip_permissions boolean not null default false',
  'alter table jobs add column permission_mode text check (length(permission_mode) between 1 and 100)',
]

export const projectLauncher: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
