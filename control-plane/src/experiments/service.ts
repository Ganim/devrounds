import { sql } from 'kysely'
import type { ExperimentArm, ExperimentState, ExperimentStep, ExperimentVerdict } from '../db/schema.ts'
import type { AgentDef } from '../engines/agent-runtime/contract.ts'
import { fail } from '../errors/error.ts'
import { findJobType } from '../job-types/service.ts'
import { type Ctx, findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { isUuid } from '../runs/view.ts'
import { notifyScheduler } from '../scheduler/notify.ts'
import { validate } from '../validate.ts'
import {
  type ArmSummary,
  agentHash,
  candidateAgent,
  DatasetAddInput,
  DEFAULT_BUDGET_USD,
  DEFAULT_THRESHOLDS,
  ExperimentRunInput,
} from './file.ts'

// Agent experiments (P6 design §2.G 27-28, §3.I): datasets of solved tasks, the experiments that run a baseline and a
// candidate agent block over one dataset version, and the ship rule `jobtype set` applies (requireShippable).
// experiments/driver.ts moves each case and arm from the scheduler tick.
//
// Deviation from §3.I, recorded here (DevRounds decides its own design calls, P6 progress notes): the design runs an
// experiment as a P4-T16 flow. A flow names stored job types, while an arm runs an agent block that is not stored
// (the candidate must not ship before its verdict), and a flow has no node that reads a gate's verdict or sums an
// experiment's spend. So the driver moves the steps itself, with the same tools a flow uses (jobs, gates, the
// scheduler tick), and the runs keep the job engine's retries, budgets and logs.

/** The job types an experiment's machine steps run (roadmap/fixtures/job-types/experiment-*.yaml). */
export const CHECKOUT_JOB_TYPE = 'experiment-checkout'
export const DISCARD_JOB_TYPE = 'experiment-discard'

export type CaseView = { task: string; repo: string; baseRef: string; referenceSha: string; input: Record<string, string> }
export type DatasetView = { key: string; version: number; versions: number; createdAt: Date; cases: CaseView[] }

// One dataset key at a time: two adds at once would both read version n and both write n + 1.
const lockDataset = (trx: Trx, projectId: string, key: string) =>
  sql`select pg_advisory_xact_lock(hashtextextended(${`devrounds.dataset:${projectId}:${key}`}, 0))`.execute(trx)

async function findDataset(trx: Trx, projectId: string, key: string, version?: number) {
  let query = trx
    .selectFrom('experiment_datasets')
    .select(['id', 'key', 'version', 'created_at'])
    .where('project_id', '=', projectId)
    .where('key', '=', key)
  query = version === undefined ? query.orderBy('version', 'desc').limit(1) : query.where('version', '=', version)
  return (
    (await query.executeTakeFirst()) ??
    fail('DR201', { kind: 'experiment dataset', key: version === undefined ? key : `${key}@${version}` })
  )
}

async function loadDataset(trx: Trx, projectId: string, key: string, version?: number): Promise<DatasetView> {
  const dataset = await findDataset(trx, projectId, key, version)
  const cases = await trx
    .selectFrom('experiment_cases')
    .select(['task_key', 'repo', 'base_ref', 'reference_sha', 'input'])
    .where('dataset_id', '=', dataset.id)
    .orderBy('task_key')
    .execute()
  const { versions } = await trx
    .selectFrom('experiment_datasets')
    .select((eb) => eb.fn.max('version').as('versions'))
    .where('project_id', '=', projectId)
    .where('key', '=', key)
    .executeTakeFirstOrThrow()
  return {
    key: dataset.key,
    version: dataset.version,
    versions: Number(versions),
    createdAt: dataset.created_at,
    cases: cases.map((c) => ({
      task: c.task_key,
      repo: c.repo,
      baseRef: c.base_ref,
      referenceSha: c.reference_sha,
      input: c.input as Record<string, string>,
    })),
  }
}

/**
 * Appends cases to dataset `input.key` as its next version: the previous version's cases, with a case of the same
 * task replaced, plus the new ones. A case is a done task: its prompt input defaults to the task's key and title, what
 * the fix and ship prompts read (`{{input.task}}`, `{{input.title}}`). Versions are never changed afterwards, so an
 * experiment that pinned one always reads the cases it ran.
 */
export function addDatasetCases(ctx: Ctx, projectKey: string, input: DatasetAddInput): Promise<DatasetView> {
  validate(DatasetAddInput, input)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    await lockDataset(trx, project.id, input.key)
    const fresh = []
    for (const [i, c] of input.cases.entries()) {
      const task = await trx
        .selectFrom('tasks')
        .select(['key', 'title', 'state'])
        .where('project_id', '=', project.id)
        .where('key', '=', c.task)
        .executeTakeFirst()
      if (!task) fail('DR201', { kind: 'task', key: c.task })
      if (task.state !== 'done') {
        fail('DR101', { path: `/cases/${i}/task`, reason: `task ${c.task} is ${task.state}; a case is a done task` })
      }
      fresh.push({ ...c, input: c.input ?? { task: task.key, title: task.title } })
    }
    const previous = await trx
      .selectFrom('experiment_datasets')
      .select(['id', 'version'])
      .where('project_id', '=', project.id)
      .where('key', '=', input.key)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirst()
    const { id } = await trx
      .insertInto('experiment_datasets')
      .values({
        tenant_id: ctx.tenantId,
        project_id: project.id,
        key: input.key,
        version: (previous?.version ?? 0) + 1,
        created_by: ctx.actor.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const replaced = new Set(fresh.map((c) => c.task))
    const kept = previous
      ? await trx
          .selectFrom('experiment_cases')
          .select(['task_key', 'repo', 'base_ref', 'reference_sha', 'input'])
          .where('dataset_id', '=', previous.id)
          .execute()
      : []
    const rows = [
      ...kept
        .filter((c) => !replaced.has(c.task_key))
        .map((c) => ({ ...c, input: JSON.stringify(c.input) })),
      ...fresh.map((c) => ({
        task_key: c.task,
        repo: c.repo,
        base_ref: c.baseRef,
        reference_sha: c.referenceSha,
        input: JSON.stringify(c.input),
      })),
    ]
    await trx
      .insertInto('experiment_cases')
      .values(rows.map((row) => ({ ...row, tenant_id: ctx.tenantId, dataset_id: id })))
      .execute()
    return loadDataset(trx, project.id, input.key)
  })
}

export function datasetView(ctx: TenantCtx, projectKey: string, key: string, version?: number): Promise<DatasetView> {
  return run(ctx, async (trx) => loadDataset(trx, (await findProject(trx, projectKey)).id, key, version))
}

export type ExperimentResultView = {
  task: string
  arm: ExperimentArm
  step: ExperimentStep
  attempts: number
  path: string
  run: string | null
  gate: string | null
  reviewRun: string | null
  ciGreen: boolean | null
  prOpened: boolean | null
  findings: unknown
  tokensIn: number | null
  tokensOut: number | null
  costUsd: number | null
  wallS: number | null
  reason: string | null
}

export type ExperimentView = {
  id: string
  dataset: string
  version: number
  jobType: string
  candidateHash: string
  thresholds: unknown
  budgetUsd: number
  spentUsd: number
  machine: string
  state: ExperimentState
  verdict: ExperimentVerdict | null
  verdictReason: string | null
  summary: { baseline: ArmSummary; candidate: ArmSummary } | null
  createdAt: Date
  startedAt: Date | null
  finishedAt: Date | null
  results: ExperimentResultView[]
}

const num = (value: string | number | null) => (value === null ? null : Number(value))

/** What the experiment's runs cost so far: every run of every job it made (arms, reviews and machine steps). */
export async function experimentSpend(trx: Trx, experimentId: string): Promise<number> {
  const { spent } = await trx
    .selectFrom('runs as r')
    .innerJoin('jobs as j', 'j.id', 'r.job_id')
    .select(sql<string | null>`sum(r.cost_usd)`.as('spent'))
    .where(sql<boolean>`j.experiment->>'experiment' = ${experimentId}`)
    .executeTakeFirstOrThrow()
  return Number(spent ?? 0)
}

async function loadExperiment(trx: Trx, projectId: string, id: string): Promise<ExperimentView> {
  if (!isUuid(id)) fail('DR201', { kind: 'experiment', key: id })
  const e = await trx
    .selectFrom('experiments as e')
    .innerJoin('experiment_datasets as d', 'd.id', 'e.dataset_id')
    .innerJoin('machines as m', 'm.id', 'e.machine_id')
    .select([
      'e.id',
      'd.key as dataset',
      'd.version',
      'e.job_type',
      'e.candidate_hash',
      'e.thresholds',
      'e.budget_usd',
      'm.name as machine',
      'e.state',
      'e.verdict',
      'e.verdict_reason',
      'e.summary',
      'e.created_at',
      'e.started_at',
      'e.finished_at',
    ])
    .where('e.project_id', '=', projectId)
    .where('e.id', '=', id)
    .executeTakeFirst()
  if (!e) return fail('DR201', { kind: 'experiment', key: id })
  const results = await trx
    .selectFrom('experiment_results as r')
    .innerJoin('experiment_cases as c', 'c.id', 'r.case_id')
    .selectAll('r')
    .select('c.task_key')
    .where('r.experiment_id', '=', id)
    .orderBy('c.task_key')
    .orderBy('r.arm')
    .execute()
  return {
    id: e.id,
    dataset: e.dataset,
    version: e.version,
    jobType: e.job_type,
    candidateHash: e.candidate_hash,
    thresholds: e.thresholds,
    budgetUsd: Number(e.budget_usd),
    spentUsd: await experimentSpend(trx, e.id),
    machine: e.machine,
    state: e.state,
    verdict: e.verdict,
    verdictReason: e.verdict_reason,
    summary: e.summary as ExperimentView['summary'],
    createdAt: e.created_at,
    startedAt: e.started_at,
    finishedAt: e.finished_at,
    results: results.map((r) => ({
      task: r.task_key,
      arm: r.arm,
      step: r.step,
      attempts: r.attempts,
      path: r.path,
      run: r.run_id,
      gate: r.gate_run_id,
      reviewRun: r.review_run_id,
      ciGreen: r.ci_green,
      prOpened: r.pr_opened,
      findings: r.findings,
      tokensIn: num(r.tokens_in),
      tokensOut: num(r.tokens_out),
      costUsd: num(r.cost_usd),
      wallS: r.wall_s,
      reason: r.reason,
    })),
  }
}

export function experimentView(ctx: TenantCtx, projectKey: string, id: string): Promise<ExperimentView> {
  return run(ctx, async (trx) => loadExperiment(trx, (await findProject(trx, projectKey)).id, id))
}

export type ExperimentSummaryView = Omit<ExperimentView, 'results' | 'spentUsd' | 'thresholds' | 'summary'>

/** The project's experiments, newest first (GET /experiments). */
export function listExperiments(ctx: TenantCtx, projectKey: string): Promise<ExperimentSummaryView[]> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await trx
      .selectFrom('experiments as e')
      .innerJoin('experiment_datasets as d', 'd.id', 'e.dataset_id')
      .innerJoin('machines as m', 'm.id', 'e.machine_id')
      .select([
        'e.id',
        'd.key as dataset',
        'd.version',
        'e.job_type',
        'e.candidate_hash',
        'e.budget_usd',
        'm.name as machine',
        'e.state',
        'e.verdict',
        'e.verdict_reason',
        'e.created_at',
        'e.started_at',
        'e.finished_at',
      ])
      .where('e.project_id', '=', project.id)
      .orderBy('e.created_at', 'desc')
      .limit(200)
      .execute()
    return rows.map((e) => ({
      id: e.id,
      dataset: e.dataset,
      version: e.version,
      jobType: e.job_type,
      candidateHash: e.candidate_hash,
      budgetUsd: Number(e.budget_usd),
      machine: e.machine,
      state: e.state,
      verdict: e.verdict,
      verdictReason: e.verdict_reason,
      createdAt: e.created_at,
      startedAt: e.started_at,
      finishedAt: e.finished_at,
    }))
  })
}

