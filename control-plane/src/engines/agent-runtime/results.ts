import type { RunState } from '../../db/schema.ts'
import { fail } from '../../errors/error.ts'
import { findProject, run, type TenantCtx, type Trx } from '../../planning/resolve.ts'
import { requireRunId } from '../../runs/view.ts'
import type { Redactor } from '../../secrets/redact.ts'
import { runRedactor } from '../../secrets/service.ts'
import type { Vault } from '../../secrets/vault.ts'
import type { AgentDef } from './contract.ts'
import { RESULT_DATA_MAX } from './engine.ts'
import { RUN_AGENT } from './run-agent.ts'

export type RunResult = { label: string; data: Record<string, unknown> }
export type RunResultView = RunResult & { reportedBy: string | null; at: Date }

// The agent posts its result straight to the API, while the executor reports Admitted and RunStarted through its
// outbox, which nothing orders before that post; under load the post lands first, as for conventions checks (P2-T34,
// CHECKABLE in conventions/results.ts). So a placed run whose start the control plane has not applied yet takes it. A
// queued or ended run has no process that could be reporting.
const REPORTABLE: ReadonlySet<RunState> = new Set(['offered', 'admitted', 'running'])

// Every string of the reported data, keys included, redacted on its own: redacting the serialized JSON could match a
// value across a quote and break the document. A value split over two strings is not caught, as for split lines.
function redactData(value: unknown, redact: Redactor): unknown {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map((item) => redactData(item, redact))
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redactData(item, redact)]))
  }
  return value
}

/**
 * Records the result run `runId` reports (`devrounds run result`), once, while it is placed or running; the run's end
 * reads it (settleAgentRun). Who may report: any member of the tenant with a token, which an agent run gets through its
 * job type's env; P4-T02's per-run token narrows that to the run itself. The label and data are stored, answered and
 * shown with the run's secret values redacted, as its output is (runRedactor). DR201 for a run not in the project,
 * DR101 for a job type that does not take reported results or data past 64 KiB, DR351 for a run queued or ended,
 * DR353 for a second report.
 */
export function reportResult(
  ctx: TenantCtx & { actor: { id: string } },
  vault: Vault,
  projectKey: string,
  runId: string,
  reported: RunResult,
): Promise<RunResultView> {
  requireRunId(runId)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    // Locked, so a RunFinished applied at the same time reads this row or ends the run before it is written.
    const row = await trx
      .selectFrom('runs')
      .innerJoin('jobs', 'jobs.id', 'runs.job_id')
      .innerJoin('job_types', 'job_types.id', 'runs.job_type_id')
      .select(['runs.state', RUN_AGENT.as('agent')])
      .where('runs.id', '=', runId)
      .where('runs.project_id', '=', project.id)
      .forNoKeyUpdate('runs')
      .executeTakeFirst()
    if (!row) fail('DR201', { kind: 'run', key: runId })
    const agent = row.agent as AgentDef | null
    if (agent?.result.kind !== 'reported') {
      fail('DR101', { path: '/label', reason: "the run's job type does not take a reported result" })
    }
    if (!REPORTABLE.has(row.state)) fail('DR351', { run: runId, state: row.state })
    return storeRunResult(trx, ctx.tenantId, vault, runId, reported, ctx.actor.id)
  })
}

/**
 * Writes run `runId`'s result inside `trx`, with the run's secret values redacted from the label and every string of
 * the data (runRedactor): a reported one (reportResult, `reportedBy` its member) and a model batch's answer
 * (batches.ts, `reportedBy` null). DR101 for data past 64 KiB, DR353 when the run already has a result.
 */
export async function storeRunResult(
  trx: Trx,
  tenantId: string,
  vault: Vault,
  runId: string,
  reported: RunResult,
  reportedBy: string | null,
): Promise<RunResultView> {
  const redact = await runRedactor({ db: trx, tenantId, trx }, vault, runId)
  // A redacted label matches no done or park label, so a run that reports a secret as its label does not finish.
  const result = { label: redact(reported.label), data: redactData(reported.data, redact) as Record<string, unknown> }
  const data = JSON.stringify(result.data)
  if (Buffer.byteLength(data) > RESULT_DATA_MAX) {
    fail('DR101', { path: '/data', reason: `is over ${RESULT_DATA_MAX} bytes as JSON` })
  }
  const inserted = await trx
    .insertInto('run_results')
    .values({ tenant_id: tenantId, run_id: runId, label: result.label, data, reported_by: reportedBy })
    .onConflict((oc) => oc.column('run_id').doNothing())
    .returning(['at'])
    .executeTakeFirst()
  if (!inserted) fail('DR353', { run: runId })
  return { ...result, reportedBy, at: inserted.at }
}
