import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// The PRs screen's Slack settings and its publish composer (P5-T111, P5-T112; cx-env pr-store.ts panel_settings and
// pr-panel.ts publish).
//
// pull_request_review_settings: one row per project, shared by its members (the team decides where its RFRs go): the
// channel per task-key prefix, who is mentioned, and per-channel overrides (notifications/review-settings.ts).
//
// pull_request_review_posts moves from "one post per head" to "one post per destination": the composer sends a pull
// request to a channel AND a person, and may post again where it already did. `conversation` is now the destination's
// ref (a conversation id, or `@<person id>` for a DM), `label` the name it had when posted (`#canal`, `@Nome`). The
// per-head unique goes; one claim in flight per destination keeps two clicks or a retry from posting twice.
export const reviewSettings: Migration = {
  async up(db: Kysely<unknown>) {
    const statements = [
      `create table pull_request_review_settings (
        tenant_id uuid not null references tenants (id),
        project_id uuid not null,
        settings jsonb not null,
        updated_by uuid not null,
        updated_at timestamptz not null default now(),
        primary key (tenant_id, project_id),
        foreign key (tenant_id, project_id) references projects (tenant_id, id),
        foreign key (tenant_id, updated_by) references members (tenant_id, id)
      )`,
      ...isolate('pull_request_review_settings', 'tenant_id'),
      'create index pull_request_review_settings_updated_by on pull_request_review_settings (tenant_id, updated_by)',
      `create trigger pull_request_review_settings_live after insert or update or delete on pull_request_review_settings
        for each row execute function live_notify('pull', '', '')`,
      // Found by its columns: Postgres truncated the generated name past 63 characters.
      `do $$
      declare name text;
      begin
        select c.conname into strict name from pg_constraint c
          where c.conrelid = 'pull_request_review_posts'::regclass and c.contype = 'u'
            and (select array_agg(a.attname::text order by a.attname) from pg_attribute a
                 where a.attrelid = c.conrelid and a.attnum = any (c.conkey)) = array['head_sha', 'pull_request_id', 'tenant_id'];
        execute format('alter table pull_request_review_posts drop constraint %I', name);
      end $$`,
      'alter table pull_request_review_posts add column label text check (char_length(label) between 1 and 200)',
      `create unique index pull_request_review_posts_claim on pull_request_review_posts (tenant_id, pull_request_id, conversation)
        where posted_at is null`,
      'create index pull_request_review_posts_pull_request on pull_request_review_posts (tenant_id, pull_request_id)',
    ]
    for (const statement of statements) await sql.raw(statement).execute(db)
  },
}
