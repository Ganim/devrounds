import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// The vault (secrets/service.ts). Values are envelope-encrypted: AES-256-GCM under a per-tenant data key, the data key
// wrapped by a key encryption key that never lives in Postgres (secrets/kek.ts), so a dump of these tables decrypts
// nothing. kek_ref names the KEK a data key was wrapped by, so a vault started with another KEK answers DR505 instead
// of failing an authentication tag. At most one data key per tenant is live (retired_at null); retired ones stay, as
// values encrypted under them are still read.
//
// A secret is one row per (tenant, project or null for tenant-wide, name, environment) while not deleted; rotate
// replaces its ciphertext and moves version up, rm blanks the ciphertext and stamps deleted_at (the row stays for its
// grants and uses). The AAD binds a ciphertext to tenant, project, name, environment and version
// (secrets/crypto.ts), so a ciphertext copied into another row fails to decrypt.
//
// A grant names exactly one subject: a job type (by id, so `jobtype set` keeps it), a member or a provider key (no
// provider table before P4-T02). secret_uses records every resolution; never a value.
const TABLES = [
  `create table kek_data_keys (
    id uuid primary key,
    tenant_id uuid not null references tenants (id),
    wrapped_key bytea not null,
    kek_provider text not null,
    kek_ref text not null,
    created_at timestamptz not null default now(),
    retired_at timestamptz,
    encryptions bigint not null default 0 check (encryptions >= 0),
    unique (tenant_id, id)
  )`,
  `create unique index kek_data_keys_live on kek_data_keys (tenant_id) where retired_at is null`,
  `create table secrets (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid,
    name text not null check (name ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
    environment text not null default 'default' check (environment ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
    kind text not null default 'value' check (kind in ('value', 'browser_login', 'oauth')),
    version integer not null default 1 check (version >= 1),
    ciphertext bytea not null,
    nonce bytea not null,
    data_key_id uuid not null,
    created_by uuid not null,
    created_at timestamptz not null default now(),
    rotated_by uuid,
    rotated_at timestamptz,
    deleted_at timestamptz,
    check ((rotated_at is null) = (rotated_by is null)),
    unique (tenant_id, id),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, data_key_id) references kek_data_keys (tenant_id, id),
    foreign key (tenant_id, created_by) references members (tenant_id, id),
    foreign key (tenant_id, rotated_by) references members (tenant_id, id)
  )`,
  // nulls not distinct: two live tenant-wide secrets of one name would otherwise both fit.
  `create unique index secrets_live_name on secrets (tenant_id, project_id, name, environment) nulls not distinct
    where deleted_at is null`,
  `create table secret_grants (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    secret_id uuid not null,
    subject_kind text not null check (subject_kind in ('job_type', 'provider', 'member')),
    job_type_id uuid,
    member_id uuid,
    provider text check (provider ~ '^[a-z0-9][a-z0-9/._-]{0,127}$'),
    created_by uuid not null,
    created_at timestamptz not null default now(),
    check ((subject_kind = 'job_type') = (job_type_id is not null)),
    check ((subject_kind = 'member') = (member_id is not null)),
    check ((subject_kind = 'provider') = (provider is not null)),
    foreign key (tenant_id, secret_id) references secrets (tenant_id, id),
    foreign key (tenant_id, job_type_id) references job_types (tenant_id, id),
    foreign key (tenant_id, member_id) references members (tenant_id, id),
    foreign key (tenant_id, created_by) references members (tenant_id, id)
  )`,
  // One grant per subject; job_type_id, member_id and provider are exclusive, so the nulls never collide.
  `create unique index secret_grants_subject on secret_grants (secret_id, subject_kind, job_type_id, member_id, provider)
    nulls not distinct`,
  `create table secret_uses (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    secret_id uuid not null,
    version integer not null check (version >= 1),
    run_id uuid,
    task_id uuid,
    member_id uuid,
    provider text,
    tool text,
    at timestamptz not null default now(),
    foreign key (tenant_id, secret_id) references secrets (tenant_id, id),
    foreign key (tenant_id, run_id) references runs (tenant_id, id),
    foreign key (tenant_id, task_id) references tasks (tenant_id, id),
    foreign key (tenant_id, member_id) references members (tenant_id, id)
  )`,
]

// Same reason as 0007_fk_indexes: one index per composite FK the constraints above do not already lead with.
const FK_INDEXES: [table: string, column: string][] = [
  ['secrets', 'project_id'],
  ['secrets', 'data_key_id'],
  ['secrets', 'created_by'],
  ['secrets', 'rotated_by'],
  ['secret_grants', 'secret_id'],
  ['secret_grants', 'job_type_id'],
  ['secret_grants', 'member_id'],
  ['secret_grants', 'created_by'],
  ['secret_uses', 'secret_id'],
  ['secret_uses', 'run_id'],
  ['secret_uses', 'task_id'],
  ['secret_uses', 'member_id'],
]

export const secrets: Migration = {
  async up(db: Kysely<unknown>) {
    const statements = [
      ...TABLES,
      ...['kek_data_keys', 'secrets', 'secret_grants', 'secret_uses'].flatMap((table) => isolate(table, 'tenant_id')),
      ...FK_INDEXES.map(([table, column]) => `create index ${table}_${column} on ${table} (tenant_id, ${column})`),
      // A job type names the secrets its runs get: [{name, as, environment}] (job-types/file.ts).
      `alter table job_types add column secrets jsonb not null default '[]'`,
    ]
    for (const statement of statements) await sql.raw(statement).execute(db)
  },
}
