import { type Kysely, sql } from 'kysely'
import type { Database } from '../db/schema.ts'
import type { Sessions } from '../executor/gateway.ts'
import type { SchedulerLog } from '../scheduler/scheduler.ts'
import { parkSession } from './service.ts'

/**
 * Parks every terminal session that has waited for input longer than its job type's `terminal.park_after_s`: its run
 * stops, which frees the machine's memory, and the next instruction (or `session resume`) continues the agent's
 * session in a new run (sessions/service.ts). The scheduler runs it on every tick; the rows come from idle_sessions
 * (0042) across tenants and each is checked again inside its tenant. A park that cannot reach the machine leaves the
 * session waiting, for the next tick.
 */
export async function parkIdleSessions(db: Kysely<Database>, sessions: Sessions, log: SchedulerLog): Promise<void> {
  const { rows } = await sql<{ tenant_id: string; session_id: string }>`
    select tenant_id, session_id from idle_sessions()`.execute(db)
  for (const row of rows) {
    try {
      await parkSession(db, sessions, row.tenant_id, row.session_id)
    } catch (err) {
      log.warn({ err, tenantId: row.tenant_id, sessionId: row.session_id }, 'session park failed')
    }
  }
}
