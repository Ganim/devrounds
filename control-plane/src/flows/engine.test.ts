import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'kysely'
import { DevRoundsError } from '../errors/error.ts'
import { Sessions } from '../executor/gateway.ts'
import type { RunEvent } from '../executor/protocol.ts'
import { putJobType } from '../job-types/service.ts'
import { openWorkTask } from '../planning/findings.ts'
import type { Ctx } from '../planning/resolve.ts'
import { addTask, createProject } from '../planning/service.ts'
import { applyRunEvent } from '../runs/record.ts'
import { withTenant } from '../tenancy/scope.ts'
import { isolatedTestDb } from '../test-support/db.ts'
import type { AskSchema, FlowDocument, JobNode } from './document.ts'
import { pollMaps, wakeDueFlowWaits } from './engine.ts'
import {
  cancelFlowRun,
  type FlowRunView,
  flowRunView,
  listFlowRuns,
  putFlow,
  rerunFlowRun,
  resumeFlowRun,
  signalFlowRun,
  startFlowRun,
} from './service.ts'
import { stopCancelledFlowJobs } from './stops.ts'

const projectKey = 'devrounds'
const log = { warn() {}, error() {} }

const failsWith =
  (code: string, data: Record<string, unknown> = {}) =>
  (err: unknown) =>
    err instanceof DevRoundsError &&
    err.code === code &&
    Object.entries(data).every(([key, value]) => err.data[key] === value)

// build runs the synthetic job type `check` (exit 1 is check_red); a red build waits and builds again, at most 3
// builds; a green one passes the branch to finish.
const LOOP: FlowDocument = {
  key: 'loop',
  start: 'build',
  nodes: {
    build: {
      kind: 'job',
      job_type: 'check',
      cwd: '{{input.repo}}',
      args: ['--tag', '{{input.tag}}'],
      max_visits: 3,
      next: { done: 'route', failed: 'pause' },
    },
    pause: { kind: 'wait', duration_s: 60, next: { done: 'build' } },
    route: {
      kind: 'branch',
      cases: [{ field: 'data.exit_code', equals: 0, label: 'green' }],
      next: { green: 'finish', default: 'stop' },
    },
    stop: { kind: 'park', reason: 'unexpected result for {{input.tag}}' },
    finish: { kind: 'finish' },
  },
}

const INPUT = { repo: 'C:\\src\\app', tag: 'FLOWS-1' }

// A database of its own: the map poll (due_flow_maps) and an action's call (due at the real now()) cross tenants, so
// another file's scheduler tick would move these runs between a test's step and its assertion.
async function setup() {
  const t = await isolatedTestDb('flow_engine')
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: projectKey, name: 'DevRounds' })
  await addTask(ctx, { projectKey, key: 'P4-T16', title: 'flow engine' })
  await putJobType(ctx, projectKey, {
    key: 'check',
    command: { program: 'node', args: ['check'] },
    args_from_job: true,
    classify: [{ class: 'check_red', exit_codes: [1] }],
  })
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
  // Runs `runId` on build-01 to its end with exit code `exit`.
  const end = async (runId: string, exit: number) => {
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
      exit_code: exit,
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
  const show = (id: string) => flowRunView(ctx, projectKey, id)
  // The run of the open job node.
  const waitingRun = (view: FlowRunView) => {
    const open = view.nodes.at(-1)
    assert.equal(open?.kind, 'job', `expected an open job node, got ${JSON.stringify(open)}`)
    return open?.run?.id as string
  }
  // Wakes waits as if their time had come (60 s and a bit later).
  const wake = () => wakeDueFlowWaits(t.db, new Date(Date.now() + 61_000), log)
  return { t, tenant, ctx, end, show, waitingRun, wake }
}

const trail = (view: FlowRunView) => view.nodes.map((n) => `${n.node}#${n.visit}:${n.outcome ?? 'open'}`)

test('a loop bounded by max_visits runs end to end and parks one visit past its bound', async () => {
  const s = await setup()
  await putFlow(s.ctx, projectKey, LOOP)
  let view = await startFlowRun(s.ctx, projectKey, 'loop', { task: 'P4-T16', input: INPUT })
  assert.equal(view.state, 'running')
  for (let build = 1; build <= 3; build++) {
    await s.end(s.waitingRun(view), 1)
    view = await s.show(view.id)
    assert.equal(view.nodes.at(-1)?.node, 'pause')
    assert.ok(view.nodes.at(-1)?.wakeAt, 'the wait has a wake time')
    // Not due yet: the real clock leaves this wait open. The returned count is not asserted: the sweep crosses tenants,
    // and other test files sharing the database may have due waits of their own.
    await wakeDueFlowWaits(s.t.db, new Date(), log)
    assert.equal((await s.show(view.id)).nodes.at(-1)?.outcome ?? null, null)
    assert.ok((await s.wake()) >= 1)
    view = await s.show(view.id)
  }
  assert.equal(view.state, 'parked')
  assert.equal(view.reason, 'node build reached max_visits 3')
  assert.deepEqual(trail(view), [
    'build#1:failed',
    'pause#1:done',
    'build#2:failed',
    'pause#2:done',
    'build#3:failed',
    'pause#3:done',
  ])
  assert.deepEqual(view.visits, { build: 3, pause: 3 })
  assert.deepEqual(view.nodes[0].data, { run: view.nodes[0].run?.id, exit_code: 1, failure_class: 'check_red' })

  // Every build is a job of the run's task, with the templates filled from the input.
  const jobs = await s.t.admin
    .selectFrom('jobs as j')
    .innerJoin('tasks as t', 't.id', 'j.task_id')
    .select(['t.key', 'j.cwd', 'j.args'])
    .where('j.tenant_id', '=', s.tenant.tenantId)
    .execute()
  assert.deepEqual(
    jobs,
    [1, 2, 3].map(() => ({ key: 'P4-T16', cwd: 'C:\\src\\app', args: ['--tag', 'FLOWS-1'] })),
  )
  const events = await s.t.admin
    .selectFrom('plan_events')
    .select(['kind', 'reason', 'data'])
    .where('tenant_id', '=', s.tenant.tenantId)
    .where('kind', 'like', 'flow_run_%')
    .orderBy('id')
    .execute()
  assert.deepEqual(events, [
    { kind: 'flow_run_start', reason: null, data: { flow: 'loop', version: 1, run: view.id, source_key: null } },
    {
      kind: 'flow_run_end',
      reason: 'node build reached max_visits 3',
      data: { flow: 'loop', run: view.id, state: 'parked' },
    },
  ])
})

