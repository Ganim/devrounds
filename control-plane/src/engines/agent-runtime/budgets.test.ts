import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sql } from 'kysely'
import { putJobType } from '../../job-types/service.ts'
import { enqueueRun } from '../../jobs/enqueue.ts'
import type { Ctx } from '../../planning/resolve.ts'
import { createProject } from '../../planning/service.ts'
import { testDb } from '../../test-support/db.ts'
import { listBudgets, setBudget } from './budgets.ts'

// Why: the hold is the overview's kill switch (0055_budget_hold). If it stopped holding, a person who pressed Hold
// would see "held" while agent runs kept starting and spending; if a release or a cap change lost the caps or the
// hold, the person's budget would silently change.

const projectKey = 'devrounds'

test('a hold keeps queued agent runs waiting with the caps kept; changing caps keeps it, a release lifts it', async () => {
  const t = await testDb()
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: projectKey, name: 'DevRounds' })
  await putJobType(ctx, projectKey, {
    key: 'work',
    command: { program: 'node', args: ['agent'] },
    agent: { runtime: 'claude-code', prompt: 'go', result: { kind: 'text' } },
  })
  const queued = await enqueueRun(ctx, { projectKey, jobTypeKey: 'work', cwd: 'C:\\work' })
  const held = async () =>
    (await sql<{ held: boolean }>`select public.run_over_budget(${queued.id}) as held`.execute(t.admin)).rows[0].held
  const caps = async () => {
    const [b] = await listBudgets(ctx, projectKey)
    return b && { usdPerDay: b.usdPerDay, usdPerRun: b.usdPerRun, held: b.held, overBudget: b.overBudget }
  }

  await setBudget(ctx, { projectKey, jobType: 'work', usdPerDay: 5, tokensPerDay: null, usdPerRun: 0.5 })
  assert.equal(await held(), false)

  await setBudget(ctx, { projectKey, jobType: 'work', usdPerDay: 5, tokensPerDay: null, usdPerRun: 0.5, held: true })
  assert.equal(await held(), true)
  assert.deepEqual(await caps(), { usdPerDay: 5, usdPerRun: 0.5, held: true, overBudget: false })

  // A cap change without `held` keeps the hold.
  await setBudget(ctx, { projectKey, jobType: 'work', usdPerDay: 8, tokensPerDay: null, usdPerRun: 0.5 })
  assert.equal(await held(), true)

  await setBudget(ctx, { projectKey, jobType: 'work', usdPerDay: 8, tokensPerDay: null, usdPerRun: 0.5, held: false })
  assert.equal(await held(), false)
  assert.deepEqual(await caps(), { usdPerDay: 8, usdPerRun: 0.5, held: false, overBudget: false })

  // A hold with no cap at all is still a budget; removing the caps of a released one removes it.
  await setBudget(ctx, {
    projectKey,
    jobType: 'work',
    usdPerDay: null,
    tokensPerDay: null,
    usdPerRun: null,
    held: true,
  })
  assert.equal(await held(), true)
  await setBudget(ctx, {
    projectKey,
    jobType: 'work',
    usdPerDay: null,
    tokensPerDay: null,
    usdPerRun: null,
    held: false,
  })
  assert.deepEqual(await listBudgets(ctx, projectKey), [])
  assert.equal(await held(), false)
})
