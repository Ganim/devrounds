import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// Configurações › Slots de trabalho (P5-T63, slots/service.ts): cx-env's work slots over DevRounds. A slot is a
// worktree of the project kept prepared on its base ref on one machine; every verb is a run of the project's
// `work-slot` job type in it, and that run writes back what it found (`report`). `action_*` names the latest verb's run,
// so the card reads busy, steps and outcome off the run itself. `failed_at` is when a refresh last failed: the
// tick retries it an hour later, counted from there and not from the health readings that ran since. `health` is the machine's last reading as the
// screen shows it (worktree, lane, template DB), kept whole because it is only ever drawn, never queried.
// work_slot_settings: the project's auto-refresh interval and the form choices the machine read from the repo.
const STATEMENTS = [
  `create table work_slots (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    machine_id uuid not null,
    name text not null check (name ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
    path text not null check (length(path) between 1 and 1000),
    checkout text not null check (length(checkout) between 1 and 1000),
    base_ref text not null default 'origin/trunk' check (length(base_ref) between 1 and 200),
    profile text not null default 'default' check (length(profile) between 1 and 100),
    extra_units jsonb not null default '[]',
    auto_refresh boolean not null default true,
    state text not null default 'new' check (state in ('new', 'ready', 'stale', 'failed')),
    prepared_at timestamptz,
    prep_head text,
    template_db text,
    last_refresh jsonb,
    last_start_ms integer check (last_start_ms >= 0),
    last_error text,
    failed_at timestamptz,
    health jsonb,
    health_at timestamptz,
    action_verb text,
    action_run_id uuid,
    action_detail text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (tenant_id, project_id, name),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, machine_id) references machines (tenant_id, id)
  )`,
  'create index work_slots_machine on work_slots (tenant_id, machine_id)',
  `create table work_slot_settings (
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    auto_refresh_minutes integer not null default 10 check (auto_refresh_minutes between 1 and 1440),
    options jsonb,
    updated_at timestamptz not null default now(),
    primary key (tenant_id, project_id),
    foreign key (tenant_id, project_id) references projects (tenant_id, id)
  )`,
]

export const workSlots: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of [
      ...STATEMENTS,
      ...isolate('work_slots', 'tenant_id'),
      ...isolate('work_slot_settings', 'tenant_id'),
    ])
      await sql.raw(statement).execute(db)
  },
}