test('a red build waits and builds again; a green one branches to finish', async () => {
  const s = await setup()
  await putFlow(s.ctx, projectKey, LOOP)
  let view = await startFlowRun(s.ctx, projectKey, 'loop', { task: 'P4-T16', input: INPUT })
  await s.end(s.waitingRun(view), 1)
  await s.wake()
  view = await s.show(view.id)
  await s.end(s.waitingRun(view), 0)
  view = await s.show(view.id)
  assert.equal(view.state, 'done')
  assert.ok(view.endedAt)
  assert.deepEqual(trail(view), ['build#1:failed', 'pause#1:done', 'build#2:done', 'route#1:green', 'finish#1:done'])
})

test('a label with no edge parks the run, and a park node ends it with its reason', async () => {
  const s = await setup()
  const doc: FlowDocument = {
    key: 'strict',
    start: 'build',
    nodes: {
      build: { kind: 'job', job_type: 'check', cwd: 'C:\\src', next: { done: 'route' } },
      route: {
        kind: 'branch',
        cases: [{ field: 'label', equals: 'never', label: 'never' }],
        next: { default: 'stop' },
      },
      stop: { kind: 'park', reason: 'needs {{input.who}}' },
    },
  }
  await putFlow(s.ctx, projectKey, doc)
  const red = await startFlowRun(s.ctx, projectKey, 'strict', { task: 'P4-T16', input: { who: 'a person' } })
  await s.end(s.waitingRun(red), 1)
  const parked = await s.show(red.id)
  assert.deepEqual([parked.state, parked.reason], ['parked', 'node build has no edge for outcome failed'])

  const green = await startFlowRun(s.ctx, projectKey, 'strict', { task: 'P4-T16', input: { who: 'a person' } })
  await s.end(s.waitingRun(green), 0)
  const ended = await s.show(green.id)
  assert.deepEqual([ended.state, ended.reason], ['parked', 'needs a person'])
  assert.deepEqual(trail(ended), ['build#1:done', 'route#1:default', 'stop#1:parked'])
})

test('one live flow run per (flow, source key): a second start is DR314 until the first ends', async () => {
  const s = await setup()
  await putFlow(s.ctx, projectKey, LOOP)
  const start = (sourceKey?: string) =>
    startFlowRun(s.ctx, projectKey, 'loop', { task: 'P4-T16', input: INPUT, sourceKey })
  const first = await start('linear:FLOWS-1')
  assert.equal(first.sourceKey, 'linear:FLOWS-1')
  await assert.rejects(
    start('linear:FLOWS-1'),
    failsWith('DR314', { flow: 'loop', source: 'linear:FLOWS-1', run: first.id }),
  )
  // Another source key, or none, is another run.
  await start('linear:FLOWS-2')
  await start()
  await start()
  // A new version does not lift the lock: it is per flow key.
  await putFlow(s.ctx, projectKey, {
    ...LOOP,
    nodes: { ...LOOP.nodes, pause: { ...LOOP.nodes.pause, duration_s: 30 } },
  })
  await assert.rejects(start('linear:FLOWS-1'), failsWith('DR314'))

  const { view, liveRuns } = await cancelFlowRun(s.ctx, projectKey, first.id)
  assert.equal(view.state, 'cancelled')
  assert.deepEqual(liveRuns, [s.waitingRun(first)])
  assert.deepEqual(trail(view), ['build#1:cancelled'])
  const again = await start('linear:FLOWS-1')
  assert.equal(again.version, 2)

  // The cancelled run's job ending later moves nothing.
  await s.end(liveRuns[0], 1)
  assert.deepEqual(trail(await s.show(first.id)), ['build#1:cancelled'])
  // Cancelling again answers the run as it is.
  assert.deepEqual((await cancelFlowRun(s.ctx, projectKey, first.id)).liveRuns, [])
})

test('the task source key is the default source key', async () => {
  const s = await setup()
  await addTask(s.ctx, { projectKey, key: 'P4-T17', title: 'card', sourceKey: 'linear:FLOWS-9' })
  await putFlow(s.ctx, projectKey, LOOP)
  const run = await startFlowRun(s.ctx, projectKey, 'loop', { task: 'P4-T17', input: INPUT })
  assert.equal(run.sourceKey, 'linear:FLOWS-9')
  await assert.rejects(
    startFlowRun(s.ctx, projectKey, 'loop', { task: 'P4-T17', input: INPUT }),
    failsWith('DR314', { run: run.id }),
  )
})

test('requires_link refuses an unlinked task before any node runs; task templates read the linked one', async () => {
  const s = await setup()
  const linked: FlowDocument = {
    ...LOOP,
    key: 'linked',
    requires_link: 'linear',
    nodes: {
      ...LOOP.nodes,
      build: {
        ...(LOOP.nodes.build as JobNode),
        args: ['--tag', '{{task.link.linear}}', '{{task.key}}'],
      },
    },
  }
  await putFlow(s.ctx, projectKey, linked)
  await assert.rejects(
    startFlowRun(s.ctx, projectKey, 'linked', { task: 'P4-T16', input: INPUT }),
    failsWith('DR322', { flow: 'linked', task: 'P4-T16', kind: 'linear' }),
  )
  // Without requires_link a read link is still checked at the start.
  await putFlow(s.ctx, projectKey, { ...linked, requires_link: undefined })
  await assert.rejects(
    startFlowRun(s.ctx, projectKey, 'linked', { task: 'P4-T16', input: INPUT }),
    failsWith('DR101', { path: '/task' }),
  )
  const runs = await s.t.admin.selectFrom('flow_runs').select('id').where('tenant_id', '=', s.tenant.tenantId).execute()
  assert.deepEqual(runs, [])

  // A ref that is not a plain ref never reaches a job's argv: the start refuses it.
  const unsafe = await openWorkTask(s.ctx, projectKey, {
    title: 'Bad',
    link: { kind: 'linear', ref: 'FLOWS-7 --exec x' },
  })
  await assert.rejects(
    startFlowRun(s.ctx, projectKey, 'linked', { task: unsafe.key, input: INPUT }),
    failsWith('DR101', { path: '/task' }),
  )

  const opened = await openWorkTask(s.ctx, projectKey, { title: 'Card', link: { kind: 'linear', ref: 'FLOWS-7' } })
  const run = await startFlowRun(s.ctx, projectKey, 'linked', { task: opened.key, input: INPUT })
  // The snapshot is the run's: what later nodes read does not follow edits to the task.
  assert.deepEqual([run.input['task.key'], run.input['task.link.linear']], ['T-0002', 'FLOWS-7'])
  const job = await s.t.admin
    .selectFrom('jobs')
    .select('args')
    .where('id', '=', run.nodes[0].job as string)
    .executeTakeFirstOrThrow()
  assert.deepEqual(job.args, ['--tag', 'FLOWS-7', 'T-0002'])
  assert.equal(run.sourceKey, 'linear:FLOWS-7')
})

