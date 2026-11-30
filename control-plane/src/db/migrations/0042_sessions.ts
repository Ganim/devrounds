import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'
import type { MigrationOptions } from './index.ts'

// Terminal sessions (P4-T08, sessions/service.ts): an agent CLI running interactively in a run's pseudo console, the
// cx-env model. A session is one job of a job type with a `terminal` block; `run_id` is its current run, which moves to
// a new run of the same job when a parked session resumes. State is what the agent last reported through its hooks
// (`devrounds session hook`), or parked/ended.
//
// session_instructions is the queue of what members and the parent run told the session: an instruction is delivered
// once (delivered_at), by the agent's Stop hook or typed into the terminal when the agent waits for input.
// session_attaches is the audit of every terminal attach: who, whether it could type, and how much it typed.
const TABLES = [
  `create table sessions (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    job_id uuid not null,
    run_id uuid not null,
    parent_session_id uuid,
    created_by uuid not null,
    mode text not null check (mode in ('hidden', 'visible')),
    state text not null default 'working'
      check (state in ('working', 'waiting_input', 'question', 'parked', 'ended')),
    state_at timestamptz not null default now(),
    last_report jsonb,
    created_at timestamptz not null default now(),
    ended_at timestamptz,
    unique (tenant_id, id),
    unique (tenant_id, job_id),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, job_id) references jobs (tenant_id, id),
    foreign key (tenant_id, run_id) references runs (tenant_id, id),
    foreign key (tenant_id, parent_session_id) references sessions (tenant_id, id),
    foreign key (tenant_id, created_by) references members (tenant_id, id),
    check ((state = 'ended') = (ended_at is not null))
  )`,
  `create table session_instructions (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    session_id uuid not null,
    kind text not null check (kind in ('prompt', 'answer')),
    body text not null check (char_length(body) between 1 and 20000),
    created_by uuid not null,
    -- The parent session's run when the parent sent it; null for a member.
    by_run_id uuid,
    created_at timestamptz not null default now(),
    delivered_at timestamptz,
    delivered_via text check (delivered_via in ('hook', 'typed', 'launch')),
    foreign key (tenant_id, session_id) references sessions (tenant_id, id),
    foreign key (tenant_id, created_by) references members (tenant_id, id),
    foreign key (tenant_id, by_run_id) references runs (tenant_id, id),
    check ((delivered_at is null) = (delivered_via is null))
  )`,
  `create table session_attaches (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    session_id uuid not null,
    run_id uuid not null,
    member_id uuid not null,
    by_run_id uuid,
    can_write boolean not null,
    started_at timestamptz not null default now(),
    ended_at timestamptz,
    input_bytes bigint not null default 0,
    input_frames int not null default 0,
    resizes int not null default 0,
    foreign key (tenant_id, session_id) references sessions (tenant_id, id),
    foreign key (tenant_id, run_id) references runs (tenant_id, id),
    foreign key (tenant_id, member_id) references members (tenant_id, id),
    foreign key (tenant_id, by_run_id) references runs (tenant_id, id)
  )`,
]

// [table, column] of every FK no other index leads with (0007_fk_indexes).
const FK_INDEXES: [string, string][] = [
  ['sessions', 'project_id'],
  ['sessions', 'run_id'],
  ['sessions', 'parent_session_id'],
  ['sessions', 'created_by'],
  ['session_instructions', 'session_id'],
  ['session_instructions', 'created_by'],
  ['session_instructions', 'by_run_id'],
  ['session_attaches', 'session_id'],
  ['session_attaches', 'run_id'],
  ['session_attaches', 'member_id'],
  ['session_attaches', 'by_run_id'],
]

// A session's page reads all three; they go out on the `run` topic (web/src/data/topics.ts), keyed by the session's
// current run where the row has it.
const LIVE: [table: string, project: string, key: string][] = [
  ['sessions', 'project_id', 'run_id'],
  ['session_instructions', '', ''],
  ['session_attaches', '', 'run_id'],
]

// Why security definer: the parking sweep (sessions/park.ts) finds the idle sessions of every tenant before any tenant is
// chosen, then parks each inside its tenant. Same hardening as expired_offers (0013). A session parks once it has
// waited for input longer than its job type's terminal.park_after_s.
const IDLE_SESSIONS = `create function idle_sessions()
  returns table (tenant_id uuid, session_id uuid)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$
    select s.tenant_id, s.id from public.sessions s
    join public.runs r on r.tenant_id = s.tenant_id and r.id = s.run_id
    join public.job_types t on t.tenant_id = r.tenant_id and t.id = r.job_type_id
    where s.state = 'waiting_input' and t.terminal is not null
      and s.state_at + make_interval(secs => (t.terminal ->> 'park_after_s')::int) < now()
  $$`

export function sessions({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      const statements = [
        ...TABLES,
        ...['sessions', 'session_instructions', 'session_attaches'].flatMap((table) => isolate(table, 'tenant_id')),
        ...FK_INDEXES.map(([table, column]) => `create index ${table}_${column} on ${table} (tenant_id, ${column})`),
        // What the Stop hook and the typing path look for: the oldest instruction not delivered yet.
        `create index session_instructions_pending on session_instructions (tenant_id, session_id, created_at)
        where delivered_at is null`,
        // The parking sweep (sessions/park.ts) reads the sessions waiting for input across tenants.
        `create index sessions_waiting on sessions (state_at) where state = 'waiting_input'`,
        ...LIVE.map(
          ([table, project, key]) => `create trigger ${table}_live after insert or update or delete on ${table}
          for each row execute function live_notify('run', '${project}', '${key}')`,
        ),
        // The job type's `terminal` block (job-types/file.ts JobTypeTerminal); null: its runs have no terminal.
        'alter table job_types add column terminal jsonb',
        IDLE_SESSIONS,
        'revoke all on function idle_sessions() from public',
      ]
      for (const statement of statements) await sql.raw(statement).execute(db)
      await sql`grant execute on function idle_sessions() to ${sql.id(appRole)}`.execute(db)
    },
  }
}
