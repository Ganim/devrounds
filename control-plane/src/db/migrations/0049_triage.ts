import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// Triage (P5-T29, planning/triage.ts): what a task is, the triager's plans and questions, a person's answers and the
// files dropped on it.
//
// tasks.item_kind: bug, idea, feature, chore or question; null for a task nobody classified (every task before this).
//
// task_plans: one row per version of a task's plan, newest = highest version. Whoever writes it (the triager agent
// through `devrounds triage plan`, or a person) adds a version; nothing edits one. `questions` are the writer's open
// questions; `answers` the person's, one per question, written once (answered_at). Promoting the task accepts its
// newest version (accepted_at) in the transaction that starts the delivery flow.
//
// task_attachments + task_attachment_contents: a file dropped on a task. The bytes sit in a table of their own, so the
// live trigger on the metadata never serializes them (live_notify reads the whole row) and a later move to artifact
// storage (P4-T07) replaces only the contents table: the metadata row keeps its id, name, media type, size and
// sha256, and gains the artifact's id.
const ITEM_KINDS = `'bug', 'idea', 'feature', 'chore', 'question'`

// 5 MiB, planning/triage.ts MAX_ATTACHMENT_BYTES.
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024

const STATEMENTS = [
  `alter table tasks add column item_kind text check (item_kind in (${ITEM_KINDS}))`,
  `create table task_plans (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    task_id uuid not null,
    version int not null check (version >= 1),
    body text not null check (char_length(body) between 1 and 65536),
    questions jsonb not null default '[]' check (jsonb_typeof(questions) = 'array' and jsonb_array_length(questions) <= 20),
    answers jsonb check (jsonb_typeof(answers) = 'array'),
    written_by uuid not null,
    created_at timestamptz not null default now(),
    answered_by uuid,
    answered_at timestamptz,
    accepted_by uuid,
    accepted_at timestamptz,
    unique (tenant_id, id),
    unique (tenant_id, task_id, version),
    foreign key (tenant_id, task_id) references tasks (tenant_id, id),
    foreign key (tenant_id, written_by) references members (tenant_id, id),
    foreign key (tenant_id, answered_by) references members (tenant_id, id),
    foreign key (tenant_id, accepted_by) references members (tenant_id, id),
    check ((answers is null) = (answered_at is null) and (answered_at is null) = (answered_by is null)),
    check ((accepted_at is null) = (accepted_by is null))
  )`,
  `create table task_attachments (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    task_id uuid not null,
    name text not null check (char_length(name) between 1 and 200),
    media_type text not null check (media_type ~ '^[a-z0-9][a-z0-9.+-]*/[a-z0-9][a-z0-9.+-]*$' and length(media_type) <= 100),
    size int not null check (size between 1 and ${MAX_ATTACHMENT_BYTES}),
    sha256 bytea not null check (length(sha256) = 32),
    created_by uuid not null,
    created_at timestamptz not null default now(),
    unique (tenant_id, id),
    foreign key (tenant_id, task_id) references tasks (tenant_id, id),
    foreign key (tenant_id, created_by) references members (tenant_id, id)
  )`,
  `create table task_attachment_contents (
    tenant_id uuid not null references tenants (id),
    attachment_id uuid not null,
    content bytea not null,
    primary key (tenant_id, attachment_id),
    foreign key (tenant_id, attachment_id) references task_attachments (tenant_id, id) on delete cascade
  )`,
  ...['task_plans', 'task_attachments', 'task_attachment_contents'].flatMap((table) => isolate(table, 'tenant_id')),
  // FKs no other index leads with (0007_fk_indexes).
  'create index task_plans_written_by on task_plans (tenant_id, written_by)',
  'create index task_plans_answered_by on task_plans (tenant_id, answered_by)',
  'create index task_plans_accepted_by on task_plans (tenant_id, accepted_by)',
  'create index task_attachments_task_id on task_attachments (tenant_id, task_id)',
  'create index task_attachments_created_by on task_attachments (tenant_id, created_by)',
  // The work board's triage column and modal (web/src/data/topics.ts `plan`); the contents table sends nothing.
  `create trigger task_plans_live after insert or update or delete on task_plans
    for each row execute function live_notify('plan', '', '')`,
  `create trigger task_attachments_live after insert or update or delete on task_attachments
    for each row execute function live_notify('plan', '', '')`,
]

export const triage: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
