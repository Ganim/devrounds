import { sql } from 'kysely'
import type { MeasurementVerdict } from '../db/schema.ts'
import { DevRoundsError, explain } from '../errors/error.ts'
import { openFinding } from '../planning/findings.ts'
import { type Ctx, findProject, findTask, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { checkCriterion, transition } from '../planning/service.ts'
import {
  INDICATOR_KEYS,
  type Indicator,
  MEASURE_DEFAULTS,
  type MeasureOptions,
  measuredText,
  measureIndicator,
  parseIndicator,
  type Window,
} from '../runs/measure.ts'
import { type MeasureNode, type RevertNode, render } from './document.ts'
import { type FlowRunRow, flowEvent } from './engine.ts'
import { startFlowRunIn } from './service.ts'

// The correction loop's nodes (P4-T14, P4 design §2.H 40; flows/document.ts MeasureNode, RevertNode). A finding is
// worked by an agent through a task-to-pr shaped flow (roadmap/fixtures/flows/correction.yaml): the fix's pull request
// is linked to the finding task, a measure node waits for its merge and for the measurement window, and its verdict is
// a plan event on the finding. improved closes the finding; not_improved leads to a revert node, which opens the revert
// task and starts its flow (git revert of the merge commit, a pull request) through the same machinery. Every verdict
// and revert is in the plan history of the finding task; the node runs keep each check in between.

export type Passed = { label: string; data: Record<string, unknown> } | { error: string; data: Record<string, unknown> }

type PullRow = {
  id: string
  provider: string
  repo: string
  number: number
  state: 'open' | 'closed' | 'merged'
  merged_at: Date | null
  merge_commit_sha: string | null
  source_updated_at: Date | null
  last_event_at: Date
}

// The pull request this run measures: one no other flow run of the same task measured (a fix that was measured and
// reverted stays out of the next attempt's measure), a merged one first, then the newest event. The pull request this
// run's pull_request node linked counts even when a later link moved it to another task: one fix may answer two
// findings (F-0115 and F-0118 shared #5), and each finding measures it against its own indicator.
async function measuredPull(trx: Trx, fr: FlowRunRow): Promise<PullRow | undefined> {
  // The one this run's pull_request node linked (the newest, after a rerun): a task that had an earlier merged pull
  // request would otherwise be measured on that older merge instead of this fix (F-0108). A run that linked none
  // (a person linked it by hand) falls back to the task's pull requests.
  const linkedRun = await trx
    .selectFrom('flow_node_runs')
    .select('data')
    .where('flow_run_id', '=', fr.id)
    .where('kind', '=', 'pull_request')
    .orderBy('seq', 'desc')
    .limit(1)
    .executeTakeFirst()
  const linked = (linkedRun?.data ?? {}) as { provider?: unknown; repo?: unknown; number?: unknown }
  const pinned =
    typeof linked.provider === 'string' && typeof linked.repo === 'string' && typeof linked.number === 'number'
      ? { provider: linked.provider, repo: linked.repo, number: linked.number }
      : undefined
  return trx
    .selectFrom('pull_requests as p')
    .select([
      'p.id',
      'p.provider',
      'p.repo',
      'p.number',
      'p.state',
      'p.merged_at',
      'p.merge_commit_sha',
      'p.source_updated_at',
      'p.last_event_at',
    ])
    .$if(pinned === undefined, (q) => q.where('p.task_id', '=', fr.task_id))
    .$if(pinned !== undefined, (q) =>
      q
        .where('p.provider', '=', pinned?.provider as string)
        .where('p.repo', '=', pinned?.repo as string)
        .where('p.number', '=', pinned?.number as number),
    )
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('measurements as m')
            .select('m.id')
            .whereRef('m.pull_request_id', '=', 'p.id')
            .where('m.task_id', '=', fr.task_id)
            .where('m.flow_run_id', '<>', fr.id),
        ),
      ),
    )
    .orderBy(sql`p.state = 'merged'`, 'desc')
    .orderBy('p.last_event_at', 'desc')
    .orderBy('p.id')
    .limit(1)
    .executeTakeFirst()
}

