import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// The visual gate (P4-T06, visual/service.ts; P4 design §2.D 26 and §3.D).
//
// visual_targets: one row per target key a project's `visual check` ever sent, with the spec and threshold of the
// last check (the repo file is the source; this row is what the gate saw) and that check's outcome.
//
// visual_baselines: the pictures a target is compared with, each an artifact of kind `baseline` (never expiring
// while it is proposed or approved). A run proposes; only a human approves or rejects (DR453), the conventions
// pattern. A baseline's key is its target, the browser it was taken with (engine_revision, binary_kind) and the
// spec's digest (page, viewport, theme), so a new browser revision or a changed viewport has no approved baseline
// until a human approves one: never a silent re-baseline. The partial unique index keeps one approved baseline per
// key. States: proposed -> approved | rejected | withdrawn (a newer proposal of the same key replaced it), approved
// -> superseded (a newer one was approved). A superseded, rejected or withdrawn baseline's artifact gets the private
// expiry, and the row goes with it (on delete cascade).
const TARGETS = `create table visual_targets (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  project_id uuid not null,
  key text not null check (key ~ '^[a-z0-9][a-z0-9._-]{0,99}$'),
  spec jsonb not null,
  threshold double precision not null check (threshold >= 0 and threshold <= 100),
  last_run_id uuid,
  last_outcome text check (last_outcome in ('pass', 'changed', 'new')),
  last_ratio double precision check (last_ratio >= 0 and last_ratio <= 100),
  last_checked_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, project_id, key),
  foreign key (tenant_id, project_id) references projects (tenant_id, id),
  foreign key (tenant_id, last_run_id) references runs (tenant_id, id) on delete set null (last_run_id)
)`

const BASELINES = `create table visual_baselines (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  project_id uuid not null,
  target_id uuid not null,
  artifact_id uuid not null,
  engine_revision text not null check (engine_revision ~ '^[A-Za-z0-9._-]{1,40}$'),
  binary_kind text not null check (binary_kind ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  spec_digest text not null check (spec_digest ~ '^[0-9a-f]{64}$'),
  state text not null check (state in ('proposed', 'approved', 'superseded', 'rejected', 'withdrawn')),
  run_id uuid not null,
  compared_to_id uuid,
  diff_artifact_id uuid,
  diff_ratio double precision check (diff_ratio >= 0 and diff_ratio <= 100),
  proposed_by uuid not null,
  created_at timestamptz not null default now(),
  decided_by uuid,
  decided_at timestamptz,
  reason text check (char_length(reason) <= 2000),
  unique (tenant_id, id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id),
  foreign key (tenant_id, target_id) references visual_targets (tenant_id, id),
  foreign key (tenant_id, artifact_id) references artifacts (tenant_id, id) on delete cascade,
  foreign key (tenant_id, diff_artifact_id) references artifacts (tenant_id, id) on delete set null (diff_artifact_id),
  foreign key (tenant_id, compared_to_id) references visual_baselines (tenant_id, id)
    on delete set null (compared_to_id),
  foreign key (tenant_id, run_id) references runs (tenant_id, id),
  foreign key (tenant_id, proposed_by) references members (tenant_id, id),
  foreign key (tenant_id, decided_by) references members (tenant_id, id),
  check ((state in ('approved', 'superseded', 'rejected')) = (decided_by is not null and decided_at is not null))
)`

export const visual: Migration = {
  async up(db: Kysely<unknown>) {
    const statements = [
      TARGETS,
      ...isolate('visual_targets', 'tenant_id'),
      'create index visual_targets_last_run_id on visual_targets (tenant_id, last_run_id)',
      BASELINES,
      ...isolate('visual_baselines', 'tenant_id'),
      `create unique index visual_baselines_approved on visual_baselines
        (tenant_id, target_id, engine_revision, binary_kind, spec_digest) where state = 'approved'`,
      'create index visual_baselines_target_id on visual_baselines (tenant_id, target_id, created_at desc)',
      'create index visual_baselines_project_id on visual_baselines (tenant_id, project_id, state)',
      'create index visual_baselines_artifact_id on visual_baselines (tenant_id, artifact_id)',
      'create index visual_baselines_diff_artifact_id on visual_baselines (tenant_id, diff_artifact_id)',
      'create index visual_baselines_compared_to_id on visual_baselines (tenant_id, compared_to_id)',
      'create index visual_baselines_run_id on visual_baselines (tenant_id, run_id)',
      'create index visual_baselines_proposed_by on visual_baselines (tenant_id, proposed_by)',
      'create index visual_baselines_decided_by on visual_baselines (tenant_id, decided_by)',
    ]
    for (const statement of statements) await sql.raw(statement).execute(db)
  },
}
