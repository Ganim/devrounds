import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { before, test } from 'node:test'
import { sql } from 'kysely'
import { ingest } from '../engines/webhooks/intake.ts'
import { linkRepo } from '../engines/webhooks/service.ts'
import { DevRoundsError } from '../errors/error.ts'
import type { RunEvent } from '../executor/protocol.ts'
import { parseFlowFile } from '../flows/document.ts'
import { type FlowRunView, flowRunView, putFlow } from '../flows/service.ts'
import { readJobTypeFile } from '../job-types/file.ts'
import { putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { githubWebhooks } from '../providers/github/webhooks.ts'
import { putQueue } from '../queues/service.ts'
import { applyRunEvent } from '../runs/record.ts'
import { fireDueSchedules, putSchedule } from '../scheduler/schedules.ts'
import { withTenant } from '../tenancy/scope.ts'
import { type IsolatedTestDb, isolatedTestDb, type TestTenant } from '../test-support/db.ts'
import { heldClasses, type PatrolDocument, parsePatrolFile } from './document.ts'
import { armPatrol, getPatrol, listPatrols, putPatrol, runPatrol } from './service.ts'

// Why: a patrol acts on its own every day. A missed slot fired twice, a regression opened twice, a level that lets an
// observe patrol dispatch fixes, or one tenant's comments read by another would each go unnoticed until the damage is
// done. These drive the shipped fixtures (roadmap/fixtures/patrols, flows and job types) with faked agent runs, faked
// GitHub deliveries and seeded run history; nothing reaches a real agent, code host or measurement.

// fireDueSchedules reads every tenant, so this file has a database of its own (see scheduler/schedules.test.ts).
let t: IsolatedTestDb

before(async () => {
  t = await isolatedTestDb('patrols')
  // Schedules left by an earlier run of this file come due again and would be counted in the fires asserted below.
  await t.admin.updateTable('schedules').set({ enabled: false }).execute()
})

const FIXTURES = new URL('../../../roadmap/fixtures/', import.meta.url)
const fixture = (path: string) => readFile(new URL(path, FIXTURES), 'utf8')
const patrolFixture = async (name: string): Promise<PatrolDocument> =>
  parsePatrolFile(await fixture(`patrols/${name}.yaml`))
const log = { warn() {}, error() {} }
const DAY_MS = 24 * 3600 * 1000
const STEP_KEY = 'improvement:step:devrounds-test:run'

// Local noon `daysAgo` days before today, in UTC (the tenants here are set to UTC).
const noon = (daysAgo: number) => {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo, 12))
}
const yesterday = () => noon(1).toISOString().slice(0, 10)

async function tenantWith(projectKey: string): Promise<{ tenant: TestTenant; ctx: Ctx }> {
  const tenant = await t.newTenant()
  await t.admin.updateTable('tenants').set({ timezone: 'UTC' }).where('id', '=', tenant.tenantId).execute()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: projectKey, name: projectKey })
  await putQueue(ctx, projectKey, { key: 'agents' })
  await putFlow(ctx, projectKey, parseFlowFile(await fixture('flows/patrol.yaml')))
  return { tenant, ctx }
}

