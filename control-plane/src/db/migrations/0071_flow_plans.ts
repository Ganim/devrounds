import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// The Esteira's stored plans (P5-T116, cx-env registry.ts plan/apply): an edit or a rollback made on the canvas is
// planned first, kept here under an id with what it would change (the diff, errors, risks, the flow's live runs), and
// applied by that id within its TTL, as cx-env's registry does in memory. Applying stores the document as the flow's
// next version (flows/service.ts putFlow) on the version it was planned on.
//
// report: what the plan answers (flows/esteira-plans.ts EsteiraPlan without id, times and versions).
// applied_version: the version the apply stored; null when the apply stored nothing (same document as the latest), so
// at most one plan names a version and the Esteira's history reads its action and reason (unique index below).
export const flowPlans: Migration = {
  async up(db: Kysely<unknown>) {
    const statements = [
      `create table flow_plans (
        id uuid primary key default gen_random_uuid(),
        tenant_id uuid not null references tenants (id),
        project_id uuid not null,
        flow_key text not null check (flow_key ~ '^[a-z][a-z0-9-]{0,99}$'),
        action text not null check (action in ('apply', 'rollback')),
        document jsonb not null,
        base_version integer check (base_version >= 1),
        reason text not null check (char_length(reason) between 1 and 500),
        report jsonb not null,
        created_by uuid not null,
        created_at timestamptz not null default now(),
        expires_at timestamptz not null,
        applied_at timestamptz,
        applied_version integer check (applied_version >= 1),
        check (applied_version is null or applied_at is not null),
        unique (tenant_id, id),
        foreign key (tenant_id, project_id) references projects (tenant_id, id),
        foreign key (tenant_id, created_by) references members (tenant_id, id)
      )`,
      ...isolate('flow_plans', 'tenant_id'),
      'create index flow_plans_flow on flow_plans (tenant_id, project_id, flow_key)',
      'create index flow_plans_created_by on flow_plans (tenant_id, created_by)',
      `create unique index flow_plans_applied_version on flow_plans (project_id, flow_key, applied_version)
        where applied_version is not null`,
    ]
    for (const statement of statements) await sql.raw(statement).execute(db)
  },
}
