import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'
import type { MigrationOptions } from './index.ts'

// Notifications (P5-T23, notifications/): web push devices, the dock's read marks and a pull request's review request.
//
// push_subscriptions: one browser's Web Push subscription (endpoint and its two keys, RFC 8291), owned by the member who
// subscribed on it. The endpoint is the browser's own address at its push service, so a second member signing in on the
// same browser takes the row over (notifications/push.ts). `failures` counts sends in a row that failed; past a few, or
// at a 404/410 from the push service, the row is deleted and the device subscribes again from the web.
//
// notification_reads: what a member dismissed from the dock among the control plane's own sources (a parked flow run, a
// session asking a question). An item id carries the moment it started (`<id>@<epoch ms>`), so a run parked again is
// a new item. The chat source keeps no row here: its read state is the chat service's own.
//
// pull_request_review_posts: the review request posted for one head of a pull request. The row is claimed before the
// post (message_id null) and completed after it, so two clicks, two tabs or a retry never post twice for one head.
const TABLES = [
  `create table push_subscriptions (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    member_id uuid not null,
    endpoint text not null check (endpoint ~ '^https://' and length(endpoint) <= 2000),
    p256dh text not null check (p256dh ~ '^[A-Za-z0-9_-]{80,100}$'),
    auth text not null check (auth ~ '^[A-Za-z0-9_-]{16,64}$'),
    label text not null check (char_length(label) between 1 and 100),
    created_at timestamptz not null default now(),
    last_ok_at timestamptz,
    failures int not null default 0 check (failures >= 0),
    unique (tenant_id, id),
    unique (tenant_id, endpoint),
    foreign key (tenant_id, member_id) references members (tenant_id, id)
  )`,
  `create table notification_reads (
    tenant_id uuid not null references tenants (id),
    member_id uuid not null,
    project_id uuid not null,
    source text not null check (source ~ '^[a-z][a-z0-9-]{0,39}$'),
    item text not null check (char_length(item) between 1 and 200),
    read_at timestamptz not null default now(),
    primary key (tenant_id, member_id, project_id, source, item),
    foreign key (tenant_id, member_id) references members (tenant_id, id),
    foreign key (tenant_id, project_id) references projects (tenant_id, id)
  )`,
  `create table pull_request_review_posts (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    pull_request_id uuid not null,
    head_sha text not null check (head_sha ~ '^[0-9a-f]{7,64}$'),
    conversation text not null check (char_length(conversation) between 1 and 100),
    message_id text check (char_length(message_id) between 1 and 100),
    url text check (url ~ '^https://' and length(url) <= 2000),
    created_by uuid not null,
    claimed_at timestamptz not null default now(),
    posted_at timestamptz,
    unique (tenant_id, id),
    unique (tenant_id, pull_request_id, head_sha),
    foreign key (tenant_id, pull_request_id) references pull_requests (tenant_id, id),
    foreign key (tenant_id, created_by) references members (tenant_id, id),
    check ((posted_at is null) = (message_id is null))
  )`,
]

// Why security definer: the push loop (notifications/loop.ts) finds the tenants with a subscribed device before any
// tenant is chosen, then reads and sends inside each. Same hardening as managed_secret_tenants (0041); ids only.
const PUSH_TENANTS = `create function push_tenants()
  returns table (tenant_id uuid)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$ select distinct s.tenant_id from public.push_subscriptions s $$`

export function notifications({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      const statements = [
        ...TABLES,
        ...['push_subscriptions', 'notification_reads', 'pull_request_review_posts'].flatMap((table) =>
          isolate(table, 'tenant_id'),
        ),
        // FKs no other index leads with (0007_fk_indexes).
        'create index push_subscriptions_member_id on push_subscriptions (tenant_id, member_id)',
        'create index notification_reads_project_id on notification_reads (tenant_id, project_id)',
        'create index pull_request_review_posts_created_by on pull_request_review_posts (tenant_id, created_by)',
        // The pull request view shows its review request (web/src/data/topics.ts `pull`).
        `create trigger pull_request_review_posts_live after insert or update or delete on pull_request_review_posts
          for each row execute function live_notify('pull', '', '')`,
        PUSH_TENANTS,
        'revoke all on function push_tenants() from public',
      ]
      for (const statement of statements) await sql.raw(statement).execute(db)
      await sql`grant execute on function push_tenants() to ${sql.id(appRole)}`.execute(db)
    },
  }
}