async function indicatorOf(trx: Trx, fr: FlowRunRow, node: MeasureNode): Promise<Indicator | string> {
  const named = node.indicator === undefined ? '' : render(node.indicator, fr.input)
  const task = await trx.selectFrom('tasks').select('source_key').where('id', '=', fr.task_id).executeTakeFirstOrThrow()
  const key = named !== '' ? named : task.source_key
  if (key === null) return `${fr.task_key} has no source key and the node names no indicator`
  const jobTypes = await trx.selectFrom('job_types').select('key').where('project_id', '=', fr.project_id).execute()
  const indicator = parseIndicator(
    key,
    jobTypes.map((jt) => jt.key),
  )
  return indicator ?? `${JSON.stringify(key)} names no indicator the loop measures (${INDICATOR_KEYS})`
}

// A context acting as the run's creator inside the transaction that moves the run.
export async function runCtx(trx: Trx, fr: FlowRunRow): Promise<Ctx> {
  const actor = await trx
    .selectFrom('members')
    .select(['id', 'kind'])
    .where('id', '=', fr.created_by)
    .executeTakeFirstOrThrow()
  return { db: trx, trx, tenantId: fr.tenant_id, actor }
}

export async function projectKeyOf(trx: Trx, fr: Pick<FlowRunRow, 'project_id'>): Promise<string> {
  const p = await trx.selectFrom('projects').select('key').where('id', '=', fr.project_id).executeTakeFirstOrThrow()
  return p.key
}

// Closes the finding with the measurement as its reason (todo moves through in_progress, as a person would). Its open
// criteria are checked first with the measurement as `note:` evidence: a finding's criterion is that its indicator
// went down (the report's "explained or fixed, with evidence"), and the verdict is that evidence, measured rather
// than claimed. A close the plan still refuses (a blocker, a cancelled task) rolls back to before it and leaves the
// task as it was: the verdict stands either way.
async function closeFinding(trx: Trx, fr: FlowRunRow, reason: string): Promise<{ closed: boolean; error?: string }> {
  const ctx = await runCtx(trx, fr)
  const projectKey = await projectKeyOf(trx, fr)
  await sql`savepoint correction_close`.execute(trx)
  try {
    const task = await findTask(trx, fr.project_id, fr.task_key)
    if (task.state === 'done') {
      await sql`release savepoint correction_close`.execute(trx)
      return { closed: true }
    }
    const open = await trx
      .selectFrom('criteria')
      .select('position')
      .where('task_id', '=', task.id)
      .where('checked_at', 'is', null)
      .orderBy('position')
      .execute()
    for (const { position } of open) {
      await checkCriterion(ctx, { projectKey, taskKey: fr.task_key, position, evidence: `note:${reason}` })
    }
    if (task.state === 'todo' || task.state === 'blocked') {
      await transition(ctx, { projectKey, taskKey: fr.task_key, to: 'in_progress', reason })
    }
    await transition(ctx, { projectKey, taskKey: fr.task_key, to: 'done', reason })
    await sql`release savepoint correction_close`.execute(trx)
    return { closed: true }
  } catch (err) {
    if (!(err instanceof DevRoundsError)) throw err
    await sql`rollback to savepoint correction_close`.execute(trx)
    return { closed: false, error: err.code }
  }
}

const options = (node: MeasureNode): MeasureOptions => ({
  thresholdPct: node.threshold_pct ?? MEASURE_DEFAULTS.thresholdPct,
  minDays: node.min_days ?? MEASURE_DEFAULTS.minDays,
  minSamples: node.min_samples ?? MEASURE_DEFAULTS.minSamples,
  baselineDays: node.baseline_days ?? MEASURE_DEFAULTS.baselineDays,
})

/**
 * A measure node (flows/document.ts): the state of the task's pull request, then the indicator around its merge. A
 * verdict is stored in measurements (one row per task and pull request; a rerun of the same run replaces it) and
 * recorded as a `finding_measured` plan event; improved also closes the task.
 */
