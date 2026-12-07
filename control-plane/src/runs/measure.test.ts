import assert from 'node:assert/strict'
import { test } from 'node:test'
import { putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { withTenant } from '../tenancy/scope.ts'
import { testDb } from '../test-support/db.ts'
import { MEASURE_DEFAULTS, measureIndicator, parseIndicator, verdictOf, type Window } from './measure.ts'

// Why: a wrong verdict either reverts a change that helped or keeps one that did harm, and neither is visible until a
// person reads the measurement. These pin the cases where the value alone misleads (F-0108).

const window = (value: number | null, samples: number, extra: Partial<Window> = {}): Window => ({
  value,
  samples,
  from: '2026-12-01T00:00:00.000Z',
  to: '2026-12-02T00:00:00.000Z',
  ...extra,
})
const verdict = (before: Window, after: Window) => verdictOf(before, after, 4, MEASURE_DEFAULTS)

test('a step whose runs keep ending but stopped finishing is worse, not unmeasured', () => {
  assert.equal(verdict(window(60_000, 20), window(null, 0, { ended: 12 })), 'not_improved')
  assert.equal(verdict(window(60_000, 20), window(null, 2, { ended: 2 })), 'insufficient')
  assert.equal(verdict(window(60_000, 20), window(null, 0, { ended: 0 })), 'insufficient')
})

test('a failure class that fell while the job type fails as often is not an improvement', () => {
  // 20 % of the runs failed with the class, 20 % of all failed; after, 5 % with the class but still 20 % in all.
  assert.equal(verdict(window(0.2, 20, { failures: 0.2 }), window(0.05, 20, { failures: 0.2 })), 'not_improved')
  // The failures went away: the class fell by 15 points and the total with it.
  assert.equal(verdict(window(0.2, 20, { failures: 0.25 }), window(0.05, 20, { failures: 0.1 })), 'improved')
})

test('the windows carry what the verdict needs: every failure for a class, every ended run for a step', async () => {
  const t = await testDb()
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: 'p', name: 'P' })
  await putJobType(ctx, 'p', { key: 'jt', command: { program: 'node', args: ['--test'] } })
  const queued = await enqueueRun(ctx, { projectKey: 'p', jobTypeKey: 'jt', cwd: 'C:\\src' })
  const job = await t.admin
    .selectFrom('runs')
    .select(['job_id', 'job_type_id', 'project_id'])
    .where('id', '=', queued.id)
    .executeTakeFirstOrThrow()
  const DAY = 24 * 3600 * 1000
  let attempt = 1
  const runs = async (
    n: number,
    agoMs: number,
    state: 'finished' | 'failed',
    failureClass: 'check_red' | 'infra' | null,
  ) => {
    for (let i = 0; i < n; i++) {
      const finished = new Date(Date.now() - agoMs - i * 1000)
      await t.admin
        .insertInto('runs')
        .values({
          tenant_id: tenant.tenantId,
          project_id: job.project_id,
          job_id: job.job_id,
          job_type_id: job.job_type_id,
          attempt: ++attempt,
          state,
          failure_class: failureClass,
          queued_at: new Date(finished.getTime() - 5000),
          not_before: new Date(finished.getTime() - 5000),
          started_at: new Date(finished.getTime() - 3000),
          finished_at: finished,
        })
        .execute()
    }
  }
  // Before the merge (3 days ago): 4 of 10 runs failed, all check_red. After: 6 infra failures and 4 finished.
  await runs(6, 5 * DAY, 'finished', null)
  await runs(4, 5 * DAY, 'failed', 'check_red')
  await runs(4, 1 * DAY, 'finished', null)
  await runs(6, 1 * DAY, 'failed', 'infra')
  const mergedAt = new Date(Date.now() - 3 * DAY)
  const at = (indicator: string) => {
    const i = parseIndicator(indicator, ['jt'])
    assert.ok(i)
    return withTenant(t.db, tenant.tenantId, (trx) =>
      measureIndicator(trx, job.project_id, 'UTC', i, mergedAt, MEASURE_DEFAULTS),
    )
  }
  const moved = await at('improvement:class:jt:check_red')
  assert.deepEqual([moved.before.failures, moved.after.value, moved.after.failures], [0.4, 0, 0.6])
  assert.equal(moved.verdict, 'not_improved')
  const step = await at('improvement:step:jt:run')
  assert.equal(step.after.ended, 10)
  assert.equal(step.after.samples, 4)
})
