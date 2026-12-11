import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { sql } from 'kysely'
import type { RunEvent } from '../executor/protocol.ts'
import { readJobTypeFile } from '../job-types/file.ts'
import { putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import { openFinding } from '../planning/findings.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { putQueue } from '../queues/service.ts'
import { applyRunEvent } from '../runs/record.ts'
import { withTenant } from '../tenancy/scope.ts'
import { testDb } from '../test-support/db.ts'
import { findingMeasurements } from './correction.ts'
import { parseFlowFile } from './document.ts'
import { wakeDueFlowWaits } from './engine.ts'
import { cancelFlowRun, type FlowRunView, flowRunView, putFlow, startFlowRun } from './service.ts'

// Why: the correction loop is what reverts merged work on its own. A verdict computed on the wrong window, a revert
// that does not start, or a step missing from the plan history would either revert useful changes or leave a bad one
// in place without anyone seeing why. These drive the shipped fixtures (roadmap/fixtures/flows/correction.yaml and
// revert.yaml, with their job types) over faked agent runs, a faked GitHub merge and seeded run history.

const projectKey = 'devrounds'
const FIXTURES = new URL('../../../roadmap/fixtures/', import.meta.url)
const fixture = (path: string) => readFile(new URL(path, FIXTURES), 'utf8')
const log = { warn() {}, error() {} }
const DAY_MS = 24 * 3600 * 1000
const MERGE_SHA = 'a'.repeat(40)
// The indicator: the run time of job type devrounds-test (its runs report no steps), as the improvement report keys it.
const SOURCE_KEY = 'improvement:step:devrounds-test:run'

async function setup() {
  const t = await testDb()
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: projectKey, name: 'DevRounds' })
  await putQueue(ctx, projectKey, { key: 'agents' })
  for (const jt of ['devrounds-fix', 'devrounds-revert']) {
    await putJobType(ctx, projectKey, readJobTypeFile(await fixture(`job-types/${jt}.yaml`)))
  }
  await putJobType(ctx, projectKey, { key: 'devrounds-test', command: { program: 'node', args: ['--test'] } })
  await putFlow(ctx, projectKey, parseFlowFile(await fixture('flows/revert.yaml')))
  await putFlow(ctx, projectKey, parseFlowFile(await fixture('flows/correction.yaml')))

  // The job every seeded devrounds-test run hangs off (its own queued run never ends, so it never counts).
  const queued = await enqueueRun(ctx, { projectKey, jobTypeKey: 'devrounds-test', cwd: 'C:\\src\\devrounds' })
  const job = await t.admin
    .selectFrom('runs')
    .select(['job_id', 'job_type_id', 'project_id'])
    .where('id', '=', queued.id)
    .executeTakeFirstOrThrow()
  let attempt = 1
  // `n` finished devrounds-test runs of `runS` seconds, ending evenly between `fromMs` and `toMs` ago.
  const history = async (n: number, runS: number, fromMs: number, toMs: number) => {
    for (let i = 0; i < n; i++) {
      const finished = Date.now() - fromMs + ((fromMs - toMs) * (i + 0.5)) / n
      await t.admin
        .insertInto('runs')
        .values({
          tenant_id: tenant.tenantId,
          project_id: job.project_id,
          job_id: job.job_id,
          job_type_id: job.job_type_id,
          attempt: ++attempt,
          state: 'finished',
          queued_at: new Date(finished - runS * 1000 - 2000),
          not_before: new Date(finished - runS * 1000 - 2000),
          started_at: new Date(finished - runS * 1000),
          finished_at: new Date(finished),
        })
        .execute()
    }
  }

  const machineId = await withTenant(t.db, tenant.tenantId, async (trx) => {
    const row = await trx
      .insertInto('machines')
      .values({
        tenant_id: tenant.tenantId,
        name: 'build-01',
        token_hash: randomBytes(32),
        os: 'windows',
        executor_version: '0.1.0',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  })
  const event = (e: RunEvent) => applyRunEvent(ctx, machineId, e, new Date())
  // Ends agent run `runId` with exit 0 after it reported `label` with `data`, as `devrounds run result` stores it.
  const report = async (runId: string, label: string, data: object) => {
    await t.admin
      .insertInto('run_results')
      .values({ tenant_id: tenant.tenantId, run_id: runId, label, data: JSON.stringify(data) })
      .execute()
    await t.admin
      .updateTable('runs')
      .set({ state: 'offered', machine_id: machineId, offered_at: sql<Date>`now()` })
      .where('id', '=', runId)
      .execute()
    await event({ kind: 'Admitted', run: runId })
    await event({ kind: 'RunStarted', run: runId, pid: 42, start_time: '1', boot_id: 'boot-1' })
    await event({
      kind: 'RunFinished',
      run: runId,
      reason: 'exited',
      exit_code: 0,
      peak: 1024,
      p95: 1024,
      p50: 1024,
      cpu_seconds: 1,
      swept: 0,
      visible_windows: 0,
      tail: [],
      summary: null,
    })
  }
  // GitHub tells the pull request merged `agoMs` ago (what intake stores from a pull_request.closed delivery).
  const merge = (number: number, agoMs: number) =>
    t.admin
      .updateTable('pull_requests')
      .set({ state: 'merged', merged_at: new Date(Date.now() - agoMs), merge_commit_sha: MERGE_SHA })
      .where('tenant_id', '=', tenant.tenantId)
      .where('number', '=', number)
      .execute()
  // The hourly recheck's time has come. Only this tenant's waits are made due: a sweep an hour ahead would also wake
  // the waits of other test files sharing the database and break their "not due yet" assertions. Once due, a concurrent
  // sweep from another file may hold the run's lock (the sweep skips locked runs), so wait for the wait to end.
  const recheck = async () => {
    const due = await t.admin
      .updateTable('flow_node_runs')
      .set({ wake_at: sql<Date>`now() - interval '1 second'` })
      .where('tenant_id', '=', tenant.tenantId)
      .where('ended_at', 'is', null)
      .where('wake_at', 'is not', null)
      .returning('id')
      .execute()
    const ids = due.map((n) => n.id)
    assert.ok(ids.length > 0, 'a recheck wait is open')
    for (let tries = 0; tries < 50; tries++) {
      await wakeDueFlowWaits(t.db, new Date(), log)
      const open = await t.admin
        .selectFrom('flow_node_runs')
        .select('id')
        .where('id', 'in', ids)
        .where('ended_at', 'is', null)
        .execute()
      if (open.length === 0) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.fail('the recheck wait never ended')
  }
  const show = (id: string) => flowRunView(ctx, projectKey, id)
  const waitingRun = (view: FlowRunView) => {
    const open = view.nodes.at(-1)
    assert.equal(open?.kind, 'job', `expected an open job node, got ${JSON.stringify(open)}`)
    return open?.run?.id as string
  }
  const events = (taskKey: string) =>
    t.admin
      .selectFrom('plan_events as e')
      .innerJoin('tasks as t', 't.id', 'e.task_id')
      .select(['e.kind', 'e.reason', 'e.data'])
      .where('e.tenant_id', '=', tenant.tenantId)
      .where('t.key', '=', taskKey)
      .orderBy('e.id')
      .execute()
  const finding = () =>
    openFinding(ctx, projectKey, {
      sourceKey: SOURCE_KEY,
      title: 'Step run of devrounds-test got slower',
      description: 'p50 90.0 s over 5 runs on 2026-11-30 against 60.0 s over 20 runs in the 7 days before',
      criteria: ['explained or fixed, with evidence'],
    })
  const input = { repo: 'acme/devrounds', repo_path: 'C:\\src\\devrounds' }
  // A second finding whose fix is the same pull request `number` (its link moves the pull request to it), with a stored
  // `verdict` of its own indicator; its run is then cancelled so only the first finding's run measures.
  const sharedFinding = async (number: number, verdict: 'improved' | 'insufficient') => {
    const other = await openFinding(ctx, projectKey, {
      sourceKey: 'improvement:step:devrounds-revert:run',
      title: 'Step run of devrounds-revert got slower',
    })
    const view = await startFlowRun(ctx, projectKey, 'correction', { task: other.key, input })
    await report(waitingRun(view), 'pr_opened', { pr: number })
    const pr = await t.admin
      .selectFrom('pull_requests as p')
      .innerJoin('tasks as k', 'k.id', 'p.task_id')
      .select(['p.id', 'p.project_id', 'p.task_id', 'k.key'])
      .where('p.tenant_id', '=', tenant.tenantId)
      .where('p.number', '=', number)
      .executeTakeFirstOrThrow()
    assert.equal(pr.key, other.key, 'the later link moved the pull request to the second finding')
    const window = JSON.stringify({ value: null, samples: 0 })
    await t.admin
      .insertInto('measurements')
      .values({
        tenant_id: tenant.tenantId,
        project_id: pr.project_id,
        task_id: pr.task_id as string,
        flow_run_id: view.id,
        pull_request_id: pr.id,
        indicator: 'improvement:step:devrounds-revert:run',
        threshold_pct: 10,
        merged_at: new Date(),
        before: window,
        after: window,
        verdict,
      })
      .execute()
    await cancelFlowRun(ctx, projectKey, view.id)
    return other.key
  }
  return { t, tenant, ctx, history, report, merge, recheck, show, waitingRun, events, finding, input, sharedFinding }
}

const trail = (view: FlowRunView) => view.nodes.map((n) => `${n.node}#${n.visit}:${n.outcome ?? 'open'}`)

test('a fix that did not lower its indicator is measured not_improved and reverted, all in the plan history', async () => {
  const s = await setup()
  // 7 days before the merge (4 days ago): 20 runs of 60 s; after it, 20 more of 60 s: the fix changed nothing.
  await s.history(20, 60, 10.5 * DAY_MS, 4.5 * DAY_MS)
  await s.history(20, 60, 3.5 * DAY_MS, 0.5 * DAY_MS)
  const { key } = await s.finding()
  assert.equal(key, 'F-0001')

  let view = await startFlowRun(s.ctx, projectKey, 'correction', { task: key, input: s.input })
  assert.equal(view.sourceKey, SOURCE_KEY)
  const fix = s.waitingRun(view)
  const fixJob = await s.t.admin
    .selectFrom('runs as r')
    .innerJoin('jobs as j', 'j.id', 'r.job_id')
    .innerJoin('job_types as jt', 'jt.id', 'r.job_type_id')
    .select(['jt.key', 'j.cwd', 'j.input'])
    .where('r.id', '=', fix)
    .executeTakeFirstOrThrow()
  assert.deepEqual(fixJob, {
    key: 'devrounds-fix',
    cwd: 'C:\\src\\devrounds',
    input: { task: 'F-0001', title: 'Step run of devrounds-test got slower' },
  })

  // The agent opened #7; while it is open the run rechecks.
  await s.report(fix, 'pr_opened', { pr: 7, worktree: 'C:\\src\\devrounds-worktrees\\F-0001', branch: 'fix/F-0001' })
  view = await s.show(view.id)
  assert.deepEqual(trail(view), ['fix#1:pr_opened', 'link#1:linked', 'measure#1:open', 'recheck#1:open'])

  // GitHub merges it 4 days ago; the next recheck measures: 60 s before and after is not 10 % lower.
  await s.merge(7, 4 * DAY_MS)
  await s.recheck()
  view = await s.show(view.id)
  assert.equal(view.state, 'done')
  assert.deepEqual(trail(view), [
    'fix#1:pr_opened',
    'link#1:linked',
    'measure#1:open',
    'recheck#1:done',
    'measure#2:not_improved',
    'revert#1:started',
    'finish#1:done',
  ])
  const measured = view.nodes[4].data as { before: { value: number; samples: number }; after: { samples: number } }
  assert.equal(measured.before.samples, 20)
  assert.equal(measured.after.samples, 20)
  assert.equal(Math.round(measured.before.value), 60_000)

  // The measurement names the revert task, and the API reads it.
  const [m] = await findingMeasurements(s.ctx, projectKey, key)
  assert.equal(m.verdict, 'not_improved')
  assert.equal(m.indicator, SOURCE_KEY)
  assert.equal(m.mergeCommit, MERGE_SHA)
  assert.equal(m.revertTask, 'F-0002')
  assert.deepEqual(m.pullRequest, { provider: 'github', repo: 'acme/devrounds', number: 7, url: null })

  // The revert flow runs on F-0002 with the merge commit DevRounds recorded, through the same agent and PR machinery.
  const revertTask = await s.t.admin
    .selectFrom('tasks')
    .select(['key', 'source_key', 'state'])
    .where('tenant_id', '=', s.tenant.tenantId)
    .where('key', '=', 'F-0002')
    .executeTakeFirstOrThrow()
  assert.deepEqual(revertTask, { key: 'F-0002', source_key: 'revert:F-0001:acme/devrounds#7', state: 'todo' })
  let revert = await s.show(view.nodes[5].data.flow_run as string)
  assert.equal(revert.flow, 'revert')
  const revertJob = await s.t.admin
    .selectFrom('runs as r')
    .innerJoin('jobs as j', 'j.id', 'r.job_id')
    .select(['j.input', 'j.cwd'])
    .where('r.id', '=', s.waitingRun(revert))
    .executeTakeFirstOrThrow()
  assert.deepEqual(revertJob, {
    cwd: 'C:\\src\\devrounds',
    input: { task: 'F-0002', commit: MERGE_SHA, number: '7', finding: 'F-0001', indicator: SOURCE_KEY },
  })
  await s.report(s.waitingRun(revert), 'pr_opened', { pr: 8, branch: 'revert/F-0002' })
  revert = await s.show(revert.id)
  assert.deepEqual(trail(revert), ['revert#1:pr_opened', 'link#1:linked', 'finish#1:done'])
  const prs = await s.t.admin
    .selectFrom('pull_requests as p')
    .innerJoin('tasks as t', 't.id', 'p.task_id')
    .select(['p.number', 't.key'])
    .where('p.tenant_id', '=', s.tenant.tenantId)
    .orderBy('p.number')
    .execute()
  assert.deepEqual(prs, [
    { number: 7, key: 'F-0001' },
    { number: 8, key: 'F-0002' },
  ])

  // Every step of the finding is in its plan history; the finding stays open for the next attempt.
  const history = await s.events(key)
  assert.deepEqual(
    history.map((e) => e.kind),
    ['add_task', 'flow_run_start', 'finding_measured', 'finding_revert', 'flow_run_end'],
  )
  const verdict = history[2]
  assert.match(verdict.reason ?? '', /^acme\/devrounds#7 not improved: p50 run time of devrounds-test: 60\.0 s over 20/)
  assert.equal((verdict.data as { verdict: string }).verdict, 'not_improved')
  assert.deepEqual(
    { ...(history[3].data as Record<string, unknown>), flow_run: undefined, measurement: undefined, run: undefined },
    {
      flow: 'correction',
      repo: 'acme/devrounds',
      number: 7,
      commit: MERGE_SHA,
      revert_task: 'F-0002',
      flow_run: undefined,
      measurement: undefined,
      run: undefined,
    },
  )
  const state = await s.t.admin
    .selectFrom('tasks')
    .select('state')
    .where('tenant_id', '=', s.tenant.tenantId)
    .where('key', '=', key)
    .executeTakeFirstOrThrow()
  assert.equal(state.state, 'todo')
  assert.deepEqual(
    (await s.events('F-0002')).map((e) => e.kind),
    ['add_task', 'flow_run_start', 'flow_run_end'],
  )
})

test('a fix that lowered its indicator waits for its window, then closes the finding with the numbers', async () => {
  const s = await setup()
  await s.history(20, 60, 8 * DAY_MS, 1.5 * DAY_MS)
  // Merged a day ago with 5 runs since: neither 3 local days nor 20 samples yet.
  await s.history(5, 30, 0.9 * DAY_MS, 0.5 * DAY_MS)
  const { key } = await s.finding()
  let view = await startFlowRun(s.ctx, projectKey, 'correction', { task: key, input: s.input })
  await s.report(s.waitingRun(view), 'pr_opened', { pr: 9 })
  await s.merge(9, 1 * DAY_MS)
  await s.recheck()
  view = await s.show(view.id)
  assert.deepEqual(trail(view).slice(-2), ['measure#2:pending', 'recheck#2:open'])
  assert.equal((view.nodes[view.nodes.length - 2].data as { after: { samples: number } }).after.samples, 5)
  assert.deepEqual(await findingMeasurements(s.ctx, projectKey, key), [])

  // 15 more runs of 30 s: 20 samples, half the time of before.
  await s.history(15, 30, 0.45 * DAY_MS, 0.1 * DAY_MS)
  await s.recheck()
  view = await s.show(view.id)
  assert.equal(view.state, 'done')
  assert.deepEqual(trail(view).slice(-2), ['measure#3:improved', 'finish#1:done'])
  assert.equal((view.nodes[view.nodes.length - 2].data as { closed: boolean }).closed, true)
  const [m] = await findingMeasurements(s.ctx, projectKey, key)
  assert.deepEqual([m.verdict, m.revertTask, m.before.samples, m.after.samples], ['improved', null, 20, 20])

  const task = await s.t.admin
    .selectFrom('tasks as t')
    .innerJoin('criteria as c', 'c.task_id', 't.id')
    .select(['t.state', 'c.evidence'])
    .where('t.tenant_id', '=', s.tenant.tenantId)
    .where('t.key', '=', key)
    .executeTakeFirstOrThrow()
  assert.equal(task.state, 'done')
  assert.match(task.evidence ?? '', /^note:acme\/devrounds#9 improved: p50 run time of devrounds-test: 60\.0 s .*-50 %/)
  assert.deepEqual(
    (await s.events(key)).map((e) => e.kind),
    ['add_task', 'flow_run_start', 'finding_measured', 'check_criterion', 'transition', 'transition', 'flow_run_end'],
  )
})

test('the measurement is of the pull request this run linked, not an older merged one of the same task (F-0108)', async () => {
  const s = await setup()
  await s.history(20, 60, 8 * DAY_MS, 1.5 * DAY_MS)
  await s.history(20, 30, 0.9 * DAY_MS, 0.1 * DAY_MS)
  const { key } = await s.finding()
  // An earlier attempt's pull request, merged a month ago and touched more recently than the new one.
  const task = await s.t.admin
    .selectFrom('tasks')
    .select(['id', 'project_id'])
    .where('tenant_id', '=', s.tenant.tenantId)
    .where('key', '=', key)
    .executeTakeFirstOrThrow()
  await s.t.admin
    .insertInto('pull_requests')
    .values({
      tenant_id: s.tenant.tenantId,
      project_id: task.project_id,
      provider: 'github',
      repo: 'acme/devrounds',
      number: 3,
      task_id: task.id,
      state: 'merged',
      merged_at: new Date(Date.now() - 30 * DAY_MS),
      merge_commit_sha: 'b'.repeat(40),
      last_event_at: new Date(Date.now() + 60_000),
    })
    .execute()
  let view = await startFlowRun(s.ctx, projectKey, 'correction', { task: key, input: s.input })
  await s.report(s.waitingRun(view), 'pr_opened', { pr: 9 })
  await s.merge(9, 1 * DAY_MS)
  await s.recheck()
  view = await s.show(view.id)
  assert.equal(view.state, 'done')
  const [m] = await findingMeasurements(s.ctx, projectKey, key)
  assert.deepEqual([m.pullRequest.number, m.verdict], [9, 'improved'])
})

test('a fix shared by two findings is measured for each, after the later link moved it to the other finding', async () => {
  const s = await setup()
  await s.history(20, 60, 8 * DAY_MS, 1.5 * DAY_MS)
  await s.history(20, 30, 0.9 * DAY_MS, 0.1 * DAY_MS)
  const { key } = await s.finding()
  let view = await startFlowRun(s.ctx, projectKey, 'correction', { task: key, input: s.input })
  await s.report(s.waitingRun(view), 'pr_opened', { pr: 9 })
  // The other finding linked #9 next and measured it already: neither hides #9 from this finding's own indicator.
  await s.sharedFinding(9, 'insufficient')
  await s.merge(9, 1 * DAY_MS)
  await s.recheck()
  view = await s.show(view.id)
  assert.equal(view.state, 'done')
  const [m] = await findingMeasurements(s.ctx, projectKey, key)
  assert.deepEqual([m.pullRequest.number, m.verdict], [9, 'improved'])
})

test('a shared fix that improved another finding is not reverted when it did not improve this one', async () => {
  const s = await setup()
  await s.history(20, 60, 10.5 * DAY_MS, 4.5 * DAY_MS)
  await s.history(20, 60, 3.5 * DAY_MS, 0.5 * DAY_MS)
  const { key } = await s.finding()
  let view = await startFlowRun(s.ctx, projectKey, 'correction', { task: key, input: s.input })
  await s.report(s.waitingRun(view), 'pr_opened', { pr: 7 })
  const other = await s.sharedFinding(7, 'improved')
  await s.merge(7, 4 * DAY_MS)
  await s.recheck()
  view = await s.show(view.id)
  assert.equal(view.state, 'parked')
  assert.match(view.reason ?? '', new RegExp(`also improved ${other}`))
  const reverts = await s.t.admin
    .selectFrom('tasks')
    .select('key')
    .where('tenant_id', '=', s.tenant.tenantId)
    .where('source_key', 'like', 'revert:%')
    .execute()
  assert.deepEqual(reverts, [])
})
