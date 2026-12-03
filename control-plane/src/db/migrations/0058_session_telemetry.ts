import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// What a terminal session's agent reports besides its state (P5-T47, sessions/telemetry.ts): the model, the context
// window's use, its subagents and the slash commands of its checkout, user and plugins. One jsonb the hooks overwrite
// field by field (sessions/service.ts report()); the shape is TelemetrySchema, checked at the route. Null until the
// first hook of a runtime that reads it.
const STATEMENTS = ['alter table sessions add column telemetry jsonb']

export const sessionTelemetry: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
