import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// The Agentes screen (P5-T53, planning/architect.ts), cx-env's Architect board on the triage of P5-T29:
// - item_kind `other`: an item dropped on the board before the triager classified it (cx-env's "Outro"); the triager
//   sets the real kind with `devrounds triage kind`. A null kind still means "not a board item".
// - projects.triage_auto_run_by: the board's "Auto" switch. Set, a plan the triager writes without questions is
//   promoted at once as this member, the human who turned it on (they delegate that one decision; answering the
//   triager stays a person's, DR453). Null = off.
const STATEMENTS = [
  'alter table tasks drop constraint tasks_item_kind_check',
  `alter table tasks add constraint tasks_item_kind_check check (item_kind in ('bug', 'idea', 'feature', 'chore', 'question', 'other'))`,
  'alter table projects add column triage_auto_run_by uuid',
  'alter table projects add foreign key (tenant_id, triage_auto_run_by) references members (tenant_id, id)',
  // The FK needs its own index (0007_fk_indexes).
  'create index projects_triage_auto_run_by on projects (tenant_id, triage_auto_run_by)',
]

export const architect: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