test('a start checks the input, the job types and the flow, and leaves nothing behind', async () => {
  const s = await setup()
  await assert.rejects(
    startFlowRun(s.ctx, projectKey, 'loop', { task: 'P4-T16', input: INPUT }),
    failsWith('DR201', { kind: 'flow', key: 'loop' }),
  )
  await putFlow(s.ctx, projectKey, LOOP)
  await assert.rejects(
    startFlowRun(s.ctx, projectKey, 'loop', { task: 'P4-T16', input: { repo: 'C:\\src' } }),
    failsWith('DR101', { path: '/input/tag', reason: 'is required by /nodes/build/args/1' }),
  )
  await putFlow(s.ctx, projectKey, {
    ...LOOP,
    nodes: { ...LOOP.nodes, build: { ...LOOP.nodes.build, job_type: 'gone' } },
  })
  await assert.rejects(
    startFlowRun(s.ctx, projectKey, 'loop', { task: 'P4-T16', input: INPUT }),
    failsWith('DR201', { kind: 'job type', key: 'gone' }),
  )
  const runs = await s.t.admin.selectFrom('flow_runs').select('id').where('tenant_id', '=', s.tenant.tenantId).execute()
  assert.deepEqual(runs, [])
})

test('flow set stores a new version only when the document changes; a run keeps its version', async () => {
  const s = await setup()
  const v1 = await putFlow(s.ctx, projectKey, LOOP)
  assert.deepEqual([v1.version, v1.created], [1, true])
  // Same document, keys in another order: same version.
  const { nodes, start, key } = LOOP
  const same = await putFlow(s.ctx, projectKey, { nodes, start, key })
  assert.deepEqual([same.version, same.created, same.sha], [1, false, v1.sha])
  let run = await startFlowRun(s.ctx, projectKey, 'loop', { task: 'P4-T16', input: INPUT })
  const v2 = await putFlow(s.ctx, projectKey, {
    ...LOOP,
    nodes: { ...LOOP.nodes, build: { ...LOOP.nodes.build, next: { done: 'finish', failed: 'finish' } } },
  })
  assert.deepEqual([v2.version, v2.created], [2, true])
  // The running run still follows version 1: a red build waits.
  await s.end(s.waitingRun(run), 1)
  run = await s.show(run.id)
  assert.deepEqual([run.version, run.nodes.at(-1)?.node], [1, 'pause'])
  await assert.rejects(
    putFlow(s.ctx, projectKey, { ...LOOP, start: 'nowhere' }),
    failsWith('DR101', { path: '/start' }),
  )
})

test('a flow run of another tenant is not found', async () => {
  const s = await setup()
  await putFlow(s.ctx, projectKey, LOOP)
  const run = await startFlowRun(s.ctx, projectKey, 'loop', { task: 'P4-T16', input: INPUT })
  const other = await setup()
  await assert.rejects(other.show(run.id), failsWith('DR201', { kind: 'flow run' }))
  await assert.rejects(cancelFlowRun(other.ctx, projectKey, run.id), failsWith('DR201', { kind: 'flow run' }))
})

test('a park node with ask resumes with a checked answer that the next node reads', async () => {
  const s = await setup()
  const ASK: AskSchema = {
    type: 'object',
    properties: { action: { type: 'string', enum: ['retry', 'drop'] }, note: { type: 'string', maxLength: 20 } },
    required: ['action'],
  }
  const doc: FlowDocument = {
    key: 'ask',
    start: 'build',
    nodes: {
      build: {
        kind: 'job',
        job_type: 'check',
        cwd: 'C:\\src',
        max_visits: 2,
        next: { done: 'finish', failed: 'decide' },
      },
      decide: { kind: 'park', reason: 'build red', ask: ASK, next: { resumed: 'route' } },
      route: {
        kind: 'branch',
        cases: [{ field: 'data.action', equals: 'retry', label: 'retry' }],
        next: { retry: 'build', default: 'finish' },
      },
      finish: { kind: 'finish' },
    },
  }
  await putFlow(s.ctx, projectKey, doc)
  const started = await startFlowRun(s.ctx, projectKey, 'ask', { task: 'P4-T16' })
  await s.end(s.waitingRun(started), 1)
  let view = await s.show(started.id)
  assert.deepEqual([view.state, view.reason], ['parked', 'build red'])
  assert.deepEqual(view.nodes.at(-1)?.data, { reason: 'build red', ask_schema: ASK })

  const resume = (answer: Record<string, unknown>, ctx = s.ctx) =>
    resumeFlowRun(ctx, projectKey, started.id, { answer })
  await assert.rejects(resume({}), failsWith('DR101', { path: '/answer/action' }))
  await assert.rejects(resume({ action: 'later' }), failsWith('DR101', { path: '/answer/action' }))
  await assert.rejects(resume({ action: 'retry', typo: 1 }), failsWith('DR101', { path: '/answer/typo' }))
  const agent: Ctx = { ...s.ctx, actor: { id: s.tenant.agent.id, kind: 'agent' } }
  await assert.rejects(resume({ action: 'retry' }, agent), failsWith('DR453'))

  view = await resume({ action: 'retry', note: 'flaky' })
  assert.equal(view.state, 'running')
  assert.deepEqual(view.nodes.at(-3)?.data, {
    reason: 'build red',
    ask_schema: ASK,
    answer: { action: 'retry', note: 'flaky' },
  })
  assert.deepEqual(trail(view), ['build#1:failed', 'decide#1:parked', 'route#1:retry', 'build#2:open'])
  // Running again: nothing to resume.
  await assert.rejects(resume({ action: 'drop' }), failsWith('DR203', { state: 'running' }))
  await s.end(s.waitingRun(view), 0)
  view = await s.show(view.id)
  assert.equal(view.state, 'done')
  const kinds = await s.t.admin
    .selectFrom('plan_events')
    .select('kind')
    .where('tenant_id', '=', s.tenant.tenantId)
    .where('kind', 'like', 'flow_run_%')
    .orderBy('id')
    .execute()
  assert.deepEqual(
    kinds.map((k) => k.kind),
    ['flow_run_start', 'flow_run_end', 'flow_run_resume', 'flow_run_end'],
  )
})

