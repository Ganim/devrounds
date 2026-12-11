import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { withTenant } from '../tenancy/scope.ts'
import { testDb } from '../test-support/db.ts'
import { clearRunFeedback, runFeedback, setRunFeedback } from './feedback.ts'
import { indicatorsNow, runIndicators } from './indicators.ts'
import { UNSUPERVISED_SUMMARY } from './record.ts'
import { runView } from './view.ts'

const projectKey = 'devrounds'
const MIB = 1024 * 1024
const GIB = 1024 * MIB

// A tenant in America/Sao_Paulo (UTC-3, no DST since 2019) with project `devrounds` and job types `check` and `lint`.
// One queued run per job type gives the job each ended run below hangs off; queued runs never count as ended.
async function setup() {
  const t = await testDb()
  const tenant = await t.newTenant()
  await t.admin
    .updateTable('tenants')
    .set({ timezone: 'America/Sao_Paulo' })
    .where('id', '=', tenant.tenantId)
    .execute()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: projectKey, name: 'DevRounds' })
  const jobs = new Map<string, { jobId: string; jobTypeId: string; projectId: string }>()
  for (const key of ['check', 'lint']) {
    await putJobType(ctx, projectKey, { key, command: { program: 'pnpm', args: [key] } })
    const queued = await enqueueRun(ctx, { projectKey, jobTypeKey: key, cwd: 'C:\\work' })
    const row = await t.admin
      .selectFrom('runs')
      .select(['job_id', 'job_type_id', 'project_id'])
      .where('id', '=', queued.id)
      .executeTakeFirstOrThrow()
    jobs.set(key, { jobId: row.job_id, jobTypeId: row.job_type_id, projectId: row.project_id })
  }

  type Ended = {
    jobType?: string
    finishedAt: string
    runS?: number
    waitS?: number
    // A retry waits out its backoff before any machine may take it (not_before).
    backoffS?: number
    state?: 'finished' | 'failed' | 'stopped' | 'skipped'
    failureClass?: 'check_red' | 'unclassified' | 'infra'
    cause?: 'first' | 'retry' | 'requeue'
    peak?: number
    cpu?: number
    // The run it is a cache hit of.
    cachedFrom?: string
    cost?: number
    tokens?: number
  }
  // Attempts are unique per job; the queued run holds attempt 1.
  let attempt = 1
  // An ended run: queued, placeable `backoffS` later (not_before), offered `waitS` after that, admitted 1 s after the offer, started then, finished `runS` later.
  const ended = async (e: Ended) => {
    const job = jobs.get(e.jobType ?? 'check') as { jobId: string; jobTypeId: string; projectId: string }
    const finished = Date.parse(e.finishedAt)
    const started = finished - (e.runS ?? 1) * 1000
    const admitted = started
    const offered = admitted - 1000
    const notBefore = offered - (e.waitS ?? 1) * 1000
    const queued = notBefore - (e.backoffS ?? 0) * 1000
    const row = await t.admin
      .insertInto('runs')
      .values({
        tenant_id: tenant.tenantId,
        project_id: job.projectId,
        job_id: job.jobId,
        job_type_id: job.jobTypeId,
        attempt: ++attempt,
        state: e.state ?? 'finished',
        cause: e.cause ?? 'first',
        failure_class: e.failureClass ?? null,
        queued_at: new Date(queued),
        not_before: new Date(notBefore),
        offered_at: new Date(offered),
        admitted_at: new Date(admitted),
        started_at: new Date(started),
        finished_at: new Date(finished),
        peak_private_bytes: e.peak ?? null,
        cpu_seconds: e.cpu ?? null,
        cached_from_run_id: e.cachedFrom ?? null,
        cost_usd: e.cost === undefined ? null : String(e.cost),
        tokens_in: e.tokens ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }
  return { t, tenant, ctx, ended }
}

// The local day 2026-11-10 in America/Sao_Paulo.
const DAY_10 = { period: 'day' as const, from: new Date('2026-11-10T03:00:00Z'), to: new Date('2026-11-11T02:59:59Z') }

test('p50 and p90 of queue wait and run time per job type per local day', async () => {
  const { ctx, ended } = await setup()
  for (let i = 1; i <= 10; i++) {
    await ended({
      finishedAt: `2026-11-10T15:${String(i).padStart(2, '0')}:00Z`,
      runS: i,
      waitS: 2 * i,
      peak: i * MIB,
      cpu: i / 2,
    })
  }
  await ended({ jobType: 'lint', finishedAt: '2026-11-10T16:00:00Z', runS: 3, cost: 0.5, tokens: 1000 })
  await ended({ jobType: 'lint', finishedAt: '2026-11-10T16:05:00Z', runS: 3, cost: 0.25, tokens: 500 })

  const rows = await runIndicators(ctx, projectKey, DAY_10)
  assert.deepEqual(rows, [
    {
      period: '2026-11-10',
      jobType: 'check',
      runs: 10,
      finished: 10,
      failed: 0,
      skipped: 0,
      failureClasses: {},
      retries: 0,
      requeues: 0,
      rated: 0,
      ratedBad: 0,
      queueWaitP50Ms: 11000,
      queueWaitP90Ms: 18200,
      admissionDelayP50Ms: 1000,
      runTimeP50Ms: 5500,
      runTimeP90Ms: 9100,
      peakP50Bytes: 5.5 * MIB,
      peakMaxBytes: 10 * MIB,
      cpuSeconds: 27.5,
      costUsd: null,
      tokens: null,
    },
    {
      period: '2026-11-10',
      jobType: 'lint',
      runs: 2,
      finished: 2,
      failed: 0,
      skipped: 0,
      failureClasses: {},
      retries: 0,
      requeues: 0,
      rated: 0,
      ratedBad: 0,
      queueWaitP50Ms: 1000,
      queueWaitP90Ms: 1000,
      admissionDelayP50Ms: 1000,
      runTimeP50Ms: 3000,
      runTimeP90Ms: 3000,
      // No run of lint reported memory or CPU.
      peakP50Bytes: null,
      peakMaxBytes: null,
      cpuSeconds: null,
      // Agent spend the runtime recorded on its runs.
      costUsd: 0.75,
      tokens: 1500,
    },
  ])
})

test('a run finished at 02:30Z counts on the previous day in America/Sao_Paulo', async () => {
  const { ctx, ended } = await setup()
  await ended({ finishedAt: '2026-11-11T02:30:00Z' }) // 23:30 local on the 10th
  await ended({ finishedAt: '2026-11-11T03:30:00Z' }) // 00:30 local on the 11th
  await ended({ finishedAt: '2026-11-09T02:59:00Z' }) // 23:59 local on the 8th, before the window

  const window = { from: new Date('2026-11-09T12:00:00Z'), to: new Date('2026-11-11T12:00:00Z') }
  const days = await runIndicators(ctx, projectKey, { period: 'day', ...window })
  assert.deepEqual(
    days.map((r) => [r.period, r.runs]),
    [
      ['2026-11-10', 1],
      ['2026-11-11', 1],
    ],
  )
  // Weeks start on Monday: the 10th and the 11th fall in the week of Monday the 9th, the 8th (a Sunday) does not.
  const weeks = await runIndicators(ctx, projectKey, { period: 'week', ...window })
  assert.deepEqual(
    weeks.map((r) => [r.period, r.runs]),
    [['2026-11-09', 2]],
  )
})

test('failure classes include unclassified', async () => {
  const { ctx, ended } = await setup()
  await ended({ finishedAt: '2026-11-10T15:00:00Z', state: 'failed', failureClass: 'check_red' })
  await ended({ finishedAt: '2026-11-10T15:01:00Z', state: 'failed', failureClass: 'unclassified' })
  await ended({ finishedAt: '2026-11-10T15:02:00Z', state: 'failed', failureClass: 'unclassified' })
  await ended({ finishedAt: '2026-11-10T15:03:00Z', state: 'skipped' })
  await ended({ finishedAt: '2026-11-10T15:04:00Z' })

  const [row] = await runIndicators(ctx, projectKey, DAY_10)
  assert.deepEqual(
    [row.runs, row.finished, row.failed, row.skipped, row.failureClasses],
    [5, 1, 3, 1, { check_red: 1, unclassified: 2 }],
  )
})

test('retries and requeues are counted by cause', async () => {
  const { ctx, ended } = await setup()
  await ended({ finishedAt: '2026-11-10T15:00:00Z', state: 'failed', failureClass: 'infra' })
  await ended({ finishedAt: '2026-11-10T15:01:00Z', cause: 'requeue' })
  await ended({ finishedAt: '2026-11-10T15:02:00Z', cause: 'retry', state: 'failed', failureClass: 'check_red' })
  await ended({ finishedAt: '2026-11-10T15:03:00Z', cause: 'retry' })

  const [row] = await runIndicators(ctx, projectKey, DAY_10)
  assert.deepEqual([row.runs, row.retries, row.requeues], [4, 2, 1])
})

test('queue wait of a retry starts when its backoff ends', async () => {
  const { ctx, ended } = await setup()
  // Queued at 14:54:57, not before 14:59:57 (a 300 s backoff), offered at 14:59:59: it waited 2 s for a machine.
  await ended({ finishedAt: '2026-11-10T15:00:00Z', cause: 'retry', backoffS: 300, waitS: 2 })

  const [row] = await runIndicators(ctx, projectKey, DAY_10)
  assert.deepEqual([row.queueWaitP50Ms, row.queueWaitP90Ms], [2000, 2000])
})

test('now reports the oldest wait per queue and reserved vs free per machine', async () => {
  const { t, tenant, ctx } = await setup()
  const machine = await withTenant(t.db, tenant.tenantId, (trx) =>
    trx
      .insertInto('machines')
      .values({
        tenant_id: tenant.tenantId,
        name: 'build-01',
        token_hash: randomBytes(32),
        os: 'windows',
        executor_version: '0.1.0',
        last_report: JSON.stringify({ total_memory: 16 * GIB, available_memory: 8 * GIB }),
      })
      .returning('id')
      .executeTakeFirstOrThrow(),
  )
  // Of the two queued runs (check, lint), lint was queued a minute ago; check is offered on build-01 with 1 GiB.
  const runs = await t.admin
    .selectFrom('runs')
    .select(['id', 'job_type_id'])
    .where('tenant_id', '=', tenant.tenantId)
    .execute()
  const [checkType, lintType] = await Promise.all(
    ['check', 'lint'].map((key) =>
      t.admin
        .selectFrom('job_types')
        .select(['id', 'project_id'])
        .where('tenant_id', '=', tenant.tenantId)
        .where('key', '=', key)
        .executeTakeFirstOrThrow(),
    ),
  )
  const checkRun = runs.find((r) => r.job_type_id === checkType.id)?.id as string
  const lintRun = runs.find((r) => r.job_type_id === lintType.id)?.id as string
  await t.admin
    .updateTable('runs')
    .set({ state: 'offered', machine_id: machine.id, memory_need: String(GIB) })
    .where('id', '=', checkRun)
    .execute()
  await t.admin
    .updateTable('runs')
    .set({ queued_at: new Date(Date.now() - 60_000), not_before: new Date(Date.now() - 60_000) })
    .where('id', '=', lintRun)
    .execute()
  await t.admin
    .insertInto('learned_needs')
    .values({
      tenant_id: tenant.tenantId,
      project_id: checkType.project_id,
      job_type_id: checkType.id,
      machine_id: machine.id,
      need_bytes: String(700 * MIB),
      samples: 4,
    })
    .execute()

  const now = await indicatorsNow(ctx, projectKey)
  assert.equal(now.queues.length, 1)
  const [queue] = now.queues
  assert.deepEqual([queue.key, queue.depth], ['default', 1])
  assert.ok(
    queue.oldestWaitMs !== null && queue.oldestWaitMs >= 60_000 && queue.oldestWaitMs < 70_000,
    String(queue.oldestWaitMs),
  )
  assert.deepEqual(now.machines, [
    { name: 'build-01', freeBytes: 8 * GIB, reservedBytes: GIB, reserveBytes: Math.floor((16 * GIB) / 10) },
  ])
  assert.deepEqual(now.learnedNeeds, [{ jobType: 'check', machine: 'build-01', needBytes: 700 * MIB, samples: 4 }])
})

test("another tenant's runs are not counted", async () => {
  const mine = await setup()
  const theirs = await setup()
  await mine.ended({ finishedAt: '2026-11-10T15:00:00Z' })
  await theirs.ended({ finishedAt: '2026-11-10T15:00:00Z' })
  await theirs.ended({ finishedAt: '2026-11-10T15:01:00Z' })

  const rows = await runIndicators(mine.ctx, projectKey, DAY_10)
  assert.deepEqual(
    rows.map((r) => [r.jobType, r.runs]),
    [['check', 1]],
  )
})

// A retry is queued when the run before it ends but no machine may take it before not_before: that backoff is not
// waiting for a machine, in the run's own view or in its queue's oldest wait.
test("a retry run's queue wait and its queue's oldest wait exclude its backoff", async () => {
  const { t, tenant, ctx } = await setup()
  const runs = await t.admin
    .selectFrom('runs as r')
    .innerJoin('job_types as jt', 'jt.id', 'r.job_type_id')
    .select(['r.id', 'jt.key'])
    .where('r.tenant_id', '=', tenant.tenantId)
    .execute()
  const runOf = (key: string) => runs.find((r) => r.key === key)?.id as string
  const now = Date.now()
  // check: queued 10 min ago, placeable 5 min ago; lint: queued 10 min ago, still in its backoff for 5 more min.
  await t.admin
    .updateTable('runs')
    .set({ cause: 'retry', queued_at: new Date(now - 600_000), not_before: new Date(now - 300_000) })
    .where('id', '=', runOf('check'))
    .execute()
  await t.admin
    .updateTable('runs')
    .set({ cause: 'retry', queued_at: new Date(now - 600_000), not_before: new Date(now + 300_000) })
    .where('id', '=', runOf('lint'))
    .execute()

  const [queue] = (await indicatorsNow(ctx, projectKey)).queues
  assert.equal(queue.depth, 2)
  assert.ok(
    queue.oldestWaitMs !== null && queue.oldestWaitMs >= 300_000 && queue.oldestWaitMs < 310_000,
    String(queue.oldestWaitMs),
  )

  // Offered 2 s after its backoff ended: it waited 2 s for a machine, not 5 min 2 s.
  await t.admin
    .updateTable('runs')
    .set({ not_before: new Date(now - 302_000), offered_at: new Date(now - 300_000) })
    .where('id', '=', runOf('check'))
    .execute()
  assert.equal((await runView(ctx, runOf('check'))).durations.queueWaitMs, 2000)
})

test('cached runs are not counted in runs, run time or failure classes', async () => {
  const { ctx, ended } = await setup()
  const source = await ended({ finishedAt: '2026-11-10T15:00:00Z', runS: 4 })
  await ended({ finishedAt: '2026-11-10T15:01:00Z', state: 'failed', failureClass: 'check_red', runS: 2 })
  for (let i = 0; i < 3; i++) await ended({ finishedAt: '2026-11-10T15:02:00Z', runS: 100, cachedFrom: source })

  const [row] = await runIndicators(ctx, projectKey, DAY_10)
  assert.deepEqual(
    [row.runs, row.finished, row.failed, row.runTimeP50Ms, row.failureClasses],
    [2, 1, 1, 3000, { check_red: 1 }],
  )
})

// Why: the verdicts are the only signal of work that passed its checks but was still wrong; a run counted twice, an
// agent's self-rating or another tenant's verdict would skew the share without any error.
test('verdicts count per job type: a run is bad when any member rated it bad, one verdict per member', async () => {
  const { t, tenant, ctx, ended } = await setup()
  const other = await t.admin
    .insertInto('members')
    .values({ tenant_id: tenant.tenantId, kind: 'human', name: 'second' })
    .returning('id')
    .executeTakeFirstOrThrow()
  const second: Ctx = { ...ctx, actor: { id: other.id, kind: 'human' } }
  const a = await ended({ finishedAt: '2026-11-10T15:00:00Z' })
  const b = await ended({ finishedAt: '2026-11-10T15:01:00Z' })
  await ended({ finishedAt: '2026-11-10T15:02:00Z' })
  const lint = await ended({ jobType: 'lint', finishedAt: '2026-11-10T15:03:00Z' })

  // An edit replaces the member's verdict: run a ends good for this member, not good and bad.
  await setRunFeedback(ctx, a, projectKey, { rating: 'bad' })
  await setRunFeedback(ctx, a, projectKey, { rating: 'good', note: '  fine after all ' })
  await setRunFeedback(second, b, projectKey, { rating: 'good' })
  await setRunFeedback(ctx, b, projectKey, { rating: 'bad', note: 'wrong file' })
  await setRunFeedback(ctx, lint, projectKey, { rating: 'good' })

  const shown = await runFeedback(ctx, b, projectKey)
  assert.deepEqual(
    shown.entries.map((e) => [e.member, e.mine, e.rating, e.note]),
    [
      ['human', true, 'bad', 'wrong file'],
      ['second', false, 'good', null],
    ],
  )
  assert.equal((await runFeedback(ctx, a, projectKey)).entries[0].note, 'fine after all')

  const rows = await runIndicators(ctx, projectKey, DAY_10)
  assert.deepEqual(
    rows.map((r) => [r.jobType, r.runs, r.rated, r.ratedBad]),
    [
      ['check', 3, 2, 1],
      ['lint', 1, 1, 0],
    ],
  )

  // Taking back the only bad verdict leaves b rated (the second member's good) and no longer bad.
  await clearRunFeedback(ctx, b, projectKey)
  const cleared = await runIndicators(ctx, projectKey, DAY_10)
  assert.deepEqual([cleared[0].rated, cleared[0].ratedBad], [2, 0])

  const agent: Ctx = { ...ctx, actor: { id: tenant.agent.id, kind: 'agent' } }
  await assert.rejects(setRunFeedback(agent, a, projectKey, { rating: 'bad' }), { code: 'DR453' })
  const queued = await t.admin
    .selectFrom('runs')
    .select('id')
    .where('tenant_id', '=', tenant.tenantId)
    .where('state', '=', 'queued')
    .executeTakeFirstOrThrow()
  await assert.rejects(setRunFeedback(ctx, queued.id, projectKey, { rating: 'bad' }), { code: 'DR351' })
  // Another tenant's run reads as missing, for a read and for a write.
  const theirs = await setup()
  await assert.rejects(runFeedback(theirs.ctx, a, projectKey), { code: 'DR201' })
  await assert.rejects(setRunFeedback(theirs.ctx, a, projectKey, { rating: 'bad' }), { code: 'DR201' })
})

test('a service run an executor restart ended is left out; one that failed on its own still counts (F-0119)', async () => {
  const { t, tenant, ctx, ended } = await setup()
  // lint becomes a service job type, as whisper and hub are. Only this tenant's: the admin connection bypasses RLS,
  // and test files share the database, so a bare key turned other files' lint into a service mid-setup (F-0125).
  await t.admin
    .updateTable('job_types')
    .set({ service: JSON.stringify({ restart: 'always', backoff_s: 5, max_restarts: 5 }) })
    .where('tenant_id', '=', tenant.tenantId)
    .where('key', '=', 'lint')
    .execute()
  const restarted = await ended({
    jobType: 'lint',
    finishedAt: '2026-11-10T15:00:00Z',
    state: 'failed',
    failureClass: 'infra',
  })
  await t.admin.updateTable('runs').set({ failure_summary: UNSUPERVISED_SUMMARY }).where('id', '=', restarted).execute()
  await ended({ jobType: 'lint', finishedAt: '2026-11-10T15:10:00Z', state: 'failed', failureClass: 'unclassified' })
  // The same end of a run that is not a service still counts as a failure.
  const check = await ended({ finishedAt: '2026-11-10T15:20:00Z', state: 'failed', failureClass: 'infra' })
  await t.admin.updateTable('runs').set({ failure_summary: UNSUPERVISED_SUMMARY }).where('id', '=', check).execute()

  const rows = await runIndicators(ctx, projectKey, DAY_10)
  const lint = rows.find((r) => r.jobType === 'lint')
  const checkRow = rows.find((r) => r.jobType === 'check')
  assert.equal(lint?.runs, 1)
  assert.equal(lint?.failed, 1)
  assert.deepEqual(lint?.failureClasses, { unclassified: 1 })
  assert.equal(checkRow?.failed, 1)
  assert.deepEqual(checkRow?.failureClasses, { infra: 1 })
})
