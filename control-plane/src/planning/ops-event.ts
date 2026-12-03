import type { Ctx, Trx } from './resolve.ts'

// What an ops action of the runs and queues pages writes to the project history (P5-T34). plan_events is append-only
// for the app role (0003), so the record of who paused, drained, prioritized or fired what outlives the change; the
// project's `plan` live topic shows it in the history at once.
export type OpsEventKind =
  | 'queue_pause'
  | 'queue_resume'
  | 'queue_drain'
  | 'run_prioritize'
  | 'run_deprioritize'
  | 'schedule_fire'

/** Records ops action `kind` of `ctx.actor` in `trx`, the transaction of the change itself. */
export async function recordOpsEvent(
  trx: Trx,
  ctx: Ctx,
  e: { projectId: string; kind: OpsEventKind; data: object },
): Promise<void> {
  await trx
    .insertInto('plan_events')
    .values({
      tenant_id: ctx.tenantId,
      project_id: e.projectId,
      actor_id: ctx.actor.id,
      kind: e.kind,
      data: JSON.stringify(e.data),
    })
    .execute()
}
