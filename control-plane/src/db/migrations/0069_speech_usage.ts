import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// The voice picker's daily budget (P5-T47, engines/speech/service.ts): what a metered transcriber (one that declares
// `dailyLimit`, e.g. Workers AI's 10,000 free neurons) spent per UTC day, so the composer shows "N de M hoje" as
// cx-env's voice_quota does. One row per tenant, provider and day, added to after each transcription.
const STATEMENTS = [
  `create table speech_usage (
    tenant_id uuid not null references tenants (id),
    provider text not null check (length(provider) between 1 and 100),
    day text not null check (day ~ '^\\d{4}-\\d{2}-\\d{2}$'),
    units double precision not null default 0 check (units >= 0),
    primary key (tenant_id, provider, day)
  )`,
]

export const speechUsage: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of [...STATEMENTS, ...isolate('speech_usage', 'tenant_id')])
      await sql.raw(statement).execute(db)
  },
}
