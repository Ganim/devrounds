import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// The pull requests view (P5-T19, parity row 30). Three more facts the code host's deliveries already tell, so the view
// reads them from pull_requests instead of from delivery bodies, whose shape is the host's:
// - labels: the label names as of the last event that listed them (the ready label is one of them);
// - behind: the host says the branch must take its base before it can merge; null until told, and again when the head
//   moves (engines/webhooks/intake.ts), since a new head is what brings the base in;
// - url: the pull request's page on the host, the view's link out.
//
// pull_requests notifies the live stream (0035_live_notify.ts) as `pull`, so the view refreshes when a delivery or the
// reconciliation changes a row. Every topic needs an entry in web/src/data/topics.ts (contract.test.ts).
export const WATCHED: [table: string, topic: string, project: string, key: string][] = [
  ['pull_requests', 'pull', 'project_id', ''],
]

const trigger = ([table, topic, project, key]: [string, string, string, string]) =>
  `create trigger ${table}_live after insert or update or delete on ${table}
    for each row execute function live_notify('${topic}', '${project}', '${key}')`

export const pullRequestView: Migration = {
  async up(db: Kysely<unknown>) {
    const statements = [
      `alter table pull_requests add column labels text[] not null default '{}'`,
      'alter table pull_requests add column behind boolean',
      `alter table pull_requests add column url text check (url ~ '^https://' and length(url) <= 2000)`,
      ...WATCHED.map(trigger),
    ]
    for (const statement of statements) await sql.raw(statement).execute(db)
  },
}
