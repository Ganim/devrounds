import { type Kysely, sql } from 'kysely'
import type { HealthResponse } from '../api-types.ts'
import type { Database } from '../db/schema.ts'

export type HealthService = { check(): Promise<HealthResponse> }

export function healthService(db: Kysely<Database>): HealthService {
  return {
    async check() {
      // A down database is a fact the endpoint reports, not an error: the process itself is up.
      const database = await sql`select 1`.execute(db).then(
        () => true,
        () => false,
      )
      return { status: 'ok', database }
    },
  }
}