// Project devrounds with the correction loop and its job types, and a way to seed devrounds-test run history.
async function metricsTenant() {
  const { tenant, ctx } = await tenantWith('devrounds')
  for (const jt of ['devrounds-fix', 'devrounds-revert']) {
    await putJobType(ctx, 'devrounds', readJobTypeFile(await fixture(`job-types/${jt}.yaml`)))
  }
  await putJobType(ctx, 'devrounds', { key: 'devrounds-test', command: { program: 'node', args: ['--test'] } })
  await putFlow(ctx, 'devrounds', parseFlowFile(await fixture('flows/revert.yaml')))
  await putFlow(ctx, 'devrounds', parseFlowFile(await fixture('flows/correction.yaml')))
  const queued = await enqueueRun(ctx, { projectKey: 'devrounds', jobTypeKey: 'devrounds-test', cwd: 'C:\\src\\dr' })
  const job = await t.admin
    .selectFrom('runs')
    .select(['job_id', 'job_type_id', 'project_id'])
    .where('id', '=', queued.id)
    .executeTakeFirstOrThrow()
  let attempt = 1
  // `n` finished devrounds-test runs of `runS` seconds ending at local noon `daysAgo` days ago.
  const history = async (n: number, runS: number, daysAgo: number) => {
    for (let i = 0; i < n; i++) {
      const finished = noon(daysAgo).getTime() + i * 60_000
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
  // Yesterday's runs took 90 s against 60 s on each of the 6 days before: step `run` of devrounds-test regressed.
  const regression = async () => {
    for (let d = 2; d <= 7; d++) await history(2, 60, d)
    await history(4, 90, 1)
  }
  return { tenant, ctx, regression }
}

const flowRunsOf = (tenantId: string, flow: string) =>
  t.admin
    .selectFrom('flow_runs as r')
    .innerJoin('tasks as k', 'k.id', 'r.task_id')
    .select(['r.id', 'k.key as task', 'r.input', 'r.state'])
    .where('r.tenant_id', '=', tenantId)
    .where('r.flow_key', '=', flow)
    .orderBy('r.started_at')
    .execute()

const findingsOf = (tenantId: string) =>
  t.admin
    .selectFrom('tasks')
    .select(['key', 'source_key', 'state'])
    .where('tenant_id', '=', tenantId)
    .where('key', 'like', 'F-%')
    .orderBy('key')
    .execute()

// Stores `document` and arms the version stored, as a person does after reading it (version and sha).
async function putAndArm(ctx: Ctx, projectKey: string, document: unknown, request?: string) {
  const stored = await putPatrol(ctx, projectKey, { document, ...(request && { request }) })
  return armPatrol(ctx, projectKey, stored.key, { version: stored.version, sha: stored.sha })
}

// The patrol node of a finished sweep.
async function sweep(ctx: Ctx, projectKey: string, flowRun: string) {
  const view: FlowRunView = await flowRunView(ctx, projectKey, flowRun)
  const node = view.nodes.find((n) => n.kind === 'patrol')
  assert.ok(node, `the sweep ran its patrol node: ${JSON.stringify(view.nodes)}`)
  return { state: view.state, outcome: node.outcome, data: node.data as Record<string, unknown> }
}

test('a flow schedule that missed its slots while the control plane was down fires once, never twice', async () => {
  const s = await metricsTenant()
  const armed = await putAndArm(s.ctx, 'devrounds', await patrolFixture('metrics'))
  assert.equal(armed.armedVersion, 1)
  assert.equal(armed.schedule?.key, 'patrol:metrics')
  // Down for three days: the 06:30 slot was missed three times.
  await t.admin
    .updateTable('schedules')
    .set({ next_due_at: new Date(Date.now() - 3 * DAY_MS) })
    .where('tenant_id', '=', s.tenant.tenantId)
    .execute()

  assert.equal(await fireDueSchedules(t.db, new Date(), log), 1)
  assert.equal(await fireDueSchedules(t.db, new Date(), log), 0)
  const runs = await flowRunsOf(s.tenant.tenantId, 'patrol')
  assert.equal(runs.length, 1)
  assert.deepEqual([runs[0].task, runs[0].state], [armed.task, 'done'])
  const view = await getPatrol(s.ctx, 'devrounds', 'metrics')
  assert.ok(view.schedule && view.schedule.nextDueAt.getTime() > Date.now(), 'the clock moved past now')
  assert.equal(view.sweeps.length, 1)
  assert.equal(view.sweeps[0].outcome, 'quiet')
})

test('a metrics regression opens one finding and starts its correction; the next sweep opens and dispatches nothing', async () => {
  const s = await metricsTenant()
  await s.regression()
  await putAndArm(s.ctx, 'devrounds', await patrolFixture('metrics'), 'fix what got worse')

  const first = await sweep(s.ctx, 'devrounds', (await runPatrol(s.ctx, 'devrounds', 'metrics')).flowRun)
  assert.equal(first.outcome, 'opened')
  assert.equal(first.data.day, yesterday())
  assert.deepEqual(first.data.opened, ['F-0001'])
  assert.deepEqual(await findingsOf(s.tenant.tenantId), [{ key: 'F-0001', source_key: STEP_KEY, state: 'todo' }])
  const corrections = await flowRunsOf(s.tenant.tenantId, 'correction')
  assert.equal(corrections.length, 1)
  assert.equal(corrections[0].task, 'F-0001')
  assert.equal(corrections[0].state, 'running')
  // Level fix: a person merges; every always-held class plus the patrol's own goes with the dispatch.
  const input = corrections[0].input as Record<string, string>
  assert.deepEqual([input.patrol, input.merge, input.holds], ['metrics', 'manual', 'authz,migrations,payments'])
  assert.equal(input.repo, 'Ganim/devrounds')

  // The patrol runs again the same day: the open finding answers, nothing new opens or starts.
  const second = await sweep(s.ctx, 'devrounds', (await runPatrol(s.ctx, 'devrounds', 'metrics')).flowRun)
  assert.equal(second.outcome, 'quiet')
  assert.deepEqual(second.data.seen, ['F-0001'])
  assert.deepEqual(second.data.dispatched, [])
  assert.equal((await findingsOf(s.tenant.tenantId)).length, 1)
  assert.equal((await flowRunsOf(s.tenant.tenantId, 'correction')).length, 1)
  const view = await getPatrol(s.ctx, 'devrounds', 'metrics')
  assert.deepEqual(
    view.findings.map((f) => f.task),
    ['F-0001'],
  )
  assert.equal(view.versions[0].request, 'fix what got worse')
})

const refusedWith = (code: string) => (err: unknown) => err instanceof DevRoundsError && err.code === code

test('the level gates what a sweep does, and only a person arms the exact version they read', async () => {
  const s = await metricsTenant()
  await s.regression()
  const doc = await patrolFixture('metrics')
  const agent: Ctx = { ...s.ctx, actor: { id: s.tenant.agent.id, kind: 'agent' } }

  // An agent stores a version (the patrol compiler does) but cannot arm it.
  const v1 = await putPatrol(agent, 'devrounds', { document: { ...doc, level: 'observe' } })
  await assert.rejects(armPatrol(agent, 'devrounds', 'metrics', { version: 1, sha: v1.sha }), refusedWith('DR453'))
  await assert.rejects(runPatrol(s.ctx, 'devrounds', 'metrics'), refusedWith('DR328'))

  // A version stored after the person read version 1 is not armed in its place, and version 1 is no longer armable;
  // a sha that is not the version's is refused too.
  const v2 = await putPatrol(agent, 'devrounds', { document: { ...doc, level: 'fix-and-merge' } })
  assert.equal(v2.version, 2)
  await assert.rejects(armPatrol(s.ctx, 'devrounds', 'metrics', { version: 1, sha: v1.sha }), refusedWith('DR329'))
  await assert.rejects(armPatrol(s.ctx, 'devrounds', 'metrics', { version: 2, sha: v1.sha }), refusedWith('DR329'))
  assert.equal((await getPatrol(s.ctx, 'devrounds', 'metrics')).armedVersion, null)

  // observe reports what it found and opens nothing.
  await putAndArm(s.ctx, 'devrounds', { ...doc, level: 'observe' })
  const observed = await sweep(s.ctx, 'devrounds', (await runPatrol(s.ctx, 'devrounds', 'metrics')).flowRun)
  assert.equal(observed.outcome, 'observed')
  assert.equal(observed.data.found, 1)
  assert.deepEqual(await findingsOf(s.tenant.tenantId), [])

  // propose opens the finding and starts no fix.
  const { act: _act, ...proposeDoc } = doc
  await putAndArm(s.ctx, 'devrounds', { ...proposeDoc, level: 'propose' })
  const proposed = await sweep(s.ctx, 'devrounds', (await runPatrol(s.ctx, 'devrounds', 'metrics')).flowRun)
  assert.equal(proposed.outcome, 'opened')
  assert.deepEqual(proposed.data.opened, ['F-0001'])
  assert.deepEqual(proposed.data.dispatched, [])
  assert.equal((await flowRunsOf(s.tenant.tenantId, 'correction')).length, 0)

  // fix without act is refused when stored.
  await assert.rejects(
    async () => putPatrol(s.ctx, 'devrounds', { document: { ...proposeDoc, level: 'fix' } }),
    refusedWith('DR101'),
  )
})

test('fix-and-merge never passes merge=auto for a change whose paths are unknown (held classes fail closed)', async () => {
  const s = await metricsTenant()
  await s.regression()
  await putAndArm(s.ctx, 'devrounds', { ...(await patrolFixture('metrics')), level: 'fix-and-merge' })
  const swept = await sweep(s.ctx, 'devrounds', (await runPatrol(s.ctx, 'devrounds', 'metrics')).flowRun)
  // An indicator names no file: every class in force holds it, so a person merges its fix.
  assert.deepEqual(swept.data.held, [{ finding: 'F-0001', classes: ['authz', 'migrations', 'payments'] }])
  const [correction] = await flowRunsOf(s.tenant.tenantId, 'correction')
  assert.equal((correction.input as Record<string, string>).merge, 'manual')
})

test('heldClasses holds unknown paths and unmapped classes, and lets a known path outside every class through', () => {
  const base: PatrolDocument = {
    key: 'p',
    title: 'p',
    source: { kind: 'metrics' },
    cadence: { daily_at: '06:00' },
    level: 'fix-and-merge',
    act: { flow: 'correction' },
  }
  const mapped = {
    ...base,
    holds: { migrations: ['db/migrations/**'], authz: ['src/auth/**'], payments: ['src/payments/**'] },
  }
  assert.deepEqual(heldClasses(mapped, []), ['authz', 'migrations', 'payments'])
  assert.deepEqual(heldClasses(mapped, ['web/src/App.tsx']), [])
  assert.deepEqual(heldClasses(mapped, ['web/src/App.tsx', 'db\\migrations\\0001.ts']), ['migrations'])
  // payments is not mapped: nothing tells where it lives, so it holds every change until lifted.
  const partial = { ...base, holds: { migrations: ['db/migrations/**'], authz: ['src/auth/**'] } }
  assert.deepEqual(heldClasses(partial, ['web/src/App.tsx']), ['payments'])
  assert.deepEqual(heldClasses({ ...partial, lift: ['payments'] }, ['web/src/App.tsx']), [])
})

test('a patrol schedule changes only through its patrol, and a schedule fires as whoever last defined it', async () => {
  const s = await metricsTenant()
  await putAndArm(s.ctx, 'devrounds', await patrolFixture('metrics'))
  const agent: Ctx = { ...s.ctx, actor: { id: s.tenant.agent.id, kind: 'agent' } }
  const hijack = { key: 'patrol:metrics', jobType: 'devrounds-test', cwd: 'C:\\src\\dr', everyS: 3600 }
  await assert.rejects(putSchedule(agent, 'devrounds', hijack), refusedWith('DR101'))
  await assert.rejects(putSchedule(s.ctx, 'devrounds', { ...hijack, key: 'patrol:new' }), refusedWith('DR101'))

  // Another schedule redefined by the agent now fires as the agent, never as the person who first created it.
  await putSchedule(s.ctx, 'devrounds', { key: 'nightly', jobType: 'devrounds-test', cwd: 'C:\\src\\dr', everyS: 3600 })
  await putSchedule(agent, 'devrounds', { key: 'nightly', jobType: 'devrounds-test', cwd: 'C:\\other', everyS: 3600 })
  const rows = await t.admin
    .selectFrom('schedules')
    .select(['key', 'created_by'])
    .where('tenant_id', '=', s.tenant.tenantId)
    .orderBy('key')
    .execute()
  assert.deepEqual(rows, [
    { key: 'nightly', created_by: s.tenant.agent.id },
    { key: 'patrol:metrics', created_by: s.tenant.human.id },
  ])
})

test("the Kody patrol turns yesterday's bot comments into one finding whose curation opens a pull request", async () => {
  const repo = 'bilhon-technologies/monorepo'
  const { tenant, ctx } = await tenantWith('clickmax')
  await putJobType(ctx, 'clickmax', readJobTypeFile(await fixture('job-types/kody-curate.yaml')))
  await putFlow(ctx, 'clickmax', parseFlowFile(await fixture('flows/kody-curation.yaml')))
  await linkRepo(ctx, { provider: 'github', repo, project: 'clickmax' })

  // Deliveries as the relay hands them over: two bot comments yesterday (one edited later), a person's comment
  // yesterday and a bot comment today.
  let delivery = 0
  const comment = (id: number, author: string, at: Date, body: string, action = 'created') =>
    withTenant(t.db, tenant.tenantId, (trx) => {
      const raw = {
        action,
        repository: { full_name: repo },
        sender: { login: author },
        pull_request: { number: 41, state: 'open', title: 'Some change' },
        comment: { id, user: { login: author }, created_at: at.toISOString(), body, path: 'api/src/routes.ts' },
      }
      return ingest(t.db, trx, tenant.tenantId, {
        provider: 'github',
        origin: 'relay',
        deliveryId: `delivery-${++delivery}-${tenant.tenantId}`,
        receivedAt: new Date().toISOString(),
        event: githubWebhooks.parse({ 'x-github-event': 'pull_request_review_comment' }, raw),
        eventName: 'pull_request_review_comment',
        body: raw,
      })
    })
  await comment(1001, 'kody-ai[bot]', noon(1), 'Missing ownerId filter in this query.')
  await comment(1002, 'kody-ai[bot]', noon(1), 'Hardcoded string; use i18n.')
  await comment(1001, 'kody-ai[bot]', noon(1), 'Missing ownerId filter in this Kysely query.', 'edited')
  await comment(1003, 'someone', noon(1), 'Looks good.')
  await comment(1004, 'kody-ai[bot]', noon(0), 'Today, read tomorrow.')

  await putAndArm(ctx, 'clickmax', await patrolFixture('kody-curation'))
  const swept = await sweep(ctx, 'clickmax', (await runPatrol(ctx, 'clickmax', 'kody-curation')).flowRun)
  assert.equal(swept.outcome, 'opened')
  assert.deepEqual(await findingsOf(tenant.tenantId), [
    { key: 'F-0001', source_key: `patrol:kody-curation:${yesterday()}`, state: 'todo' },
  ])
  const finding = await t.admin
    .selectFrom('tasks')
    .select(['title', 'description'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('key', '=', 'F-0001')
    .executeTakeFirstOrThrow()
  assert.match(finding.title, /^Curate 2 review comments/)
  assert.match(finding.description ?? '', /this Kysely query/)
  assert.doesNotMatch(finding.description ?? '', /Looks good|Today, read tomorrow/)

  // The curation agent (faked) opens the pull request on the document; the flow links it to the finding.
  const [curation] = await flowRunsOf(tenant.tenantId, 'kody-curation')
  assert.equal(curation.task, 'F-0001')
  const agentRun = await t.admin
    .selectFrom('runs as r')
    .innerJoin('jobs as j', 'j.id', 'r.job_id')
    .innerJoin('job_types as jt', 'jt.id', 'r.job_type_id')
    .innerJoin('flow_node_runs as n', 'n.job_id', 'j.id')
    .select(['r.id', 'jt.key', 'j.cwd', 'j.input'])
    .where('n.flow_run_id', '=', curation.id)
    .executeTakeFirstOrThrow()
  assert.equal(agentRun.key, 'kody-curate')
  assert.equal(agentRun.cwd, 'C:/Users/Guilherme/Code/Clickmax/monorepo')
  assert.deepEqual(
    { doc: (agentRun.input as Record<string, string>).doc, merge: (agentRun.input as Record<string, string>).merge },
    { doc: '.claude/kody-mirror/checklist.md', merge: 'manual' },
  )
  await reportPrOpened(tenant, ctx, agentRun.id, 77)
  const done = await flowRunView(ctx, 'clickmax', curation.id)
  assert.equal(done.state, 'done')
  assert.deepEqual(
    done.nodes.map((n) => `${n.node}:${n.outcome}`),
    ['curate:pr_opened', 'link:linked', 'finish:done'],
  )
  const view = await getPatrol(ctx, 'clickmax', 'kody-curation')
  assert.deepEqual(view.findings[0].pullRequests, [{ repo, number: 77, state: 'open' }])

  // Another tenant with the same project and patrol sees none of it.
  const other = await tenantWith('clickmax')
  await putJobType(other.ctx, 'clickmax', readJobTypeFile(await fixture('job-types/kody-curate.yaml')))
  await putFlow(other.ctx, 'clickmax', parseFlowFile(await fixture('flows/kody-curation.yaml')))
  const seenByOther = await withTenant(t.db, other.tenant.tenantId, (trx) =>
    trx.selectFrom('review_comments').select('id').execute(),
  )
  assert.deepEqual(seenByOther, [])
  assert.deepEqual(await listPatrols(other.ctx, 'clickmax'), [])
  await assert.rejects(
    getPatrol(other.ctx, 'clickmax', 'kody-curation'),
    (err) => err instanceof DevRoundsError && err.code === 'DR201',
  )
  await putAndArm(other.ctx, 'clickmax', await patrolFixture('kody-curation'))
  const quiet = await sweep(other.ctx, 'clickmax', (await runPatrol(other.ctx, 'clickmax', 'kody-curation')).flowRun)
  assert.equal(quiet.outcome, 'quiet')
  assert.deepEqual(await findingsOf(other.tenant.tenantId), [])
})

// Ends agent run `runId` with exit 0 after it reported pr_opened with `pr`, as `devrounds run result` stores it.
async function reportPrOpened(tenant: TestTenant, ctx: Ctx, runId: string, pr: number) {
  const machineId = await withTenant(t.db, tenant.tenantId, async (trx) => {
    const row = await trx
      .insertInto('machines')
      .values({
        tenant_id: tenant.tenantId,
        name: 'agents-01',
        token_hash: randomBytes(32),
        os: 'windows',
        executor_version: '0.1.0',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  })
  await t.admin
    .insertInto('run_results')
    .values({ tenant_id: tenant.tenantId, run_id: runId, label: 'pr_opened', data: JSON.stringify({ pr }) })
    .execute()
  await t.admin
    .updateTable('runs')
    .set({ state: 'offered', machine_id: machineId, offered_at: sql<Date>`now()` })
    .where('id', '=', runId)
    .execute()
  const event = (e: RunEvent) => applyRunEvent(ctx, machineId, e, new Date())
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