// Each case and arm's checkout: below the experiment's folder, named so a person reading the machine knows whose it is.
const checkoutPath = (workdir: string, experimentId: string, task: string, arm: ExperimentArm) =>
  `${workdir.replace(/[\\/]+$/, '')}/exp-${experimentId.slice(0, 8)}/${task}-${arm}`

const isAbsolute = (path: string) => /^([A-Za-z]:[\\/]|\/)/.test(path)

/**
 * Starts an experiment: the job type's stored agent block is the baseline, `input.candidate` the candidate, over every
 * case of the pinned dataset version, on one machine (the checkouts live there). The tick (experiments/driver.ts)
 * makes the jobs. The machine step job types must exist, and so must the review job type when one is named, so a
 * missing one fails here rather than half way through the cases.
 */
export function startExperiment(ctx: Ctx, projectKey: string, input: ExperimentRunInput): Promise<ExperimentView> {
  validate(ExperimentRunInput, input)
  const candidate = candidateAgent(input.candidate)
  if ('reason' in candidate) fail('DR101', candidate)
  if (!isAbsolute(input.workdir)) fail('DR101', { path: '/workdir', reason: 'must be an absolute folder' })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const dataset = await findDataset(trx, project.id, input.dataset, input.version)
    const jobType = await findJobType(trx, project.id, input.jobType)
    const baseline = jobType.agent as AgentDef | null
    if (baseline === null) {
      fail('DR101', { path: '/jobType', reason: `job type ${input.jobType} has no agent block to experiment on` })
    }
    for (const key of [CHECKOUT_JOB_TYPE, DISCARD_JOB_TYPE, ...(input.review ? [input.review] : [])]) {
      await findJobType(trx, project.id, key)
    }
    const machine =
      (await trx
        .selectFrom('machines')
        .select('id')
        .where('name', '=', input.machine)
        .where('revoked_at', 'is', null)
        .forShare()
        .executeTakeFirst()) ?? fail('DR201', { kind: 'machine', key: input.machine })
    const cases = await trx
      .selectFrom('experiment_cases')
      .select(['id', 'task_key'])
      .where('dataset_id', '=', dataset.id)
      .orderBy('task_key')
      .execute()
    const thresholds = input.scoreOnly ? null : { ...DEFAULT_THRESHOLDS, ...(input.thresholds ?? {}) }
    const { id } = await trx
      .insertInto('experiments')
      .values({
        tenant_id: ctx.tenantId,
        project_id: project.id,
        dataset_id: dataset.id,
        job_type: input.jobType,
        baseline: JSON.stringify(baseline),
        candidate: JSON.stringify(candidate),
        candidate_hash: agentHash(candidate),
        thresholds: thresholds === null ? null : JSON.stringify(thresholds),
        budget_usd: input.budgetUsd ?? DEFAULT_BUDGET_USD,
        machine_id: machine.id,
        workdir: input.workdir,
        gate: JSON.stringify(input.gate),
        review_job_type: input.review ?? null,
        state: 'running',
        started_at: sql<Date>`now()`,
        created_by: ctx.actor.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await trx
      .insertInto('experiment_results')
      .values(
        cases.flatMap((c) =>
          (['baseline', 'candidate'] as const).map((arm) => ({
            tenant_id: ctx.tenantId,
            experiment_id: id,
            case_id: c.id,
            arm,
            path: checkoutPath(input.workdir, id, c.task_key, arm),
          })),
        ),
      )
      .execute()
    await notifyScheduler(trx, ctx.tenantId)
    return loadExperiment(trx, project.id, id)
  })
}

