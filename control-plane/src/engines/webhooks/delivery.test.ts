import assert from 'node:assert/strict'
import { test } from 'node:test'
import { putJobType } from '../../job-types/service.ts'
import { enqueueRun } from '../../jobs/enqueue.ts'
import type { Ctx } from '../../planning/resolve.ts'
import { createProject } from '../../planning/service.ts'
import { testDb } from '../../test-support/db.ts'
import { deliveryIndicators } from './delivery.ts'

// Why: the metrics page reads delivery from this one query. A lead time from the wrong start, a rework count that
// misses review rounds, spend summed over the wrong runs, or another tenant's pull requests would show wrong figures
// that nobody can check by eye.

const projectKey = 'devrounds'
// The local days 2026-11-10 and 2026-11-11 in America/Sao_Paulo (UTC-3).
const WINDOW = { period: 'day' as const, from: new Date('2026-11-10T03:00:00Z'), to: new Date('2026-11-12T02:59:59Z') }
const HOUR = 3600 * 1000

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
  await putJobType(ctx, projectKey, { key: 'fix', command: { program: 'node', args: ['fix'] } })
  const project = await t.admin
    .selectFrom('projects')
    .select('id')
    .where('tenant_id', '=', tenant.tenantId)
    .executeTakeFirstOrThrow()
  const flow = await t.admin
    .insertInto('flows')
    .values({
      tenant_id: tenant.tenantId,
      project_id: project.id,
      key: 'task-to-pr',
      version: 1,
      document: JSON.stringify({}),
      document_sha: '0'.repeat(64),
      created_by: tenant.human.id,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  let number = 0
  let attempt = 1

  /** A task started at `startedAt`, its pull request merged at `mergedAt`, `flowRuns` flow runs and run `costs`. */
  const merged = async (o: { startedAt: string | null; mergedAt: string; flowRuns?: number; costs?: number[] }) => {
    number++
    const key = `T-${String(number).padStart(4, '0')}`
    const task = await t.admin
      .insertInto('tasks')
      .values({
        tenant_id: tenant.tenantId,
        project_id: project.id,
        key,
        title: key,
        state: 'done',
        started_at: o.startedAt === null ? null : new Date(o.startedAt),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await t.admin
      .insertInto('pull_requests')
      .values({
        tenant_id: tenant.tenantId,
        project_id: project.id,
        provider: 'host',
        repo: 'o/r',
        number,
        task_id: task.id,
        state: 'merged',
        last_event_at: new Date(o.mergedAt),
        merged_at: new Date(o.mergedAt),
      })
      .execute()
    for (let i = 0; i < (o.flowRuns ?? 1); i++) {
      await t.admin
        .insertInto('flow_runs')
        .values({
          tenant_id: tenant.tenantId,
          project_id: project.id,
          flow_id: flow.id,
          flow_key: 'task-to-pr',
          task_id: task.id,
          state: 'done',
          created_by: tenant.human.id,
          started_at: new Date(o.mergedAt),
          ended_at: new Date(o.mergedAt),
        })
        .execute()
    }
    if (o.costs) {
      const queued = await enqueueRun(ctx, { projectKey, jobTypeKey: 'fix', cwd: 'C:\\work', taskKey: key })
      const job = await t.admin
        .selectFrom('runs')
        .select(['job_id', 'job_type_id'])
        .where('id', '=', queued.id)
        .executeTakeFirstOrThrow()
      for (const cost of o.costs) {
        await t.admin
          .insertInto('runs')
          .values({
            tenant_id: tenant.tenantId,
            project_id: project.id,
            job_id: job.job_id,
            job_type_id: job.job_type_id,
            attempt: ++attempt,
            state: 'finished',
            queued_at: new Date(o.mergedAt),
            not_before: new Date(o.mergedAt),
            finished_at: new Date(o.mergedAt),
            cost_usd: String(cost),
          })
          .execute()
      }
    }
  }
  return { t, tenant, ctx, project, merged }
}

test('merged pull requests per local day with lead time from the task start, rework and spend', async () => {
  const { t, tenant, ctx, project, merged } = await setup()
  // 2026-11-10 local: lead times 2 h and 4 h, one with a second flow run (a review round) and $0.25 + $0.5 of runs.
  await merged({ startedAt: '2026-11-10T12:00:00Z', mergedAt: '2026-11-10T14:00:00Z', costs: [0.25, 0.5] })
  await merged({ startedAt: '2026-11-10T12:00:00Z', mergedAt: '2026-11-10T16:00:00Z', flowRuns: 2 })
  // 02:30Z on the 12th is 23:30 on the 11th in Sao Paulo; its task never started, so it has no lead time.
  await merged({ startedAt: null, mergedAt: '2026-11-12T02:30:00Z', flowRuns: 0 })
  // Outside the window.
  await merged({ startedAt: '2026-11-01T12:00:00Z', mergedAt: '2026-11-02T12:00:00Z' })
  await t.admin
    .insertInto('pull_requests')
    .values({
      tenant_id: tenant.tenantId,
      project_id: project.id,
      provider: 'host',
      repo: 'o/r',
      number: 99,
      state: 'open',
      last_event_at: new Date(),
    })
    .execute()
  // Another tenant's merged pull request on the same day never counts.
  const other = await setup()
  await other.merged({ startedAt: '2026-11-10T12:00:00Z', mergedAt: '2026-11-10T13:00:00Z' })

  const delivery = await deliveryIndicators(ctx, projectKey, WINDOW)
  assert.deepEqual(delivery, {
    periods: [
      {
        period: '2026-11-10',
        merged: 2,
        leadTimeP50Ms: 3 * HOUR,
        leadTimeP90Ms: 3.8 * HOUR,
        reworked: 1,
        costUsd: 0.75,
      },
      { period: '2026-11-11', merged: 1, leadTimeP50Ms: null, leadTimeP90Ms: null, reworked: 0, costUsd: null },
    ],
    open: 1,
  })
})
