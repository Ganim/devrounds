import { fail } from '../errors/error.ts'
import { requireHuman } from '../machines/pairing.ts'
import { type Ctx, findProject, run } from '../planning/resolve.ts'
import { findFlowIssue } from './document.ts'
import { putFlow } from './service.ts'

// Agent proposals (F-0060, cx-env `proposal.record|apply|dismiss`): a note or a flow definition an agent proposes from
// a run, listed in Fluxo Propostas next to the convention versions and never acted on until a human applies or
// dismisses it.
// - A definition's body is `{ document }`, checked when proposed (a document that does not validate is refused, DR101,
//   where cx-env records it with its errors) and again when applied: applying stores it as the flow's next version in
//   the human's name (putFlow), so whatever changed since is caught then.
// - A note's apply only records that a person acted on it.
// - The proposing run is `runId` (the CLI sends DEVROUNDS_RUN_ID); its flow run, when it ran as a flow node, is what
//   the screen links to, and its job type is the `agent`. Without a run, the agent is the member's name.

export type ProposalInput = { kind: 'note' | 'definition'; title: string; body: unknown; runId?: string | null }

export async function recordProposal(ctx: Ctx, projectKey: string, i: ProposalInput): Promise<{ id: string }> {
  if (i.kind === 'definition') {
    const document = (i.body as { document?: unknown } | null)?.document
    if (document === undefined) fail('DR101', { path: '/body/document', reason: 'is required for a definition' })
    const issue = findFlowIssue(document)
    if (issue) fail('DR101', { path: `/body/document${issue.path}`, reason: issue.reason })
  }
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    let agent: string | null = null
    let flowRunId: string | null = null
    if (i.runId) {
      const r = await trx
        .selectFrom('runs as r')
        .leftJoin('job_types as jt', 'jt.id', 'r.job_type_id')
        .leftJoin('flow_node_runs as n', 'n.job_id', 'r.job_id')
        .select(['jt.key', 'n.flow_run_id'])
        .where('r.id', '=', i.runId)
        .where('r.project_id', '=', project.id)
        .executeTakeFirst()
      if (!r) return fail('DR201', { kind: 'run', key: i.runId })
      agent = r.key
      flowRunId = r.flow_run_id
    }
    agent ??= (await trx.selectFrom('members').select('name').where('id', '=', ctx.actor.id).executeTakeFirstOrThrow())
      .name
    const row = await trx
      .insertInto('agent_proposals')
      .values({
        tenant_id: ctx.tenantId,
        project_id: project.id,
        kind: i.kind,
        title: i.title,
        body: JSON.stringify(i.body ?? null),
        agent,
        created_by: ctx.actor.id,
        run_id: i.runId ?? null,
        flow_run_id: flowRunId,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id: row.id }
  })
}

/** Aplicar / Descartar: human members only (DR453); an already decided proposal answers DR365. */
export async function decideProposal(
  ctx: Ctx,
  projectKey: string,
  id: string,
  decision: 'apply' | 'dismiss',
  reason: string | undefined,
): Promise<{ status: 'applied' | 'dismissed' }> {
  requireHuman(ctx, `${decision} proposals`)
  const status = decision === 'apply' ? 'applied' : 'dismissed'
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const p = await trx
      .selectFrom('agent_proposals')
      .select(['id', 'kind', 'body', 'status'])
      .where('id', '=', id)
      .where('project_id', '=', project.id)
      .forUpdate()
      .executeTakeFirst()
    if (!p) return fail('DR201', { kind: 'proposal', key: id })
    if (p.status !== 'open') fail('DR365', { proposal: id, state: p.status })
    // In the same transaction: a definition that no longer validates leaves the proposal open.
    if (decision === 'apply' && p.kind === 'definition')
      await putFlow({ ...ctx, trx }, projectKey, (p.body as { document: unknown }).document)
    await trx
      .updateTable('agent_proposals')
      .set({ status, decided_by: ctx.actor.id, decided_at: new Date(), decision: reason?.trim() || null })
      .where('id', '=', id)
      .execute()
    return { status }
  })
}
