import { type Kysely, sql } from 'kysely'
import type { Database, ExperimentArm, ExperimentStep, FailureClass } from '../db/schema.ts'
import type { AgentDef } from '../engines/agent-runtime/contract.ts'
import { renderPrompt } from '../engines/agent-runtime/prompt.ts'
import { DevRoundsError, explain } from '../errors/error.ts'
import type { GateFile } from '../gates/file.ts'
import { insertGate } from '../gates/service.ts'
import { type EnqueueInput, resolver } from '../jobs/enqueue.ts'
import type { Ctx, Trx } from '../planning/resolve.ts'
import { notifyScheduler } from '../scheduler/notify.ts'
import type { SchedulerLog } from '../scheduler/scheduler.ts'
import { withTenant } from '../tenancy/scope.ts'
import { type ArmResult, type ExperimentJob, findingsOf, summarize, type Thresholds, verdictOf } from './file.ts'
import { CHECKOUT_JOB_TYPE, DISCARD_JOB_TYPE, experimentSpend } from './service.ts'

// The experiment driver (P6 design §2.G 27): the scheduler tick moves each case and arm of a live experiment one step
// when the step's work ended. Steps: checkout (a fresh clone at the case's base_ref with no remote, by the
// experiment-checkout job type) → agent (the arm's agent block, as a job of the job type under test) → score (the
// gate on the arm's tree and the review job type over its diff) → discard (experiment-discard removes the clone) →
// done. A case and arm whose checkout or agent run failed for infra (or environment, for the machine steps) gets one
// retry of that step; after that it ends failed, which fails the whole experiment: a case is never skipped, so a
// verdict always covers the whole dataset.
//
// Each case and arm moves in a transaction of its own, so one that cannot move (a job type removed since the start,
// a gate refused) records why and leaves the others going. The experiment row is locked for no key update in each,
// skipping it when another tick holds it.

// Said to both arms alike, so the comparison stays fair: an arm's checkout has no remote, so the push and the pull
// request a ship prompt asks for cannot happen; the arm reports what it would have opened instead (§2.G 27, external
// writes are off).
export const EXPERIMENT_NOTE =
  'This is a DevRounds experiment run. The checkout has no remote and nothing you publish leaves this machine: where ' +
  'your instructions say to push a branch and open a pull request, commit only, then report the result your ' +
  'instructions name for an opened pull request, with pull request number 0.'

const LIVE: readonly ExperimentStep[] = ['checkout', 'agent', 'score', 'discard']
// Classes that say the machine or the run's surroundings failed, not the arm's work: one retry each (§2.G 28).
const RETRIED_MACHINE_STEP: readonly FailureClass[] = ['infra', 'environment']
const RETRIED_AGENT: readonly FailureClass[] = ['infra']

type ExperimentRow = {
  id: string
  tenant_id: string
  project_id: string
  dataset_id: string
  job_type: string
  baseline: unknown
  candidate: unknown
  thresholds: unknown
  budget_usd: string
  machine_id: string
  workdir: string
  gate: unknown
  review_job_type: string | null
  state: string
  created_by: string
}

type ResultRow = Awaited<ReturnType<typeof resultsOf>>[number]

function lockExperiment(trx: Trx, id: string) {
  return trx
    .selectFrom('experiments')
    .select([
      'id',
      'tenant_id',
      'project_id',
      'dataset_id',
      'job_type',
      'baseline',
      'candidate',
      'thresholds',
      'budget_usd',
      'machine_id',
      'workdir',
      'gate',
      'review_job_type',
      'state',
      'created_by',
    ])
    .where('id', '=', id)
    .forNoKeyUpdate()
    .skipLocked()
    .executeTakeFirst()
}

function resultsOf(trx: Trx, experimentId: string) {
  return trx
    .selectFrom('experiment_results as r')
    .innerJoin('experiment_cases as c', 'c.id', 'r.case_id')
    .selectAll('r')
    .select(['c.task_key', 'c.repo', 'c.base_ref', 'c.reference_sha', 'c.input'])
    .where('r.experiment_id', '=', experimentId)
    .orderBy('c.task_key')
    .orderBy('r.arm')
    .execute()
}

/** Polls every live experiment once; answers how many it looked at. Called by the scheduler tick. */
export async function pollExperiments(db: Kysely<Database>, log: SchedulerLog): Promise<number> {
  const { rows } = await sql<{ tenant_id: string; experiment_id: string }>`
    select tenant_id, experiment_id from running_experiments()`.execute(db)
  for (const row of rows) {
    try {
      await pollExperiment(db, row.tenant_id, row.experiment_id, log)
    } catch (err) {
      log.error({ err, experiment: row.experiment_id }, 'experiment poll failed')
    }
  }
  return rows.length
}

