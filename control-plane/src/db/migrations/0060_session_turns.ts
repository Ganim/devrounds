import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// The conversation of a terminal session (P5-T46, sessions/turns.ts): what the person said and what the agent answered,
// one row per turn, for the V2 session modal. The hooks bring them (`session hook prompt|stop`): the prompt as typed,
// the answer as the transcript's last assistant text. Never the tool calls or their output.
// - seq: the order and the paging cursor; two turns of one hook (the answer and the instruction the Stop hook hands
//   out) share a now().
const TABLES = [
  `create table session_turns (
    seq bigint generated always as identity primary key,
    tenant_id uuid not null references tenants (id),
    session_id uuid not null,
    role text not null check (role in ('user', 'assistant')),
    body text not null check (char_length(body) between 1 and 100000),
    created_at timestamptz not null default now(),
    foreign key (tenant_id, session_id) references sessions (tenant_id, id)
  )`,
]

export const sessionTurns: Migration = {
  async up(db: Kysely<unknown>) {
    const statements = [
      ...TABLES,
      ...isolate('session_turns', 'tenant_id'),
      // The modal pages a session's turns from the newest back.
      'create index session_turns_session on session_turns (tenant_id, session_id, seq)',
    ]
    for (const statement of statements) await sql.raw(statement).execute(db)
  },
}