test('a run parked by max_visits, by a park without a resume edge, or not parked has nowhere to resume', async () => {
  const s = await setup()
  await putFlow(s.ctx, projectKey, LOOP)
  const looped = await startFlowRun(s.ctx, projectKey, 'loop', { task: 'P4-T16', input: INPUT })
  for (let build = 1; build <= 3; build++) {
    await s.end(s.waitingRun(await s.show(looped.id)), 1)
    await s.wake()
  }
  assert.equal((await s.show(looped.id)).reason, 'node build reached max_visits 3')
  await assert.rejects(resumeFlowRun(s.ctx, projectKey, looped.id, {}), failsWith('DR203', { state: 'parked' }))

  // LOOP's `stop` parks without a next edge: a green build whose exit code is not 0 cannot happen, so use a flow
  // that reaches it directly.
  await putFlow(s.ctx, projectKey, { key: 'stop', start: 'stop', nodes: { stop: { kind: 'park', reason: 'no' } } })
  const stopped = await startFlowRun(s.ctx, projectKey, 'stop', { task: 'P4-T16' })
  assert.equal(stopped.state, 'parked')
  await assert.rejects(resumeFlowRun(s.ctx, projectKey, stopped.id, {}), failsWith('DR203', { state: 'parked' }))

  await putFlow(s.ctx, projectKey, { key: 'done', start: 'end', nodes: { end: { kind: 'finish' } } })
  const done = await startFlowRun(s.ctx, projectKey, 'done', { task: 'P4-T16' })
  assert.equal(done.state, 'done')
  await assert.rejects(resumeFlowRun(s.ctx, projectKey, done.id, {}), failsWith('DR203', { state: 'done' }))
})

// Why: a parked run nobody can dismiss stays in the parked list for good (F-0031: four stale pr-round runs), and a
// cancel that left it resumable would let a later resume act on work a person dropped.
test('a human cancels a parked run with a reason; it leaves the parked list and no longer resumes', async () => {
  const s = await setup()
  const doc: FlowDocument = {
    key: 'held',
    start: 'hold',
    nodes: { hold: { kind: 'park', reason: 'needs a person', next: { resumed: 'end' } }, end: { kind: 'finish' } },
  }
  await putFlow(s.ctx, projectKey, doc)
  const parked = await startFlowRun(s.ctx, projectKey, 'held', { task: 'P4-T16' })
  assert.equal(parked.state, 'parked')

  const agent: Ctx = { ...s.ctx, actor: { id: s.tenant.agent.id, kind: 'agent' } }
  const reason = 'stale: the pull request was merged'
  await assert.rejects(cancelFlowRun(agent, projectKey, parked.id, { reason }), failsWith('DR453'))
  await assert.rejects(cancelFlowRun(s.ctx, projectKey, parked.id), failsWith('DR101', { path: '/reason' }))
  assert.equal((await s.show(parked.id)).state, 'parked')

  const { view, liveRuns } = await cancelFlowRun(s.ctx, projectKey, parked.id, { reason })
  assert.deepEqual([view.state, view.reason, liveRuns], ['cancelled', reason, []])
  assert.deepEqual(await listFlowRuns(s.ctx, projectKey, { state: 'parked' }), [])
  await assert.rejects(resumeFlowRun(s.ctx, projectKey, parked.id, {}), failsWith('DR203', { state: 'cancelled' }))
  const end = await s.t.admin
    .selectFrom('plan_events')
    .select(['actor_id', 'reason', 'data'])
    .where('tenant_id', '=', s.tenant.tenantId)
    .where('kind', '=', 'flow_run_end')
    .orderBy('id', 'desc')
    .executeTakeFirstOrThrow()
  assert.deepEqual(end, {
    actor_id: s.tenant.human.id,
    reason,
    data: { flow: 'held', run: parked.id, state: 'cancelled' },
  })
  // Cancelling again answers the run as it is.
  assert.equal((await cancelFlowRun(s.ctx, projectKey, parked.id)).view.reason, reason)
})

// work then ship, each a job; a red ship has no edge, so it parks the run.
const SHIP = (version: string): FlowDocument => ({
  key: 'ship',
  start: 'work',
  nodes: {
    work: { kind: 'job', job_type: 'check', cwd: 'C:src', args: ['work'], next: { done: 'ship' } },
    ship: {
      kind: 'job',
      job_type: 'check',
      cwd: 'C:src',
      args: ['ship', version],
      max_visits: 1,
      next: { done: 'end' },
    },
    end: { kind: 'finish' },
  },
})

test('a failed ship node reruns on the version the run started on, without repeating the work node', async () => {
  const s = await setup()
  await putFlow(s.ctx, projectKey, SHIP('v1'))
  let view = await startFlowRun(s.ctx, projectKey, 'ship', { task: 'P4-T16' })
  await s.end(s.waitingRun(view), 0)
  view = await s.show(view.id)
  await s.end(s.waitingRun(view), 1)
  view = await s.show(view.id)
  assert.deepEqual([view.state, view.reason], ['parked', 'node ship has no edge for outcome failed'])
  const work = view.nodes[0]
  // A later version is not what the run reruns on.
  await putFlow(s.ctx, projectKey, SHIP('v2'))

  const rerun = (from: string, ctx = s.ctx) => rerunFlowRun(ctx, projectKey, view.id, { from, reason: 'ship flaked' })
  await assert.rejects(rerun('nowhere'), failsWith('DR101', { path: '/from' }))
  await assert.rejects(rerun('end'), failsWith('DR318', { node: 'end', reason: 'the run never reached it' }))
  const agent: Ctx = { ...s.ctx, actor: { id: s.tenant.agent.id, kind: 'agent' } }
  await assert.rejects(rerun('ship', agent), failsWith('DR453'))

  view = await rerun('ship')
  assert.deepEqual([view.state, view.version, view.reruns], ['running', 1, 1])
  // ship's max_visits 1 counts this rerun's visits only.
  assert.deepEqual(trail(view), ['work#1:done', 'ship#1:failed', 'ship#2:open'])
  assert.deepEqual(
    view.nodes.map((n) => n.rerun),
    [0, 0, 1],
  )
  await assert.rejects(
    rerun('ship'),
    failsWith('DR318', { reason: 'it is running; only a parked or cancelled run reruns' }),
  )
  await s.end(s.waitingRun(view), 0)
  view = await s.show(view.id)
  assert.equal(view.state, 'done')
  assert.deepEqual(trail(view), ['work#1:done', 'ship#1:failed', 'ship#2:done', 'end#1:done'])

  const jobs = await s.t.admin
    .selectFrom('jobs')
    .select('args')
    .where('tenant_id', '=', s.tenant.tenantId)
    .orderBy('created_at')
    .execute()
  assert.deepEqual(
    jobs.map((j) => j.args),
    [['work'], ['ship', 'v1'], ['ship', 'v1']],
  )
  // The rerun ship was entered with the work node's recorded result.
  const prev = await s.t.admin
    .selectFrom('flow_node_runs as n')
    .innerJoin('flow_node_runs as p', 'p.id', 'n.prev_id')
    .select('p.data')
    .where('n.flow_run_id', '=', view.id)
    .where('n.node', '=', 'ship')
    .where('n.visit', '=', 2)
    .executeTakeFirstOrThrow()
  assert.deepEqual(prev.data, work.data)
  const events = await s.t.admin
    .selectFrom('plan_events')
    .select(['kind', 'reason', 'data'])
    .where('tenant_id', '=', s.tenant.tenantId)
    .where('kind', '=', 'flow_run_rerun')
    .execute()
  assert.deepEqual(events, [
    {
      kind: 'flow_run_rerun',
      reason: 'ship flaked',
      data: { flow: 'ship', version: 1, run: view.id, node: 'ship', rerun: 1 },
    },
  ])
})

