import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// Failure class parked (F-0116): an agent run that reported one of its job type's park labels (`no_change`, `needs_human`)
// ended as unclassified, so every agent that answered "nothing to change" raised the unclassified share of the day and
// opened a finding about a missing classify rule. Earlier parked runs keep unclassified: the correction loop measures
// the share before and after this change, and rewriting the days before would move its baseline. retry_on stays as it
// is: a parked run waits for a person, a retry would ask the agent the same question again.
const CLASSES = `'check_red', 'environment', 'timeout', 'memory', 'infra', 'cancelled', 'unclassified', 'stalled',
  'no_outcome', 'limit', 'parked'`

export const parkedClass: Migration = {
  async up(db: Kysely<unknown>) {
    await sql`alter table runs drop constraint runs_failure_class_check`.execute(db)
    await sql
      .raw(`alter table runs add constraint runs_failure_class_check check (failure_class in (${CLASSES}))`)
      .execute(db)
  },
}
