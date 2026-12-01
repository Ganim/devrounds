import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'
import type { MigrationOptions } from './index.ts'

// Service job types (P4 design §2.B 9, F-0024; scheduler/services.ts). job_types.service is the file's `service` block.
// A services row is one service job type kept running on one machine: `run start --machine` creates or re-enables it,
// the scheduler tick starts a new job of it whenever its last job is no longer open, and a person's stop of one of its
// runs disables it (stopped_by). The control plane disables it too (stopped_by null, stop_reason) on a crash loop, a
// clean exit under on-failure, a revoked machine or a job type that is no longer a service. Numbered 0052: 0050 and
// 0051 were left to the lanes developed alongside.
const STATEMENTS = [
  'alter table job_types add column service jsonb',
  `create table services (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    job_type_id uuid not null,
    machine_id uuid not null,
    cwd text not null,
    queue_id uuid not null,
    args jsonb not null default '[]',
    env jsonb not null default '{}',
    enabled boolean not null default true,
    started_by uuid not null,
    started_at timestamptz not null default now(),
    stopped_by uuid,
    stopped_at timestamptz,
    stop_reason text check (char_length(stop_reason) <= 1000),
    last_job_id uuid,
    restarts int not null default 0 check (restarts >= 0),
    next_start_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (job_type_id, machine_id),
    unique (tenant_id, id),
    check (enabled = (stopped_at is null) and (stopped_at is null) = (stop_reason is null)),
    check (stopped_by is null or stopped_at is not null),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, job_type_id) references job_types (tenant_id, id),
    foreign key (tenant_id, machine_id) references machines (tenant_id, id),
    foreign key (tenant_id, queue_id) references queues (tenant_id, id),
    foreign key (tenant_id, started_by) references members (tenant_id, id),
    foreign key (tenant_id, stopped_by) references members (tenant_id, id),
    foreign key (tenant_id, last_job_id) references jobs (tenant_id, id)
  )`,
  ...isolate('services', 'tenant_id'),
  'alter table jobs add column service_id uuid',
  'alter table jobs add foreign key (tenant_id, service_id) references services (tenant_id, id)',
]

// Same reason as 0007_fk_indexes: one index per composite FK the constraints above do not already lead with.
const FK_INDEXES: [table: string, column: string][] = [
  ['services', 'project_id'],
  ['services', 'job_type_id'],
  ['services', 'machine_id'],
  ['services', 'queue_id'],
  ['services', 'started_by'],
  ['services', 'stopped_by'],
  ['services', 'last_job_id'],
  ['jobs', 'service_id'],
]

// Why security definer: as due_schedules (0014), every tick looks across tenants before any tenant is chosen; each
// start then happens inside its tenant. A service is due when it is enabled, its backoff has passed and its last job
// is no longer open.
const DUE_SERVICES = `create function due_services(p_now timestamptz)
  returns table (tenant_id uuid, service_id uuid)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$
    select s.tenant_id, s.id from public.services s
    where s.enabled and s.next_start_at <= p_now
      and not exists (select 1 from public.jobs j where j.id = s.last_job_id and j.state = 'open')
  $$`

export function services({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      const statements = [
        ...STATEMENTS,
        ...FK_INDEXES.map(([table, column]) => `create index ${table}_${column} on ${table} (tenant_id, ${column})`),
        // Read across tenants by every tick; only enabled services are in it.
        'create index services_due on services (next_start_at) where enabled',
        DUE_SERVICES,
        'revoke all on function due_services(timestamptz) from public',
      ]
      for (const statement of statements) await sql.raw(statement).execute(db)
      await sql`grant execute on function due_services(timestamptz) to ${sql.id(appRole)}`.execute(db)
    },
  }
}
