import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// Slots › Trava de RAM (P5-T92): a person can let one machine take runs with no free memory for them, as cx-env's
// ram-gate bypass. scheduler/placeable.ts reads it: the machine counts as having room and its Offers carry a zero
// memory need, so the executor's admission does not delay them either (memory_critical still does).
export const ramGate: Migration = {
  async up(db: Kysely<unknown>) {
    await sql`alter table machines add column ram_gate_bypassed boolean not null default false`.execute(db)
  },
}
