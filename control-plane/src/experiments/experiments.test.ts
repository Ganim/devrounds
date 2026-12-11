import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { before, test } from 'node:test'
import { sql } from 'kysely'
import type { ExperimentArm } from '../db/schema.ts'
import { DevRoundsError } from '../errors/error.ts'
import { putJobType } from '../job-types/service.ts'
import type { Ctx } from '../planning/resolve.ts'
import { addPhase, addTask, createProject } from '../planning/service.ts'
import { withTenant } from '../tenancy/scope.ts'
import { type IsolatedTestDb, isolatedTestDb } from '../test-support/db.ts'
import { pollExperiments } from './driver.ts'
import { addDatasetCases, experimentView, startExperiment } from './service.ts'

// pollExperiments reads every tenant's live experiments (running_experiments()), so this file has a database of its own.
let t: IsolatedTestDb

before(async () => {
  t = await isolatedTestDb('experiments')
})

const projectKey = 'devrounds'
const log = { warn: () => {}, error: () => {} }
const sha = (n: number) => n.toString(16).padStart(40, '0')
const baseline = {
  runtime: 'claude-code' as const,
  model: 'sonnet',
  prompt: 'fix {{input.task}}',
  result: { kind: 'text' as const },
}
const candidate = { ...baseline, model: 'opus' }
const jobType = (agent: typeof baseline) => ({ key: 'fix', agent })

// A tenant with machine linux-1, the job type `fix` running `baseline`, the experiment step job types, and a dataset of
// three done tasks.
async function setup() {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const agent: Ctx = { ...human, actor: { id: tenant.agent.id, kind: 'agent' } }
  await createProject(human, { key: projectKey, name: 'DevRounds' })
  await addPhase(human, { projectKey, key: 'P1', title: 'P1', goal: 'g' })
  for (const key of ['T1', 'T2', 'T3']) await addTask(human, { projectKey, phaseKey: 'P1', key, title: `task ${key}` })
  await t.admin.updateTable('tasks').set({ state: 'done' }).where('tenant_id', '=', tenant.tenantId).execute()
  await withTenant(t.db, tenant.tenantId, (trx) =>
    trx
      .insertInto('machines')
      .values({
        tenant_id: tenant.tenantId,
        name: 'linux-1',
        token_hash: randomBytes(32),
        os: 'linux',
        executor_version: '0.1.0',
      })
      .execute(),
  )
  await putJobType(human, projectKey, jobType(baseline))
  for (const key of ['experiment-checkout', 'experiment-discard', 'check']) {
    await putJobType(human, projectKey, { key, command: { program: 'devrounds' }, args_from_job: true })
  }
  const dataset = await addDatasetCases(human, projectKey, {
    key: 'fixes',
    cases: ['T1', 'T2', 'T3'].map((task, i) => ({
      task,
      repo: 'https://example.test/r.git',
      baseRef: sha(i + 1),
      referenceSha: sha(i + 11),
    })),
  })
  const start = (extra: { scoreOnly?: boolean } = {}) =>
    startExperiment(human, projectKey, {
      dataset: 'fixes',
      version: dataset.version,
      jobType: 'fix',
      candidate,
      machine: 'linux-1',
      workdir: '/srv/experiments',
      gate: { key: 'g', checks: [{ ref: 'check', job_type: 'check' }] },
      ...extra,
    })
  // Every open job of the tenant ends finished, as its executor would report it; an agent run costs its arm's price.
  // Every running gate passes.
  const endWork = async (cost: Record<ExperimentArm, number>) => {
    const open = await t.admin
      .selectFrom('jobs')
      .select([
        'id',
        sql<ExperimentArm | null>`experiment->>'arm'`.as('arm'),
        sql<boolean>`experiment ? 'agent'`.as('agent'),
      ])
      .where('tenant_id', '=', tenant.tenantId)
      .where('state', '=', 'open')
      .execute()
    for (const job of open) {
      const usd = job.agent && job.arm !== null ? cost[job.arm] : null
      await t.admin
        .updateTable('runs')
        .set({
          state: 'finished',
          exit_code: 0,
          started_at: sql<Date>`now() - interval '10 seconds'`,
          finished_at: sql<Date>`now()`,
          cost_usd: usd === null ? null : usd.toString(),
        })
        .where('job_id', '=', job.id)
        .execute()
      await t.admin.updateTable('jobs').set({ state: 'finished' }).where('id', '=', job.id).execute()
    }
    await t.admin
      .updateTable('gates')
      .set({ state: 'passed', finished_at: sql<Date>`now()` })
      .where('tenant_id', '=', tenant.tenantId)
      .where('state', '=', 'running')
      .execute()
  }
  // Ticks and ends the work they start until the experiment is done: four steps per case and arm.
  const runToEnd = async (id: string, cost: Record<ExperimentArm, number>) => {
    for (let i = 0; i < 12; i++) {
      await pollExperiments(t.db, log)
      const e = await experimentView(human, projectKey, id)
      if (e.state === 'done') return e
      await endWork(cost)
    }
    assert.fail('the experiment did not end')
  }
  return { tenant, human, agent, start, runToEnd }
}

