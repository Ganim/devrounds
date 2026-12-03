import { sql } from 'kysely'
import { fail } from '../errors/error.ts'
import { recordOpsEvent } from '../planning/ops-event.ts'
import { type Ctx, run } from '../planning/resolve.ts'
import { loadRunView, type RunView, requireRunId } from './view.ts'

/**
 * Moves queued run `runId` to the front of its queue: claim_run (0057) offers it before every other run of the queue
 * that was not prioritized later. Queue priority still ranks the queues, and the run still needs a machine with room,
 * its dependencies and its backoff, so the front of the queue is not a start. A run past queued answers DR351. Any
 * member may, as with `run stop` and retry: it reorders waiting work and loses none. Recorded in the project history.
 */
export function prioritizeRun(ctx: Ctx, runId: string, projectKey?: string, on = true): Promise<RunView> {
  requireRunId(runId)
  return run(ctx, async (trx) => {
    await loadRunView(trx, runId, projectKey)
    // Locked as a stop locks it, so a claim (which skips locked rows) cannot offer the run while it is checked.
    const row = await trx
      .selectFrom('runs')
      .select(['state', 'project_id'])
      .where('id', '=', runId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow()
    if (row.state !== 'queued') fail('DR351', { run: runId, state: row.state })
    // Off (the Fila's "Tirar urgência") puts the run back in its queue's normal order: queued_at alone ranks it again.
    await trx
      .updateTable('runs')
      .set({ prioritized_at: on ? sql<Date>`now()` : null })
      .where('id', '=', runId)
      .execute()
    await recordOpsEvent(trx, ctx, {
      projectId: row.project_id,
      kind: on ? 'run_prioritize' : 'run_deprioritize',
      data: { run: runId },
    })
    return loadRunView(trx, runId)
  })
}
