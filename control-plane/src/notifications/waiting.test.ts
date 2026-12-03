import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setBudget } from '../engines/agent-runtime/budgets.ts'
import { putJobType } from '../job-types/service.ts'
import { type Ctx, findProject, run } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { testDb } from '../test-support/db.ts'
import { markItemRead, waitingSource } from './dock.ts'

// Why: "Aguardando você" replaced the Overview (P5-T74). Its reads join four tables the dock never read before, inside
// the transaction every dock read shares, so a broken query takes the whole dock down; and a held budget that stopped
// showing would leave the queue waiting with nobody told.

const projectKey = 'devrounds'

test('a held budget waits for a person with its release, until it is released or dismissed', async () => {
  const t = await testDb()
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: projectKey, name: 'DevRounds' })
  await putJobType(ctx, projectKey, {
    key: 'work',
    command: { program: 'node', args: ['agent'] },
    agent: { runtime: 'claude-code', prompt: 'go', result: { kind: 'text' } },
  })
  const waiting = () =>
    run(ctx, async (trx) => waitingSource(trx, (await findProject(trx, projectKey)).id, tenant.human.id))

  assert.equal((await waiting()).count, 0)

  const caps = { projectKey, jobType: 'work', usdPerDay: 5, tokensPerDay: null, usdPerRun: null }
  await setBudget(ctx, { ...caps, held: true })
  const held = await waiting()
  assert.equal(held.count, 1)
  assert.deepEqual(held.items[0].action, {
    kind: 'release-budget',
    label: 'Liberar',
    subject: { kind: 'job_type', key: 'work' },
  })

  await setBudget(ctx, { ...caps, held: false })
  assert.equal((await waiting()).count, 0)

  // A new hold is a new item, and dismissing it hides it for this member.
  await setBudget(ctx, { ...caps, held: true })
  const again = await waiting()
  assert.equal(again.count, 1)
  await markItemRead(t.db, undefined as never, ctx, projectKey, 'waiting', again.items[0].id)
  assert.equal((await waiting()).count, 0)
})
