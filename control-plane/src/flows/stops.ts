import { type Kysely, sql } from 'kysely'
import type { Database } from '../db/schema.ts'
import { DevRoundsError } from '../errors/error.ts'
import type { Sessions } from '../executor/gateway.ts'
import { prepareStop, runEvents } from '../runs/dispatch.ts'
import type { SchedulerLog } from '../scheduler/scheduler.ts'
import { withTenant } from '../tenancy/scope.ts'

/**
 * Stops the live run of every job node a flow run cancelled from inside a transaction that cannot reach an executor
 * (a race another branch won, a branch still out when the run parked: engine.ts cancelOpenNodes marks them
 * `stop: pending`). The scheduler runs it on every tick; the rows come from flow_job_stops (0044) across tenants. A
 * queued or withdrawn run stops at once (prepareStop); a running one gets Stop cancel on its machine's session. Once
 * sent, or once the run ended anyway, the node run is marked `stop: sent`. A run whose machine is offline (DR350), or
 * a Stop its session would not take, stays pending for the next tick. The job's run ending moves nothing: its node run
 * is closed.
 */
export async function stopCancelledFlowJobs(
  db: Kysely<Database>,
  sessions: Sessions,
  log: SchedulerLog,
): Promise<void> {
  const { rows } = await sql<{ tenant_id: string; node_run_id: string; run_id: string }>`
    select tenant_id, node_run_id, run_id from flow_job_stops()`.execute(db)
  for (const row of rows) {
    const ctx = { db, tenantId: row.tenant_id }
    try {
      let sent = true
      try {
        const stop = await prepareStop(ctx, sessions, row.run_id)
        if (stop.ended) {
          if (stop.sendTo !== undefined) sessions.send(stop.sendTo, { type: 'Stop', run: row.run_id, reason: 'cancel' })
          for (const changed of stop.changed) runEvents.emit('changed', changed)
        } else {
          sent = sessions.send(stop.machineId, { type: 'Stop', run: row.run_id, reason: 'cancel' })
        }
      } catch (err) {
        // DR351: the run ended on its own; nothing left to stop.
        if (!(err instanceof DevRoundsError) || (err.code !== 'DR351' && err.code !== 'DR350')) throw err
        sent = err.code === 'DR351'
      }
      if (!sent) continue
      await withTenant(db, row.tenant_id, (trx) =>
        trx
          .updateTable('flow_node_runs')
          .set({ data: sql<string>`data || '{"stop":"sent"}'::jsonb` })
          .where('id', '=', row.node_run_id)
          .execute(),
      )
    } catch (err) {
      log.warn({ err, tenantId: row.tenant_id, run: row.run_id }, 'cancelled flow job not stopped')
    }
  }
}
