import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// The Métricas screen (P5-T64, stats/delivery.ts), cx-env V2's delivery stats over DevRounds' own facts:
// - pull_requests.opened_at: the code host's creation time (GitHub `created_at`), so card → PR and PR → merge have a
//   start. Backfilled from the stored webhook bodies; a pull request no stored body names stays null.
// - ready_at: the first time the pull request was ready to merge (not a draft, CI green, approved, not conflicting);
//   approved_at: the last time its review turned approved. Neither has a history before this migration.
// - conflict_episodes / conflicted_at: each time the host reports a conflict on a head it had not reported one on
//   (cx-env's `conflict:<head>` fingerprint), and when the last one began.
// - delivery_goals: a project's own target of a goal (stats/goals.ts); a missing row means the default.
const STATEMENTS = [
  'alter table pull_requests add column opened_at timestamptz',
  'alter table pull_requests add column ready_at timestamptz',
  'alter table pull_requests add column approved_at timestamptz',
  'alter table pull_requests add column conflict_episodes integer not null default 0 check (conflict_episodes >= 0)',
  'alter table pull_requests add column conflicted_at timestamptz',
  `update pull_requests p set opened_at = d.opened
    from (
      select w.tenant_id, w.repo, (w.body -> 'pull_request' ->> 'number')::int as number,
        min((w.body -> 'pull_request' ->> 'created_at')::timestamptz) as opened
      from webhook_deliveries w
      where w.event = 'pull_request'
        and w.repo is not null
        and jsonb_typeof(w.body -> 'pull_request' -> 'number') = 'number'
        and (w.body -> 'pull_request' ->> 'created_at') ~ '^\\d{4}-\\d{2}-\\d{2}T'
      group by 1, 2, 3
    ) d
    where p.tenant_id = d.tenant_id and p.repo = d.repo and p.number = d.number and p.opened_at is null`,
  `create table delivery_goals (
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    key text not null check (length(key) between 1 and 100),
    target double precision not null check (target >= 0),
    updated_by uuid not null,
    updated_at timestamptz not null default now(),
    primary key (tenant_id, project_id, key),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, updated_by) references members (tenant_id, id)
  )`,
]

export const delivery: Migration = {
  async up(db: Kysely<unknown>) {
    const statements = [
      ...STATEMENTS,
      ...isolate('delivery_goals', 'tenant_id'),
      // The FK that does not lead the primary key needs its own index (0007_fk_indexes).
      'create index delivery_goals_updated_by on delivery_goals (tenant_id, updated_by)',
    ]
    for (const statement of statements) await sql.raw(statement).execute(db)
  },
}
