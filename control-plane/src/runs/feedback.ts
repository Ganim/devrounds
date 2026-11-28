import { sql } from 'kysely'
import type { RunRating } from '../db/schema.ts'
import { fail } from '../errors/error.ts'
import { type Ctx, run, type Trx } from '../planning/resolve.ts'
import { TERMINAL } from './states.ts'
import { loadRunView, requireRunId } from './view.ts'

export const MAX_FEEDBACK_NOTE = 2000

export type RunFeedbackEntry = {
  member: string
  // The calling member's own entry, the one the run page lets them edit.
  mine: boolean
  rating: RunRating
  note: string | null
  updatedAt: Date
}

export type RunFeedback = { run: string; entries: RunFeedbackEntry[] }

// Feedback is read and written through the run's project: loadRunView answers DR201 for a run of another project, as
// GET /runs/:id does, and RLS keeps every other tenant's run out of reach.

export async function runFeedback(ctx: Ctx, runId: string, projectKey: string): Promise<RunFeedback> {
  requireRunId(runId)
  return run(ctx, async (trx) => {
    await loadRunView(trx, runId, projectKey)
    return entriesOf(trx, ctx.actor.id, runId)
  })
}

/**
 * Sets the calling member's verdict on an ended run, replacing the one they gave before (one per member and run). A
 * run still live has no outcome to judge (DR351), and only a human member rates (DR453): the indicators count these
 * as what people thought of the work, so an agent rating its own runs would skew them.
 */
export async function setRunFeedback(
  ctx: Ctx,
  runId: string,
  projectKey: string,
  input: { rating: RunRating; note?: string | null },
): Promise<RunFeedback> {
  requireRunId(runId)
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'rate a run' })
  const note = input.note?.trim() || null
  if (note !== null && note.length > MAX_FEEDBACK_NOTE) {
    fail('DR101', { path: '/note', reason: `is over ${MAX_FEEDBACK_NOTE} characters` })
  }
  return run(ctx, async (trx) => {
    const view = await loadRunView(trx, runId, projectKey)
    if (!TERMINAL.includes(view.state)) fail('DR351', { run: runId, state: view.state })
    await trx
      .insertInto('run_feedback')
      .values({ tenant_id: ctx.tenantId, run_id: runId, member_id: ctx.actor.id, rating: input.rating, note })
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'run_id', 'member_id'])
          .doUpdateSet({ rating: input.rating, note, updated_at: sql<Date>`now()` }),
      )
      .execute()
    return entriesOf(trx, ctx.actor.id, runId)
  })
}

/** Takes back the calling member's verdict; a member without one gets the same answer, so a retried clear is a no-op. */
export async function clearRunFeedback(ctx: Ctx, runId: string, projectKey: string): Promise<RunFeedback> {
  requireRunId(runId)
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'rate a run' })
  return run(ctx, async (trx) => {
    await loadRunView(trx, runId, projectKey)
    await trx.deleteFrom('run_feedback').where('run_id', '=', runId).where('member_id', '=', ctx.actor.id).execute()
    return entriesOf(trx, ctx.actor.id, runId)
  })
}

// The caller's entry first, then the others newest first.
async function entriesOf(trx: Trx, memberId: string, runId: string): Promise<RunFeedback> {
  const rows = await trx
    .selectFrom('run_feedback as f')
    .innerJoin('members as m', 'm.id', 'f.member_id')
    .select(['f.member_id', 'm.name', 'f.rating', 'f.note', 'f.updated_at'])
    .where('f.run_id', '=', runId)
    .orderBy(sql`f.member_id = ${memberId}`, 'desc')
    .orderBy('f.updated_at', 'desc')
    .execute()
  return {
    run: runId,
    entries: rows.map((r) => ({
      member: r.name,
      mine: r.member_id === memberId,
      rating: r.rating,
      note: r.note,
      updatedAt: r.updated_at,
    })),
  }
}