async function pollExperiment(db: Kysely<Database>, tenantId: string, id: string, log: SchedulerLog): Promise<void> {
  const results = await withTenant(db, tenantId, async (trx) => {
    const e = await lockExperiment(trx, id)
    if (!e) return []
    // The budget (§2.G 27) counts every run the experiment made; going over stops it as failed, then its checkouts go.
    if (e.state === 'running') {
      const spent = await experimentSpend(trx, id)
      if (spent > Number(e.budget_usd)) {
        await finish(trx, id, 'failed', `the budget of ${e.budget_usd} USD ran out (${spent.toFixed(2)} USD spent)`)
      }
    }
    return (await resultsOf(trx, id)).filter((r) => LIVE.includes(r.step)).map((r) => r.id)
  })
  for (const resultId of results) {
    try {
      await withTenant(db, tenantId, async (trx) => {
        const e = await lockExperiment(trx, id)
        const r = (await resultsOf(trx, id)).find((row) => row.id === resultId)
        if (e && r && LIVE.includes(r.step)) await advance(trx, e as ExperimentRow, r)
      })
    } catch (err) {
      // A step that cannot start (a job type removed, a gate refused): the case and arm ends with why, and its
      // checkout still goes.
      const reason = err instanceof DevRoundsError ? explain(err.code, err.data).text : 'the step failed to start'
      if (!(err instanceof DevRoundsError)) log.error({ err, experiment: id }, 'experiment step failed')
      await withTenant(db, tenantId, (trx) =>
        trx
          .updateTable('experiment_results')
          .set({ step: 'discard', reason })
          .where('id', '=', resultId)
          .where('step', '!=', 'discard')
          .execute(),
      )
    }
  }
  await withTenant(db, tenantId, async (trx) => {
    const e = await lockExperiment(trx, id)
    if (e?.state !== 'running') return
    const all = await resultsOf(trx, id)
    if (all.some((r) => LIVE.includes(r.step))) return
    await conclude(trx, e as ExperimentRow, all)
  })
}

async function finish(trx: Trx, id: string, verdict: 'passed' | 'scored' | 'failed', reason: string, summary?: object) {
  await trx
    .updateTable('experiments')
    .set({
      state: 'done',
      verdict,
      verdict_reason: reason,
      summary: summary === undefined ? null : JSON.stringify(summary),
      finished_at: sql<Date>`now()`,
    })
    .where('id', '=', id)
    .execute()
}

// The verdict once every case and arm ended: failed when any could not run, else the thresholds' (file.ts verdictOf).
async function conclude(trx: Trx, e: ExperimentRow, all: ResultRow[]): Promise<void> {
  const broken = all.find((r) => r.step !== 'done')
  if (broken) {
    await finish(
      trx,
      e.id,
      'failed',
      `case ${broken.task_key} (${broken.arm}) could not run: ${broken.reason ?? broken.step}`,
    )
    return
  }
  const arm = (name: ExperimentArm): ArmResult[] =>
    all
      .filter((r) => r.arm === name)
      .map((r) => ({
        ciGreen: r.ci_green === true,
        prOpened: r.pr_opened === true,
        findings: findingsOf(r.findings),
        costUsd: Number(r.cost_usd ?? 0),
      }))
  const baseline = summarize(arm('baseline'))
  const candidate = summarize(arm('candidate'))
  const v = verdictOf(baseline, candidate, (e.thresholds ?? null) as Thresholds | null)
  await finish(trx, e.id, v.verdict, v.reason, { baseline, candidate })
}

// The experiment's member acts for every job and gate it makes, as a flow's creator does for its nodes.
async function actorCtx(trx: Trx, e: ExperimentRow): Promise<Ctx> {
  const member = await trx
    .selectFrom('members')
    .select(['id', 'kind'])
    .where('id', '=', e.created_by)
    .executeTakeFirstOrThrow()
  return { db: trx, trx, tenantId: e.tenant_id, actor: { id: member.id, kind: member.kind } }
}

