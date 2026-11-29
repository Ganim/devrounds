import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// The integrations, vault and issue-tracker pages (P5-T21).
//
// A human member reads an issue-tracking provider from the web (POST /api/hub/reads, engines/hub/calls.ts
// memberReadCaller): no run and no machine are involved, so hub_calls takes such a call with both null. The check keeps
// the two together, so a run's call always names the machine its hub forwarded it from.
//
// The vault and hub tables notify the live stream (0035_live_notify.ts) so the pages refresh when the CLI or a run
// changes them. Project '' on every one: the vault page lists the tenant's secrets whatever the project, and a hub call
// has no project column. Every topic needs an entry in web/src/data/topics.ts (contract.test.ts).
export const WATCHED: [table: string, topic: string, project: string, key: string][] = [
  ['secrets', 'vault', '', ''],
  ['secret_grants', 'vault', '', ''],
  ['providers', 'vault', '', ''],
  // A run's start reads its secrets (a use per secret) and an agent's tool calls land here one by one; live/hub.ts
  // throttles the `hub` topic so a busy run does not refetch the pages per call.
  ['secret_uses', 'hub', '', ''],
  ['hub_calls', 'hub', '', ''],
]

const trigger = ([table, topic, project, key]: [string, string, string, string]) =>
  `create trigger ${table}_live after insert or update or delete on ${table}
    for each row execute function live_notify('${topic}', '${project}', '${key}')`

export const hubMemberReads: Migration = {
  async up(db: Kysely<unknown>) {
    const statements = [
      'alter table hub_calls alter column run_id drop not null',
      'alter table hub_calls alter column machine_id drop not null',
      'alter table hub_calls add constraint hub_calls_run_has_machine check ((run_id is null) = (machine_id is null))',
      ...WATCHED.map(trigger),
    ]
    for (const statement of statements) await sql.raw(statement).execute(db)
  },
}
