import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// Files attached in a session's composer (P5-T30, sessions/attachments.ts): a pasted picture, a log, a zip. The agent
// runs on another machine than the control plane, so the instruction names each file and the agent fetches it with
// `devrounds session file`, with its run's hub token. The bytes sit in a table of their own, as task attachments do
// (0049_triage.ts), so a later move to artifact storage replaces only the contents table.

// 10 MiB, sessions/attachments.ts MAX_SESSION_FILE_BYTES.
const MAX_BYTES = 10 * 1024 * 1024

const STATEMENTS = [
  `create table session_attachments (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    session_id uuid not null,
    name text not null check (char_length(name) between 1 and 200),
    media_type text not null check (media_type ~ '^[a-z0-9][a-z0-9.+-]*/[a-z0-9][a-z0-9.+-]*$' and length(media_type) <= 100),
    size int not null check (size between 1 and ${MAX_BYTES}),
    sha256 bytea not null check (length(sha256) = 32),
    created_by uuid not null,
    created_at timestamptz not null default now(),
    unique (tenant_id, id),
    foreign key (tenant_id, session_id) references sessions (tenant_id, id),
    foreign key (tenant_id, created_by) references members (tenant_id, id)
  )`,
  `create table session_attachment_contents (
    tenant_id uuid not null references tenants (id),
    attachment_id uuid not null,
    content bytea not null,
    primary key (tenant_id, attachment_id),
    foreign key (tenant_id, attachment_id) references session_attachments (tenant_id, id) on delete cascade
  )`,
  ...['session_attachments', 'session_attachment_contents'].flatMap((table) => isolate(table, 'tenant_id')),
  // FKs no other index leads with (0007_fk_indexes).
  'create index session_attachments_session_id on session_attachments (tenant_id, session_id)',
  'create index session_attachments_created_by on session_attachments (tenant_id, created_by)',
]

export const sessionAttachments: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