export async function measureFinding(trx: Trx, fr: FlowRunRow, node: MeasureNode): Promise<Passed> {
  const indicator = await indicatorOf(trx, fr, node)
  if (typeof indicator === 'string') return { error: indicator, data: {} }
  const pr = await measuredPull(trx, fr)
  if (!pr) return { label: 'none', data: { indicator: indicator.key } }
  const ref = { indicator: indicator.key, provider: pr.provider, repo: pr.repo, number: pr.number }
  if (pr.state !== 'merged') return { label: pr.state, data: ref }
  // A row merged before the host reported merge times (0050): its last change is the closest known.
  const mergedAt = new Date(pr.merged_at ?? pr.source_updated_at ?? pr.last_event_at)
  const tenant = await trx
    .selectFrom('tenants')
    .select('timezone')
    .where('id', '=', fr.tenant_id)
    .executeTakeFirstOrThrow()
  const o = options(node)
  const m = await measureIndicator(trx, fr.project_id, tenant.timezone, indicator, mergedAt, o)
  const data = {
    ...ref,
    merged_at: mergedAt.toISOString(),
    merge_commit: pr.merge_commit_sha,
    before: m.before,
    after: m.after,
    days: m.days,
    threshold_pct: o.thresholdPct,
  }
  if (m.verdict === 'pending') return { label: 'pending', data }
  const verdict: MeasurementVerdict = m.verdict
  const values = {
    indicator: indicator.key,
    threshold_pct: o.thresholdPct,
    merged_at: mergedAt,
    merge_commit_sha: pr.merge_commit_sha,
    before: JSON.stringify(m.before),
    after: JSON.stringify(m.after),
    verdict,
    flow_run_id: fr.id,
    revert_task_id: null,
    measured_at: sql<Date>`now()`,
  }
  const row = await trx
    .insertInto('measurements')
    .values({
      tenant_id: fr.tenant_id,
      project_id: fr.project_id,
      task_id: fr.task_id,
      pull_request_id: pr.id,
      ...values,
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'task_id', 'pull_request_id']).doUpdateSet(values))
    .returning('id')
    .executeTakeFirstOrThrow()
  const text = `${pr.repo}#${pr.number} ${verdict.replace('_', ' ')}: ${measuredText(indicator, m, o.thresholdPct)}`
  await flowEvent(
    trx,
    fr,
    fr.created_by,
    'finding_measured',
    { flow: fr.flow_key, run: fr.id, measurement: row.id, verdict, ...ref, before: m.before, after: m.after },
    text,
  )
  const close = verdict === 'improved' ? await closeFinding(trx, fr, text) : undefined
  const closed = close && { closed: close.closed, ...(close.error && { close_error: close.error }) }
  return { label: verdict, data: { ...data, measurement: row.id, verdict, ...closed } }
}

/**
 * A revert node (flows/document.ts): the revert task of this run's not_improved measurement, recorded on it and in
 * the plan of both tasks, and node.flow started on it. A flow that cannot start for another reason than a live run
 * (DR314) rolls back to before it and parks this run with the reason, as a pull_request node does.
 */
export async function revertChange(trx: Trx, fr: FlowRunRow, node: RevertNode): Promise<Passed> {
  const m = await trx
    .selectFrom('measurements as m')
    .innerJoin('pull_requests as p', 'p.id', 'm.pull_request_id')
    .select(['m.id', 'm.pull_request_id', 'm.indicator', 'm.merge_commit_sha', 'p.repo', 'p.number'])
    .where('m.flow_run_id', '=', fr.id)
    .where('m.verdict', '=', 'not_improved')
    .orderBy('m.measured_at', 'desc')
    .limit(1)
    .executeTakeFirst()
  if (!m) return { error: 'this run measured no change that did not improve', data: {} }
  const ref = { measurement: m.id, repo: m.repo, number: m.number }
  // A pull request shared by findings: reverting it would also undo what improved another finding's indicator, so a
  // person decides instead.
  const improvedElsewhere = await trx
    .selectFrom('measurements as o')
    .innerJoin('tasks as k', 'k.id', 'o.task_id')
    .select('k.key')
    .where('o.pull_request_id', '=', m.pull_request_id)
    .where('o.task_id', '<>', fr.task_id)
    .where('o.verdict', '=', 'improved')
    .orderBy('k.key')
    .execute()
  if (improvedElsewhere.length > 0) {
    const keys = improvedElsewhere.map((k) => k.key).join(', ')
    return { error: `${m.repo}#${m.number} also improved ${keys}; reverting it would undo that`, data: ref }
  }
  if (m.merge_commit_sha === null) {
    return { error: `the code host reported no merge commit of ${m.repo}#${m.number}`, data: ref }
  }
  const commit = m.merge_commit_sha
  const projectKey = await projectKeyOf(trx, fr)
  const ctx = await runCtx(trx, fr)
  await sql`savepoint correction_revert`.execute(trx)
  try {
    const opened = await openFinding(ctx, projectKey, {
      sourceKey: `revert:${fr.task_key}:${m.repo}#${m.number}`,
      title: `Revert ${m.repo}#${m.number}: ${fr.task_key} did not lower ${m.indicator}`.slice(0, 500),
      description:
        `The change of ${m.repo}#${m.number} (merge commit ${commit}) for ${fr.task_key} did not improve ` +
        `${m.indicator}; its measurement is ${m.id}. Revert the merge commit and open a pull request.`,
    })
    const revertTask = await findTask(trx, fr.project_id, opened.key)
    await trx.updateTable('measurements').set({ revert_task_id: revertTask.id }).where('id', '=', m.id).execute()
    const extra = Object.fromEntries(Object.entries(node.input ?? {}).map(([k, v]) => [k, render(v, fr.input)]))
    const input = {
      ...extra,
      commit,
      repo: m.repo,
      number: String(m.number),
      finding: fr.task_key,
      indicator: m.indicator,
    }
    let label: 'started' | 'running' = 'started'
    let flowRun: unknown
    await sql`savepoint correction_revert_flow`.execute(trx)
    try {
      flowRun = await startFlowRunIn(trx, fr.tenant_id, fr.created_by, fr.project_id, node.flow, {
        task: opened.key,
        input,
      })
      await sql`release savepoint correction_revert_flow`.execute(trx)
    } catch (err) {
      if (!(err instanceof DevRoundsError) || err.code !== 'DR314') throw err
      await sql`rollback to savepoint correction_revert_flow`.execute(trx)
      label = 'running'
      flowRun = err.data.run
    }
    const data = { ...ref, commit, revert_task: opened.key, flow_run: flowRun }
    await flowEvent(trx, fr, fr.created_by, 'finding_revert', { flow: fr.flow_key, run: fr.id, ...data }, null)
    await sql`release savepoint correction_revert`.execute(trx)
    return { label, data }
  } catch (err) {
    if (!(err instanceof DevRoundsError)) throw err
    await sql`rollback to savepoint correction_revert`.execute(trx)
    return { error: explain(err.code, err.data).text, data: { ...ref, error: err.code } }
  }
}