test('an experiment runs both arms over every case and passes a candidate as good and as cheap', async () => {
  const s = await setup()
  const started = await s.start()
  assert.equal(started.results.length, 6)
  const e = await s.runToEnd(started.id, { baseline: 1, candidate: 1 })
  assert.equal(e.verdict, 'passed', e.verdictReason ?? '')
  assert.deepEqual(new Set(e.results.map((r) => r.step)), new Set(['done']))
  assert.equal(e.summary?.candidate.cases, 3)
  assert.equal(e.summary?.candidate.ciGreenRate, 1)
  // Each arm's agent job carried its own block; the job type itself still runs the baseline.
  const arms = await t.admin
    .selectFrom('jobs')
    .select([sql<string>`experiment->>'arm'`.as('arm'), sql<string>`experiment->'agent'->>'model'`.as('model')])
    .where('tenant_id', '=', s.tenant.tenantId)
    .where(sql<boolean>`experiment ? 'agent'`)
    .execute()
  assert.deepEqual(new Set(arms.map((a) => `${a.arm}:${a.model}`)), new Set(['baseline:sonnet', 'candidate:opus']))

  // The candidate ships with its passed experiment; without one, or as an agent skipping it, it does not.
  await assert.rejects(
    putJobType(s.human, projectKey, jobType(candidate)),
    (err) => (err as DevRoundsError).code === 'DR371',
  )
  await assert.rejects(
    putJobType(s.agent, projectKey, jobType(candidate), { noExperimentReason: 'urgent' }),
    (err) => err instanceof DevRoundsError && err.code === 'DR453',
  )
  await putJobType(s.human, projectKey, jobType(candidate), { experiment: e.id })
  const stored = await t.admin
    .selectFrom('job_types')
    .select('experiment_id')
    .where('tenant_id', '=', s.tenant.tenantId)
    .where('key', '=', 'fix')
    .executeTakeFirstOrThrow()
  assert.equal(stored.experiment_id, e.id)
})

test('a candidate that costs twice the baseline fails, and cannot ship but by a human override', async () => {
  const s = await setup()
  const started = await s.start()
  const e = await s.runToEnd(started.id, { baseline: 1, candidate: 2 })
  assert.equal(e.verdict, 'failed')
  assert.match(e.verdictReason ?? '', /cost/)
  await assert.rejects(
    putJobType(s.human, projectKey, jobType(candidate), { experiment: e.id }),
    (err) => err instanceof DevRoundsError && err.code === 'DR371',
  )
  await putJobType(s.human, projectKey, jobType(candidate), { noExperimentReason: 'measured by hand' })
  const events = await t.admin
    .selectFrom('plan_events')
    .select('reason')
    .where('tenant_id', '=', s.tenant.tenantId)
    .where('kind', '=', 'jobtype_ship_override')
    .execute()
  assert.deepEqual(
    events.map((x) => x.reason),
    ['measured by hand'],
  )
})
