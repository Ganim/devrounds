import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { before, test } from 'node:test'
import { buildServer } from '../api/server.ts'
import { createToken } from '../auth/tokens.ts'
import { DevRoundsError } from '../errors/error.ts'
import { putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { applyOrphans } from '../runs/record.ts'
import { withTenant } from '../tenancy/scope.ts'
import { type IsolatedTestDb, isolatedTestDb } from '../test-support/db.ts'
import { startDueServices } from './services.ts'

// due_services reads every tenant: another test file's scheduler would start these services first, so this file has
// a database of its own.
let t: IsolatedTestDb

before(async () => {
  t = await isolatedTestDb('services')
  // Services left by an earlier run of this file would be due again and counted in the starts asserted below.
  await t.admin
    .updateTable('services')
    .set({ enabled: false, stopped_at: new Date(), stop_reason: 'earlier test run' })
    .where('enabled', '=', true)
    .execute()
})

const projectKey = 'devrounds'
const log = { warn: () => {}, error: () => {} }

// A tenant with machine build-01 and the service job type `hub` (backoff 5 s, at most 2 quick restarts).
async function setup() {
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: projectKey, name: 'DevRounds' })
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
  await putJobType(ctx, projectKey, {
    key: 'hub',
    command: { program: 'devrounds-hub' },
    service: { backoff_s: 5, max_restarts: 2 },
  })
  const start = () => enqueueRun(ctx, { projectKey, jobTypeKey: 'hub', cwd: 'C:\\work', machineName: 'build-01' })
  // The run as its executor reported it: running on build-01 since `startedAt`.
  const running = (runId: string, startedAt: Date) =>
    t.admin
      .updateTable('runs')
      .set({
        state: 'running',
        machine_id: machineId,
        offered_at: startedAt,
        admitted_at: startedAt,
        started_at: startedAt,
      })
      .where('id', '=', runId)
      .execute()
  // A restarted executor reporting the run dead: failed as unsupervised, its job settled (runs/record.ts).
  const unsupervised = (runId: string) =>
    applyOrphans(ctx, machineId, { kind: 'Orphans', runs: [{ run: runId, alive: false }] }, new Date())
  const jobsOf = () =>
    t.admin
      .selectFrom('jobs as j')
      .innerJoin('runs as r', 'r.job_id', 'j.id')
      .select(['j.id', 'j.state', 'j.machine_id', 'j.service_id', 'r.id as run_id', 'r.state as run_state'])
      .where('j.tenant_id', '=', tenant.tenantId)
      .orderBy('j.created_at')
      .execute()
  const service = () =>
    t.admin.selectFrom('services').selectAll().where('tenant_id', '=', tenant.tenantId).executeTakeFirstOrThrow()
  const events = () =>
    t.admin
      .selectFrom('plan_events')
      .select(['kind', 'reason', 'actor_id'])
      .where('tenant_id', '=', tenant.tenantId)
      .where('kind', 'like', 'service_%')
      .orderBy('id')
      .execute()
  return { tenant, ctx, machineId, start, running, unsupervised, jobsOf, service, events }
}

test('a service run that ended unsupervised after a reboot starts again on its machine at once', async () => {
  const s = await setup()
  const first = await s.start()
  await s.running(first.id, new Date(Date.now() - 3_600_000))
  // Still live: nothing to start, and a second run start answers DR356.
  assert.equal(await startDueServices(t.db, new Date(), log), 0)
  await assert.rejects(s.start(), (err) => err instanceof DevRoundsError && err.code === 'DR356')

  await s.unsupervised(first.id)
  assert.equal(await startDueServices(t.db, new Date(), log), 1)

  const [old, next, ...more] = await s.jobsOf()
  assert.deepEqual(more, [])
  assert.equal(old.state, 'failed')
  assert.deepEqual([next.state, next.run_state, next.machine_id], ['open', 'queued', s.machineId])
  assert.equal(next.service_id, old.service_id)
  assert.equal((await s.service()).last_job_id, next.id)
  assert.deepEqual(
    (await s.events()).map((e) => e.kind),
    ['service_start', 'service_restart'],
  )
})

test('two ticks at once start one run of a due service', async () => {
  const s = await setup()
  const first = await s.start()
  await s.running(first.id, new Date(Date.now() - 3_600_000))
  await s.unsupervised(first.id)
  const now = new Date()
  const started = await Promise.all([1, 2, 3].map(() => startDueServices(t.db, now, log)))
  assert.equal(
    started.reduce((a, b) => a + b),
    1,
  )
  assert.equal((await s.jobsOf()).filter((job) => job.state === 'open').length, 1)
})

test('a person stopping a service run turns the service off until run start', async () => {
  const s = await setup()
  const first = await s.start()
  const app = buildServer({ db: t.db, logger: false })
  try {
    const token = await createToken(t.admin, s.tenant.tenantId, 'human', 'human')
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectKey}/runs/${first.id}/stop`,
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(res.statusCode, 200, res.body)
  } finally {
    await app.close()
  }
  assert.equal(await startDueServices(t.db, new Date(), log), 0)
  const service = await s.service()
  assert.deepEqual([service.enabled, service.stopped_by], [false, s.tenant.human.id])
  assert.equal((await s.events()).at(-1)?.kind, 'service_stop')

  // run start turns it on again.
  await s.start()
  assert.equal((await s.service()).enabled, true)
})

test('a crash loop backs off, then turns the service off and opens one finding', async () => {
  const s = await setup()
  const first = await s.start()
  // Each run dies 1 s after it started: every restart is one more of the loop.
  let runId = first.id
  let now = Date.now()
  const crash = async () => {
    await s.running(runId, new Date(now - 1000))
    await s.unsupervised(runId)
  }
  await crash()
  // First quick end: 5 s backoff from its end.
  assert.equal(await startDueServices(t.db, new Date(now), log), 0)
  now += 6000
  assert.equal(await startDueServices(t.db, new Date(now), log), 1)
  runId = (await s.jobsOf()).at(-1)?.run_id as string
  now = Date.now()
  await crash()
  // Second: 10 s.
  assert.equal(await startDueServices(t.db, new Date(now + 6000), log), 0)
  now += 11_000
  assert.equal(await startDueServices(t.db, new Date(now), log), 1)
  runId = (await s.jobsOf()).at(-1)?.run_id as string
  now = Date.now()
  await crash()
  // Third quick end is past max_restarts 2: off, with a finding, and nothing more starts.
  assert.equal(await startDueServices(t.db, new Date(now + 3_600_000), log), 0)
  const service = await s.service()
  assert.equal(service.enabled, false)
  assert.equal(service.stopped_by, null)
  assert.match(service.stop_reason ?? '', /crash loop/)
  const findings = await t.admin
    .selectFrom('tasks')
    .select(['key', 'source_key'])
    .where('tenant_id', '=', s.tenant.tenantId)
    .execute()
  assert.deepEqual(
    findings.map((f) => f.source_key),
    ['service:hub:build-01'],
  )
  assert.equal(await startDueServices(t.db, new Date(now + 7_200_000), log), 0)
})