// The run of the latest visit of job node `node`.
const runOf = (view: FlowRunView, node: string) => view.nodes.findLast((n) => n.node === node)?.run?.id as string

test('a race between a wait and a timeout takes whichever ends first and cancels the other', async () => {
  const s = await setup()
  await putFlow(s.ctx, projectKey, {
    key: 'race',
    start: 'r',
    nodes: {
      r: { kind: 'race', branches: { event: 'ev', timeout: 'to' }, next: { event: 'end', timeout: 'late' } },
      ev: { kind: 'wait', duration_s: 60, next: { done: 'r' } },
      to: { kind: 'wait', duration_s: 600, next: { done: 'r' } },
      late: { kind: 'park', reason: 'timed out' },
      end: { kind: 'finish' },
    },
  })
  let view = await startFlowRun(s.ctx, projectKey, 'race', { task: 'P4-T16' })
  assert.deepEqual(trail(view), ['r#1:open', 'ev#1:open', 'to#1:open'])
  assert.deepEqual(
    view.nodes.map((n) => n.branch),
    [null, 'event', 'timeout'],
  )
  assert.ok((await s.wake()) >= 1)
  view = await s.show(view.id)
  assert.equal(view.state, 'done')
  assert.deepEqual(trail(view), ['r#1:event', 'ev#1:done', 'to#1:cancelled', 'end#1:done'])
  assert.deepEqual(view.nodes[0].data, { outcome: 'done' })
  // The dropped timeout never fires.
  await wakeDueFlowWaits(s.t.db, new Date(Date.now() + 601_000), log)
  assert.deepEqual(trail(await s.show(view.id)), ['r#1:event', 'ev#1:done', 'to#1:cancelled', 'end#1:done'])
})

test('a race between a job and a timeout: the job winning drops the wait, the wait winning stops the job', async () => {
  const s = await setup()
  await putFlow(s.ctx, projectKey, {
    key: 'deadline',
    start: 'r',
    nodes: {
      r: { kind: 'race', branches: { work: 'build', timeout: 'to' }, next: { work: 'end', timeout: 'late' } },
      build: { kind: 'job', job_type: 'check', cwd: 'C:src', next: { default: 'r' } },
      to: { kind: 'wait', duration_s: 60, next: { done: 'r' } },
      late: { kind: 'park', reason: 'too slow' },
      end: { kind: 'finish' },
    },
  })
  const fast = await startFlowRun(s.ctx, projectKey, 'deadline', { task: 'P4-T16' })
  await s.end(runOf(fast, 'build'), 0)
  let view = await s.show(fast.id)
  assert.deepEqual(trail(view), ['r#1:work', 'to#1:cancelled', 'build#1:done', 'end#1:done'])
  assert.deepEqual(view.nodes[0].data, {
    run: runOf(fast, 'build'),
    exit_code: 0,
    failure_class: null,
    outcome: 'done',
  })

  const slow = await startFlowRun(s.ctx, projectKey, 'deadline', { task: 'P4-T16' })
  await s.wake()
  view = await s.show(slow.id)
  assert.deepEqual([view.state, view.reason], ['parked', 'too slow'])
  assert.deepEqual(trail(view), ['r#1:timeout', 'to#1:done', 'build#1:cancelled', 'late#1:parked'])
  assert.deepEqual(view.nodes[2].data, { stop: 'pending' })
  // The scheduler's tick stops the cancelled job's run: still queued here, so at once.
  await stopCancelledFlowJobs(s.t.db, new Sessions(), log)
  view = await s.show(slow.id)
  assert.deepEqual(view.nodes[2].data, { stop: 'sent' })
  assert.equal(view.nodes[2].run?.state, 'stopped')
})

