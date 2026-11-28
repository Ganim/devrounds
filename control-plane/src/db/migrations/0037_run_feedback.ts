import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// A person's verdict on one ended run (P5-T26): good or bad, with an optional note. One row per member and run, so a
// member edits their verdict instead of stacking votes, and the indicators count runs, not clicks (runs/feedback.ts).
// Only human members write it: an agent judging its own run would grade the work it is being measured on.
// Migrations take the next free number at merge (Kysely refuses one named below an applied one).
const TABLES = [
  `create table run_feedback (
    tenant_id uuid not null references tenants (id),
    run_id uuid not null,
    member_id uuid not null,
    rating text not null check (rating in ('good', 'bad')),
    note text check (char_length(note) between 1 and 2000),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (tenant_id, run_id, member_id),
    foreign key (tenant_id, run_id) references runs (tenant_id, id),
    foreign key (tenant_id, member_id) references members (tenant_id, id)
  )`,
]

export const runFeedback: Migration = {
  async up(db: Kysely<unknown>) {
    const statements = [
      ...TABLES,
      ...isolate('run_feedback', 'tenant_id'),
      // The primary key leads with (tenant_id, run_id); the member FK needs its own (0007_fk_indexes).
      'create index run_feedback_member_id on run_feedback (tenant_id, member_id)',
      // The run page and the indicators read it (0035_live_notify.ts): topic `run`, keyed by the rated run.
      `create trigger run_feedback_live after insert or update or delete on run_feedback
        for each row execute function live_notify('run', '', 'run_id')`,
    ]
    for (const statement of statements) await sql.raw(statement).execute(db)
  },
}
