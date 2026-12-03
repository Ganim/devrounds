import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// The pull requests screen (P5-T78) shows what only the host's review graph tells: kody's verdict, open threads,
// reviewer names, failing checks and the head commit's time. The reconciliation reads it (providers/github/webhooks.ts)
// and replaces it whole, so one jsonb column, null until the first pass.
export const pullRequestDetail: Migration = {
  async up(db: Kysely<unknown>) {
    await sql`alter table pull_requests add column review_detail jsonb`.execute(db)
  },
}