test('a join waits for every branch; a branch that parks cancels the others; a rerun reopens the join', async () => {
  const s = await setup()
  await putFlow(s.ctx, projectKey, {
    key: 'join',
    start: 'j',
    nodes: {
      j: { kind: 'join', branches: { a: 'ja', b: 'jb' }, next: { done: 'end' } },
      ja: { kind: 'job', job_type: 'check', cwd: 'C:a', next: { done: 'j' } },
      jb: { kind: 'job', job_type: 'check', cwd: 'C:\b', next: { done: 'j', failed: 'j' } },
      end: { kind: 'finish' },
    },
  })
  const both = await startFlowRun(s.ctx, projectKey, 'join', { task: 'P4-T16' })
  await s.end(runOf(both, 'ja'), 0)
  let view = await s.show(both.id)
  assert.deepEqual([view.state, view.nodes[0].data], ['running', { a: 'done' }])
  await s.end(runOf(both, 'jb'), 1)
  view = await s.show(both.id)
  assert.deepEqual(trail(view), ['j#1:done', 'ja#1:done', 'jb#1:failed', 'end#1:done'])
  assert.deepEqual(view.nodes[0].data, { a: 'done', b: 'failed' })

  // ja has no edge for failed: the run parks and jb's job is cancelled, to be stopped.
  const red = await startFlowRun(s.ctx, projectKey, 'join', { task: 'P4-T16' })
  await s.end(runOf(red, 'ja'), 1)
  view = await s.show(red.id)
  assert.deepEqual([view.state, view.reason], ['parked', 'node ja has no edge for outcome failed'])
  assert.deepEqual(trail(view), ['j#1:cancelled', 'ja#1:failed', 'jb#1:cancelled'])
  assert.deepEqual(view.nodes[2].data, { stop: 'pending' })

  await assert.rejects(
    rerunFlowRun(s.ctx, projectKey, red.id, { from: 'ja' }),
    failsWith('DR318', { reason: 'it is inside branch a of j; rerun from j' }),
  )
  view = await rerunFlowRun(s.ctx, projectKey, red.id, { from: 'j' })
  assert.deepEqual(trail(view).slice(3), ['j#2:open', 'ja#2:open', 'jb#2:open'])
  // A cancel stops every branch's job.
  const { liveRuns } = await cancelFlowRun(s.ctx, projectKey, red.id)
  assert.deepEqual(liveRuns.sort(), [runOf(view, 'ja'), runOf(view, 'jb')].sort())
})

// task-to-pr's shape (P4-T10) over synthetic agent job types: each run reports its result as /work and /ship do.
const TO_PR: FlowDocument = {
  key: 'to-pr',
  start: 'implement',
  nodes: {
    implement: {
      kind: 'job',
      job_type: 'work',
      cwd: 'C:\\main',
      input: { tag: '{{input.tag}}' },
      next: { handoff: 'ship' },
    },
    ship: {
      kind: 'job',
      job_type: 'ship',
      cwd: 'C:\\main',
      input: { tag: '{{input.tag}}' },
      next: { pr_opened: 'watch' },
    },
    watch: {
      kind: 'pull_request',
      provider: 'github',
      repo: '{{input.repo}}',
      number: '{{data.pr}}',
      flow: 'watch-pr',
      next: { started: 'finish', running: 'finish' },
    },
    finish: { kind: 'finish' },
  },
}

const agentType = (key: string, done: string[]) => ({
  key,
  command: { program: 'claude', args: [] },
  agent: {
    runtime: 'claude-code',
    prompt: '/x {{input.tag}}',
    result: { kind: 'reported' as const, done, park: ['aborted'] },
  },
})

async function toPrSetup() {
  const s = await setup()
  await putJobType(s.ctx, projectKey, agentType('work', ['handoff']))
  await putJobType(s.ctx, projectKey, agentType('ship', ['pr_opened']))
  // What the watch node starts for the pull request: held open, so its input and source key can be read.
  await putFlow(s.ctx, projectKey, {
    key: 'watch-pr',
    start: 'hold',
    nodes: { hold: { kind: 'wait', duration_s: 3600, next: { done: 'end' } }, end: { kind: 'finish' } },
  })
  await putFlow(s.ctx, projectKey, TO_PR)
  // Ends run `runId` with exit 0 after it reported `label` with `data`, as `devrounds run result` stores it.
  const report = async (runId: string, label: string, data: object) => {
    await s.t.admin
      .insertInto('run_results')
      .values({ tenant_id: s.tenant.tenantId, run_id: runId, label, data: JSON.stringify(data) })
      .execute()
    await s.end(runId, 0)
  }
  return { ...s, report }
}

test('task-to-pr: reported labels drive the edges, the worktree becomes a checkout, the PR is linked and watched', async () => {
  const s = await toPrSetup()
  let view = await startFlowRun(s.ctx, projectKey, 'to-pr', {
    task: 'P4-T16',
    input: { tag: 'FLOWS-1', repo: 'acme/app' },
  })
  const work = s.waitingRun(view)
  const job = await s.t.admin
    .selectFrom('runs as r')
    .innerJoin('jobs as j', 'j.id', 'r.job_id')
    .select(['j.input', 'j.cwd'])
    .where('r.id', '=', work)
    .executeTakeFirstOrThrow()
  assert.deepEqual(job, { input: { tag: 'FLOWS-1' }, cwd: 'C:\\main' })

  await s.report(work, 'handoff', { tag: 'FLOWS-1', branch: 'ganim/fix-it', worktree: 'C:\\main\\WorkTree\\fix-it' })
  view = await s.show(view.id)
  assert.deepEqual(view.nodes[0].data, {
    tag: 'FLOWS-1',
    branch: 'ganim/fix-it',
    worktree: 'C:\\main\\WorkTree\\fix-it',
    run: work,
    exit_code: 0,
    failure_class: null,
    result: 'handoff',
  })
  const checkouts = await s.t.admin
    .selectFrom('checkouts as c')
    .innerJoin('tasks as t', 't.id', 'c.task_id')
    .innerJoin('runs as r', 'r.id', 'c.run_id')
    .select(['t.key', 'c.path', 'c.path_key', 'c.branch', 'c.state'])
    .select((eb) => eb('c.machine_id', '=', eb.ref('r.machine_id')).as('same_machine'))
    .where('c.tenant_id', '=', s.tenant.tenantId)
    .execute()
  assert.deepEqual(checkouts, [
    {
      key: 'P4-T16',
      path: 'C:\\main\\WorkTree\\fix-it',
      path_key: 'c:/main/worktree/fix-it',
      branch: 'ganim/fix-it',
      state: 'live',
      same_machine: true,
    },
  ])

  await s.report(s.waitingRun(view), 'pr_opened', { tag: 'FLOWS-1', pr: 42, url: 'https://example.test/pull/42' })
  view = await s.show(view.id)
  assert.equal(view.state, 'done')
  assert.deepEqual(trail(view), ['implement#1:handoff', 'ship#1:pr_opened', 'watch#1:started', 'finish#1:done'])
  const pr = await s.t.admin
    .selectFrom('pull_requests as p')
    .innerJoin('tasks as t', 't.id', 'p.task_id')
    .select(['p.provider', 'p.repo', 'p.number', 'p.state', 't.key'])
    .where('p.tenant_id', '=', s.tenant.tenantId)
    .execute()
  assert.deepEqual(pr, [{ provider: 'github', repo: 'acme/app', number: 42, state: 'open', key: 'P4-T16' }])
  const watched = await s.show(view.nodes[2].data.flow_run as string)
  assert.equal(watched.flow, 'watch-pr')
  assert.equal(watched.sourceKey, 'github:acme/app#42')
  assert.equal(watched.task, 'P4-T16')
  assert.equal(watched.input.number, '42')
  assert.equal(watched.input.subject, 'github:acme/app#42')
  assert.equal(watched.input.state, 'open')
})