/**
 * Cancels a running experiment: no step starts after this; a step already running ends on its own (its runs keep their
 * budgets), and the tick then discards every checkout the experiment made. DR372 once it is done or cancelled.
 */
export function cancelExperiment(ctx: Ctx, projectKey: string, id: string): Promise<ExperimentView> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    if (!isUuid(id)) fail('DR201', { kind: 'experiment', key: id })
    const e =
      (await trx
        .selectFrom('experiments')
        .select(['id', 'state'])
        .where('project_id', '=', project.id)
        .where('id', '=', id)
        .forNoKeyUpdate()
        .executeTakeFirst()) ?? fail('DR201', { kind: 'experiment', key: id })
    if (e.state === 'done' || e.state === 'cancelled') {
      fail('DR372', { experiment: id, state: e.state, reason: 'only a queued or running experiment can be cancelled' })
    }
    await trx
      .updateTable('experiments')
      .set({ state: 'cancelled', finished_at: sql<Date>`now()` })
      .where('id', '=', id)
      .execute()
    await notifyScheduler(trx, ctx.tenantId)
    return loadExperiment(trx, project.id, id)
  })
}

/** What `jobtype set` adds to a job type file for the ship rule (§2.G 28). */
export type ShipChoice = { experiment?: string; noExperimentReason?: string }

