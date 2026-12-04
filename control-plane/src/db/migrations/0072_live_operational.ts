import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// The operational view live over SSE (P5 criterion 1): the tables its screens read that sent nothing, so they polled.
// Webhook triggers and their fires (Gatilhos, Fluxo › Definição), agent budgets (Fluxo › Agentes) and work slots with
// their settings (Configurações › Slots) now NOTIFY like the tables of 0035_live_notify.ts. A fire has no project
// column: its event reaches every project of the tenant, as `criteria` does. Same shape as WATCHED there; every topic
// needs an entry in web/src/data/topics.ts (contract.test.ts).
export const WATCHED: [table: string, topic: string, project: string, key: string][] = [
  ['triggers', 'trigger', 'project_id', ''],
  ['trigger_fires', 'trigger', '', ''],
  ['agent_budgets', 'job', 'project_id', ''],
  ['work_slots', 'slot', 'project_id', ''],
  ['work_slot_settings', 'slot', 'project_id', ''],
]

export const liveOperational: Migration = {
  async up(db: Kysely<unknown>) {
    for (const [table, topic, project, key] of WATCHED) {
      await sql
        .raw(
          `create trigger ${table}_live after insert or update or delete on ${table}
            for each row execute function live_notify('${topic}', '${project}', '${key}')`,
        )
        .execute(db)
    }
  },
}