test('task-to-pr: an aborted /work parks at its label, and a PR number that is not one parks the watch', async () => {
  const s = await toPrSetup()
  const aborted = await startFlowRun(s.ctx, projectKey, 'to-pr', {
    task: 'P4-T16',
    input: { tag: 'FLOWS-2', repo: 'acme/app' },
  })
  await s.report(s.waitingRun(aborted), 'aborted', { tag: 'FLOWS-2', reason: 'no plan' })
  const parked = await s.show(aborted.id)
  assert.deepEqual([parked.state, parked.reason], ['parked', 'node implement has no edge for outcome aborted'])

  let view = await startFlowRun(s.ctx, projectKey, 'to-pr', {
    task: 'P4-T16',
    input: { tag: 'FLOWS-3', repo: 'acme/app' },
  })
  await s.report(s.waitingRun(view), 'handoff', { tag: 'FLOWS-3' })
  view = await s.show(view.id)
  await s.report(s.waitingRun(view), 'pr_opened', { tag: 'FLOWS-3', url: 'https://example.test/pull/' })
  view = await s.show(view.id)
  assert.deepEqual([view.state, view.reason], ['parked', 'node watch: pull request number "" is not a number'])
})

// pr-round's cleanup (P4-T17): the checkout of the PR's branch, removed by a job on its machine once no run works in it.
const CLEAN: FlowDocument = {
  key: 'clean',
  start: 'clean',
  nodes: {
    clean: {
      kind: 'cleanup',
      job_type: 'remove',
      cwd: 'C:\\main',
      branch: '{{input.head_ref}}',
      max_visits: 3,
      next: { done: 'clean', none: 'finish', busy: 'busy' },
    },
    busy: { kind: 'park', reason: 'a run works in the checkout' },
    finish: { kind: 'finish' },
  },
}

test('cleanup: a checkout a run still works in is busy; otherwise a job on its machine removes it, then none is left', async () => {
  const s = await toPrSetup()
  await putJobType(s.ctx, projectKey, { key: 'remove', command: { program: 'bash', args: [] }, args_from_job: true })
  await putFlow(s.ctx, projectKey, CLEAN)
  await putFlow(s.ctx, projectKey, LOOP)
  const toPr = await startFlowRun(s.ctx, projectKey, 'to-pr', {
    task: 'P4-T16',
    input: { tag: 'FLOWS-4', repo: 'a/b' },
  })
  await s.report(s.waitingRun(toPr), 'handoff', { branch: 'ganim/fix-it', worktree: 'C:\\main\\WorkTree\\fix-it\\' })
  // A queued job in a directory under the checkout, written another way.
  const inside = await startFlowRun(s.ctx, projectKey, 'loop', {
    task: 'P4-T16',
    input: { repo: 'c:/Main/worktree/fix-it/web', tag: 'FLOWS-4' },
  })
  const input = { head_ref: 'ganim/fix-it' }
  const busy = await startFlowRun(s.ctx, projectKey, 'clean', { task: 'P4-T16', input })
  assert.deepEqual([busy.state, trail(busy)], ['parked', ['clean#1:busy', 'busy#1:parked']])

  await s.end(s.waitingRun(inside), 0)
  // Another branch's checkout of the task is not this cleanup's.
  const other = await startFlowRun(s.ctx, projectKey, 'clean', { task: 'P4-T16', input: { head_ref: 'other' } })
  assert.deepEqual(trail(other), ['clean#1:none', 'finish#1:done'])

  let view = await startFlowRun(s.ctx, projectKey, 'clean', { task: 'P4-T16', input })
  const removal = view.nodes.at(-1)?.run?.id as string
  const job = await s.t.admin
    .selectFrom('runs as r')
    .innerJoin('jobs as j', 'j.id', 'r.job_id')
    .innerJoin('machines as m', 'm.id', 'j.machine_id')
    .select(['j.cwd', 'j.args', 'm.name'])
    .where('r.id', '=', removal)
    .executeTakeFirstOrThrow()
  assert.deepEqual(job, { cwd: 'C:\\main', args: ['C:\\main\\WorkTree\\fix-it\\', 'ganim/fix-it'], name: 'build-01' })
  await s.end(removal, 0)
  view = await s.show(view.id)
  assert.deepEqual([view.state, trail(view)], ['done', ['clean#1:done', 'clean#2:none', 'finish#1:done']])
  const states = await s.t.admin
    .selectFrom('checkouts')
    .select('state')
    .where('tenant_id', '=', s.tenant.tenantId)
    .execute()
  assert.deepEqual(states, [{ state: 'removed' }])

  // The run that found it busy reruns from its cleanup node, which now finds nothing left to remove.
  view = await rerunFlowRun(s.ctx, projectKey, busy.id, { from: 'clean' })
  assert.deepEqual(
    [view.state, trail(view)],
    ['done', ['clean#1:busy', 'busy#1:parked', 'clean#2:none', 'finish#1:done']],
  )
})