async function enqueue(trx: Trx, e: ExperimentRow, i: Omit<EnqueueInput, 'projectKey'>, job: ExperimentJob) {
  const values = await resolver(trx, e.project_id)(i)
  const { id } = await trx
    .insertInto('jobs')
    .values({
      tenant_id: e.tenant_id,
      project_id: e.project_id,
      created_by: e.created_by,
      ...values,
      machine_id: e.machine_id,
      experiment: JSON.stringify(job),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await trx
    .insertInto('runs')
    .values({ tenant_id: e.tenant_id, project_id: e.project_id, job_id: id, job_type_id: values.job_type_id })
    .execute()
  await notifyScheduler(trx, e.tenant_id)
  return id
}

type JobEnd = {
  state: string
  runId: string
  failureClass: FailureClass | null
  summary: string | null
}

// The job's state and its latest run; open while the job is.
async function jobEnd(trx: Trx, jobId: string): Promise<JobEnd | null> {
  const row = await trx
    .selectFrom('jobs as j')
    .innerJoin('runs as r', 'r.job_id', 'j.id')
    .select(['j.state', 'r.id as run_id', 'r.failure_class', 'r.failure_summary'])
    .where('j.id', '=', jobId)
    .orderBy('r.attempt', 'desc')
    .limit(1)
    .executeTakeFirstOrThrow()
  if (row.state === 'open') return null
  return { state: row.state, runId: row.run_id, failureClass: row.failure_class, summary: row.failure_summary }
}

const setResult = (trx: Trx, id: string, values: Record<string, unknown>) =>
  trx.updateTable('experiment_results').set(values).where('id', '=', id).execute()

// A machine step or an agent run that ended without its work, retried once for the given classes.
function retryable(end: JobEnd, attempts: number, classes: readonly FailureClass[]) {
  return attempts < 1 && end.failureClass !== null && classes.includes(end.failureClass)
}

const failure = (what: string, end: JobEnd) =>
  `${what} ${end.state}${end.failureClass ? ` (${end.failureClass})` : ''}${end.summary ? `: ${end.summary}` : ''}`

async function advance(trx: Trx, e: ExperimentRow, r: ResultRow): Promise<void> {
  // A cancelled or budget-stopped experiment starts no new work; what it already made is discarded.
  const stopping = e.state !== 'running'
  const stop = () => setResult(trx, r.id, { step: 'discard', reason: r.reason ?? 'cancelled' })
  const own = (arm: ExperimentArm, agent?: AgentDef): ExperimentJob => ({
    experiment: e.id,
    arm,
    ...(agent ? { agent } : {}),
  })
  switch (r.step) {
    case 'checkout': {
      if (r.checkout_job_id === null) {
        if (stopping) {
          await setResult(trx, r.id, { step: 'cancelled', reason: r.reason ?? 'cancelled' })
          return
        }
        const job = await enqueue(
          trx,
          e,
          { jobTypeKey: CHECKOUT_JOB_TYPE, cwd: e.workdir, args: [r.repo, r.base_ref, r.path] },
          own(r.arm),
        )
        await setResult(trx, r.id, { checkout_job_id: job })
        return
      }
      const end = await jobEnd(trx, r.checkout_job_id)
      if (end === null) return
      if (end.state === 'finished') {
        await setResult(trx, r.id, stopping ? { step: 'discard', reason: 'cancelled' } : { step: 'agent' })
        return
      }
      if (!stopping && retryable(end, r.attempts, RETRIED_MACHINE_STEP)) {
        await setResult(trx, r.id, { checkout_job_id: null, attempts: r.attempts + 1 })
        return
      }
      await setResult(trx, r.id, { step: 'discard', reason: failure('the checkout', end) })
      return
    }
    case 'agent': {
      if (r.agent_job_id === null) {
        if (stopping) {
          await stop()
          return
        }
        const block = (r.arm === 'baseline' ? e.baseline : e.candidate) as AgentDef
        const agent: AgentDef = {
          ...block,
          system_prompt_append: [block.system_prompt_append, EXPERIMENT_NOTE].filter(Boolean).join('\n\n'),
        }
        const input = r.input as Record<string, string>
        // resolver renders the stored block's prompt; the arm's own must fill from the case's input too.
        renderPrompt(agent.prompt, { args: [], input }, '/candidate/prompt')
        const job = await enqueue(trx, e, { jobTypeKey: e.job_type, cwd: r.path, input }, own(r.arm, agent))
        await setResult(trx, r.id, { agent_job_id: job })
        return
      }
      const end = await jobEnd(trx, r.agent_job_id)
      if (end === null) return
      if (!stopping && retryable(end, r.attempts, RETRIED_AGENT)) {
        await setResult(trx, r.id, { agent_job_id: null, attempts: r.attempts + 1 })
        return
      }
      const usage = await trx
        .selectFrom('runs')
        .select([
          'tokens_in',
          'tokens_out',
          'cost_usd',
          sql<number | null>`extract(epoch from finished_at - started_at)::int`.as('wall_s'),
        ])
        .where('id', '=', end.runId)
        .executeTakeFirstOrThrow()
      const opened = await prOpened(trx, end.runId)
      const scored = {
        run_id: end.runId,
        tokens_in: usage.tokens_in,
        tokens_out: usage.tokens_out,
        cost_usd: usage.cost_usd,
        wall_s: usage.wall_s,
        pr_opened: opened,
      }
      if (end.failureClass !== null && RETRIED_AGENT.includes(end.failureClass)) {
        await setResult(trx, r.id, { ...scored, step: 'discard', reason: failure('the agent run', end) })
        return
      }
      await setResult(trx, r.id, {
        ...scored,
        step: stopping ? 'discard' : 'score',
        reason: stopping ? 'cancelled' : null,
      })
      return
    }
    case 'score': {
      if (r.gate_run_id === null) {
        if (stopping) {
          await stop()
          return
        }
        const ctx = await actorCtx(trx, e)
        const machine = await trx
          .selectFrom('machines')
          .select('name')
          .where('id', '=', e.machine_id)
          .executeTakeFirstOrThrow()
        const gate = await insertGate(trx, ctx, e.project_id, {
          file: e.gate as GateFile,
          cwd: r.path,
          machine: machine.name,
        })
        const review =
          e.review_job_type === null
            ? null
            : await enqueue(
                trx,
                e,
                {
                  jobTypeKey: e.review_job_type,
                  cwd: r.path,
                  input: { base_ref: r.base_ref, worktree: r.path, task: r.task_key },
                },
                own(r.arm),
              )
        await setResult(trx, r.id, { gate_run_id: gate, review_job_id: review })
        return
      }
      const gate = await trx
        .selectFrom('gates')
        .select('state')
        .where('id', '=', r.gate_run_id)
        .executeTakeFirstOrThrow()
      if (gate.state === 'running') return
      let findings: unknown = null
      let reviewRun: string | null = null
      if (r.review_job_id !== null) {
        const end = await jobEnd(trx, r.review_job_id)
        if (end === null) return
        reviewRun = end.runId
        const result = await trx
          .selectFrom('run_results')
          .select('data')
          .where('run_id', '=', end.runId)
          .orderBy('at', 'desc')
          .limit(1)
          .executeTakeFirst()
        findings = findingsOf(result?.data ?? null)
      }
      await setResult(trx, r.id, {
        ci_green: gate.state === 'passed',
        findings: findings === null ? null : JSON.stringify(findings),
        review_run_id: reviewRun,
        step: 'discard',
      })
      return
    }
    case 'discard': {
      if (r.discard_job_id === null) {
        // Nothing to discard when no checkout job ever ran.
        if (r.checkout_job_id === null) {
          await setResult(trx, r.id, { step: terminalStep(r.reason) })
          return
        }
        const job = await enqueue(trx, e, { jobTypeKey: DISCARD_JOB_TYPE, cwd: e.workdir, args: [r.path] }, own(r.arm))
        await setResult(trx, r.id, { discard_job_id: job })
        return
      }
      const end = await jobEnd(trx, r.discard_job_id)
      if (end === null) return
      // A checkout left behind does not change the arm's scores; the reason tells the person where it is.
      const left = end.state === 'finished' ? null : `${failure('the discard', end)}; ${r.path} is left on the machine`
      await setResult(trx, r.id, {
        step: terminalStep(r.reason),
        ...(left === null ? {} : { reason: r.reason === null ? left : `${r.reason}; ${left}` }),
      })
      return
    }
  }
}

// What a case and arm ends as once its checkout is gone: done when nothing went wrong, cancelled when the experiment
// stopped it, failed otherwise.
function terminalStep(reason: string | null): ExperimentStep {
  if (reason === null) return 'done'
  return reason === 'cancelled' ? 'cancelled' : 'failed'
}

// pr_opened (§2.G 27): the run reported the pull request label DevRounds' ship and fix job types use, or called a hub
// tool that opens a pull request, which the experiment answered with a stub (engines/hub/calls.ts).
async function prOpened(trx: Trx, runId: string): Promise<boolean> {
  const reported = await trx
    .selectFrom('run_results')
    .select('id')
    .where('run_id', '=', runId)
    .where('label', '=', 'pr_opened')
    .executeTakeFirst()
  if (reported) return true
  const stub = await trx
    .selectFrom('hub_calls')
    .select('id')
    .where('run_id', '=', runId)
    .where('risk', '=', 'publish-external')
    .where('outcome', '=', 'ok')
    .where('tool', 'like', '%create_pull_request')
    .executeTakeFirst()
  return stub !== undefined
}