// What an experiment tests: the block's model, prompts and runtime settings. A job type without a stored agent block
// is new to agents and ships without one; removing the block ships too (nothing is left to regress).
const agentChanged = (before: AgentDef | null, after: AgentDef | null) =>
  before !== null && after !== null && agentHash(before) !== agentHash(after)

/**
 * The ship rule for `putJobType`, in its transaction: a job type whose agent block changes needs `experiment`, a
 * passed experiment of this job type whose candidate_hash is the new block's (DR371 otherwise), or a human's
 * `noExperimentReason`, written to the plan events (an agent asking for it is DR453). Answers the experiment id the
 * job type now ships with: the given one, null after an override, or the stored one when the block did not change.
 */
export async function requireShippable(
  trx: Trx,
  ctx: Ctx,
  projectId: string,
  key: string,
  after: AgentDef | null,
  choice: ShipChoice,
): Promise<string | null | undefined> {
  const stored = await trx
    .selectFrom('job_types')
    .select(['agent', 'experiment_id'])
    .where('project_id', '=', projectId)
    .where('key', '=', key)
    .executeTakeFirst()
  const before = (stored?.agent ?? null) as AgentDef | null
  if (!agentChanged(before, after)) {
    if (choice.experiment !== undefined || choice.noExperimentReason !== undefined) {
      fail('DR101', { path: '/experiment', reason: `the agent block of ${key} does not change` })
    }
    return undefined
  }
  if (choice.noExperimentReason !== undefined) {
    if (ctx.actor.kind !== 'human') fail('DR453', { action: 'ship an agent change without an experiment' })
    await trx
      .insertInto('plan_events')
      .values({
        tenant_id: ctx.tenantId,
        project_id: projectId,
        actor_id: ctx.actor.id,
        kind: 'jobtype_ship_override',
        reason: choice.noExperimentReason,
        data: JSON.stringify({ jobType: key, hash: agentHash(after as AgentDef) }),
      })
      .execute()
    return null
  }
  if (choice.experiment === undefined) {
    return fail('DR371', { type: key, reason: 'no --experiment was given' })
  }
  const e = isUuid(choice.experiment)
    ? await trx
        .selectFrom('experiments')
        .select(['id', 'job_type', 'verdict', 'candidate_hash'])
        .where('project_id', '=', projectId)
        .where('id', '=', choice.experiment)
        .executeTakeFirst()
    : undefined
  if (!e) return fail('DR201', { kind: 'experiment', key: choice.experiment })
  if (e.job_type !== key) return fail('DR371', { type: key, reason: `experiment ${e.id} tested ${e.job_type}` })
  if (e.verdict !== 'passed') {
    return fail('DR371', { type: key, reason: `experiment ${e.id} has verdict ${e.verdict ?? 'none yet'}` })
  }
  if (e.candidate_hash !== agentHash(after as AgentDef)) {
    return fail('DR371', { type: key, reason: `experiment ${e.id} tested another agent block than this file's` })
  }
  return e.id
}