export type MeasurementView = {
  id: string
  task: string
  indicator: string
  thresholdPct: number
  pullRequest: { provider: string; repo: string; number: number; url: string | null }
  mergedAt: Date
  mergeCommit: string | null
  before: Window
  after: Window
  verdict: MeasurementVerdict
  revertTask: string | null
  flowRun: string
  measuredAt: Date
}

/** GET /findings/:task/measurement: every measurement of the task, newest first; DR201 for a task of no project. */
export function findingMeasurements(ctx: TenantCtx, projectKey: string, taskKey: string): Promise<MeasurementView[]> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const task = await findTask(trx, project.id, taskKey)
    return measurementRows(trx, project.id, { taskId: task.id })
  })
}

/** GET /measurements: the project's newest measurements across its findings (the overview's measured changes). */
export function projectMeasurements(ctx: TenantCtx, projectKey: string, limit: number): Promise<MeasurementView[]> {
  return run(ctx, async (trx) => measurementRows(trx, (await findProject(trx, projectKey)).id, { limit }))
}

async function measurementRows(
  trx: Trx,
  projectId: string,
  opts: { taskId?: string; limit?: number },
): Promise<MeasurementView[]> {
  const rows = await trx
    .selectFrom('measurements as m')
    .innerJoin('pull_requests as p', 'p.id', 'm.pull_request_id')
    .innerJoin('tasks as k', 'k.id', 'm.task_id')
    .leftJoin('tasks as r', 'r.id', 'm.revert_task_id')
    .select([
      'm.id',
      'k.key as task_key',
      'm.indicator',
      'm.threshold_pct',
      'p.provider',
      'p.repo',
      'p.number',
      'p.url',
      'm.merged_at',
      'm.merge_commit_sha',
      'm.before',
      'm.after',
      'm.verdict',
      'r.key as revert_key',
      'm.flow_run_id',
      'm.measured_at',
    ])
    .where('m.project_id', '=', projectId)
    .$if(opts.taskId !== undefined, (q) => q.where('m.task_id', '=', opts.taskId as string))
    .orderBy('m.measured_at', 'desc')
    .orderBy('m.id')
    .$if(opts.limit !== undefined, (q) => q.limit(opts.limit as number))
    .execute()
  return rows.map((r) => ({
    id: r.id,
    task: r.task_key,
    indicator: r.indicator,
    thresholdPct: r.threshold_pct,
    pullRequest: { provider: r.provider, repo: r.repo, number: r.number, url: r.url },
    mergedAt: r.merged_at,
    mergeCommit: r.merge_commit_sha,
    before: r.before as Window,
    after: r.after as Window,
    verdict: r.verdict,
    revertTask: r.revert_key,
    flowRun: r.flow_run_id,
    measuredAt: r.measured_at,
  }))
}