// Why (F-0066): an approval holds a live run on a person; a wrong answer path (an agent approving, an answer after the
// deadline racing the timeout) would ship work nobody approved, and nothing else would say so.
test('approval: a person approves or rejects before the deadline; past it the tick leaves with timeout', async () => {
  const s = await setup()
  await putFlow(s.ctx, projectKey, {
    key: 'approve',
    start: 'ask',
    nodes: {
      ask: {
        kind: 'approval',
        prompt: 'ship {{input.tag}}?',
        deadline_s: 60,
        next: { done: 'end', rejected: 'no', timeout: 'late' },
      },
      end: { kind: 'finish' },
      no: { kind: 'park', reason: 'rejected' },
      late: { kind: 'park', reason: 'nobody answered' },
    },
  })
  const start = () => startFlowRun(s.ctx, projectKey, 'approve', { task: 'P4-T16', input: { tag: 'FLOWS-1' } })
  const yes = await start()
  assert.deepEqual([yes.state, trail(yes)], ['running', ['ask#1:open']])
  const agent: Ctx = { ...s.ctx, actor: { id: s.tenant.agent.id, kind: 'agent' } }
  await assert.rejects(signalFlowRun(agent, projectKey, yes.id, 'approve'), failsWith('DR453'))
  let view = await signalFlowRun(s.ctx, projectKey, yes.id, 'approve', { reason: 'looks right' })
  assert.deepEqual([view.state, trail(view)], ['done', ['ask#1:done', 'end#1:done']])
  assert.deepEqual(view.nodes[0].data, {
    prompt: 'ship FLOWS-1?',
    signal: 'approve',
    actor: s.tenant.human.id,
    reason: 'looks right',
  })
  await assert.rejects(signalFlowRun(s.ctx, projectKey, yes.id, 'reject'), failsWith('DR319'))

  const no = await start()
  view = await signalFlowRun(s.ctx, projectKey, no.id, 'reject')
  assert.deepEqual([view.state, trail(view)], ['parked', ['ask#1:rejected', 'no#1:parked']])

  const late = await start()
  await s.wake()
  view = await s.show(late.id)
  assert.deepEqual(
    [view.state, view.reason, trail(view)],
    ['parked', 'nobody answered', ['ask#1:timeout', 'late#1:parked']],
  )
  await s.t.admin
    .updateTable('flow_node_runs')
    .set({ wake_at: sql<Date>`now() - interval '1 second'` })
    .where('flow_run_id', '=', (await start()).id)
    .execute()
  const overdue = (await listFlowRuns(s.ctx, projectKey, { flow: 'approve', state: 'running' }))[0]
  await assert.rejects(signalFlowRun(s.ctx, projectKey, overdue.id, 'approve'), failsWith('DR319'))
})

// Why (F-0066): a map fans a batch out to child runs; starting more than `concurrency` at once, or leaving before every
// child ended, would overload the queues or move the parent on unfinished work, silently.
test('map: children start up to concurrency as others end; the map leaves red when one is not done', async () => {
  const s = await setup()
  await putFlow(s.ctx, projectKey, {
    key: 'child',
    start: 'build',
    nodes: {
      build: { kind: 'job', job_type: 'check', cwd: 'C:{{input.item}}', next: { done: 'end', failed: 'stop' } },
      end: { kind: 'finish' },
      stop: { kind: 'park', reason: 'red' },
    },
  })
  await putFlow(s.ctx, projectKey, {
    key: 'batch',
    start: 'each',
    nodes: {
      each: {
        kind: 'map',
        items: '{{input.items}}',
        flow: 'child',
        input: { item: '{{item}}-{{index}}' },
        concurrency: 1,
        deadline_s: 600,
        next: { done: 'end', red: 'stop', timeout: 'stop' },
      },
      end: { kind: 'finish' },
      stop: { kind: 'park', reason: 'some child failed' },
    },
  })
  const parent = await startFlowRun(s.ctx, projectKey, 'batch', { task: 'P4-T16', input: { items: 'a\nb' } })
  const children = () => listFlowRuns(s.ctx, projectKey, { flow: 'child' })
  let kids = await children()
  assert.deepEqual(
    kids.map((k) => k.state),
    ['running'],
  )
  await s.end(s.waitingRun(await s.show(kids[0].id)), 0)
  await pollMaps(s.t.db, log)
  kids = await children()
  assert.deepEqual(
    kids.map((k) => [k.state, k.sourceKey?.endsWith(':1')]),
    [
      ['running', true],
      ['done', false],
    ],
  )
  const second = await s.show(kids[0].id)
  assert.equal(second.input.item, 'b-1')
  await s.end(s.waitingRun(second), 1)
  await pollMaps(s.t.db, log)
  const view = await s.show(parent.id)
  assert.deepEqual([view.state, trail(view)], ['parked', ['each#1:red', 'stop#1:parked']])
  assert.deepEqual(
    (view.nodes[0].data.children as { state: string }[]).map((c) => c.state),
    ['done', 'parked'],
  )
})

// Why (F-0067): the flow's input schema and dedup key are the only guard against a start with bad input or a second
// live run of the same thing; both are refused at start, before any node runs.
test('a start is refused by the input schema and by a live run holding the same dedup key', async () => {
  const s = await setup()
  await putFlow(s.ctx, projectKey, {
    key: 'deduped',
    start: 'hold',
    dedup: 'tag:{{input.tag}}',
    input: {
      type: 'object',
      properties: { tag: { type: 'string', pattern: '^[A-Z]+-[0-9]+$' } },
      required: ['tag'],
      additionalProperties: false,
    },
    nodes: { hold: { kind: 'wait', duration_s: 60, next: { done: 'end' } }, end: { kind: 'finish' } },
  })
  const start = (input: Record<string, string>) => startFlowRun(s.ctx, projectKey, 'deduped', { task: 'P4-T16', input })
  await assert.rejects(start({}), failsWith('DR101', { path: '/input/tag' }))
  await assert.rejects(start({ tag: 'nope' }), failsWith('DR101', { path: '/input/tag' }))
  await assert.rejects(start({ tag: 'FLOWS-1', other: 'x' }), failsWith('DR101', { path: '/input/other' }))
  const first = await start({ tag: 'FLOWS-1' })
  await assert.rejects(start({ tag: 'FLOWS-1' }), failsWith('DR314', { run: first.id, source: 'tag:FLOWS-1' }))
  assert.equal((await start({ tag: 'FLOWS-2' })).state, 'running')
  await cancelFlowRun(s.ctx, projectKey, first.id)
  assert.equal((await start({ tag: 'FLOWS-1' })).state, 'running')
})

// Why (F-0066): an action calls a hub tool outside any transaction; a tool that is gone must park the run with the
// reason, not leave it running forever or call twice.
test('action: a tool no provider serves parks the run with the reason', async () => {
  const s = await setup()
  await putFlow(s.ctx, projectKey, {
    key: 'act',
    start: 'say',
    nodes: {
      say: { kind: 'action', action: 'nothing_here', with: { text: '{{input.tag}}' }, next: { done: 'end' } },
      end: { kind: 'finish' },
    },
  })
  const run = await startFlowRun(s.ctx, projectKey, 'act', { task: 'P4-T16', input: { tag: 'FLOWS-1' } })
  assert.deepEqual(run.nodes[0].data, { action: 'nothing_here', args: { text: 'FLOWS-1' }, state: 'due' })
  await wakeDueFlowWaits(s.t.db, new Date(Date.now() + 1000), log)
  const view = await s.show(run.id)
  assert.deepEqual([view.state, trail(view)], ['parked', ['say#1:failed']])
  assert.match(view.reason ?? '', /^node say: .*nothing_here/)
})
