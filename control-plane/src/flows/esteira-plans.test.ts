import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DevRoundsError } from '../errors/error.ts'
import { putJobType } from '../job-types/service.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { testDb } from '../test-support/db.ts'
import { esteiraFlow } from './esteira.ts'
import { applyEsteira, planEsteira, planEsteiraRollback } from './esteira-plans.ts'
import { putFlow } from './service.ts'

// Why: the Esteira stores flows the engine runs, by a plan id the person saw. If apply ignored the version the plan was
// made on, a newer version would be overwritten unseen; if a plan could be applied twice or a risky one without force,
// the confirm dialog would be a label; if an agent could plan or apply, the human-only write would be one too.

const projectKey = 'devrounds'
const DOC = {
  key: 'demo',
  start: 'build',
  nodes: {
    build: { kind: 'job', job_type: 'noop', cwd: '{{input.cwd}}', next: { done: 'end', failed: 'end' } },
    end: { kind: 'finish' },
  },
}

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (err) {
    if (err instanceof DevRoundsError) return err.code
    throw err
  }
  return null
}

test('a plan is applied once, on its base version, risky only with force, rolled back as a new plan', async () => {
  const t = await testDb()
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const agent: Ctx = { ...human, actor: { id: tenant.agent.id, kind: 'agent' } }
  await createProject(human, { key: projectKey, name: 'DevRounds' })

  assert.equal(await codeOf(planEsteira(agent, projectKey, 'demo', { doc: DOC, reason: 'x' })), 'DR453')

  // No job type noop yet: the plan carries the warning as a risk, and applying needs force.
  const risky = await planEsteira(human, projectKey, 'demo', { doc: DOC, reason: 'novo' })
  assert.deepEqual([risky.fromVersion, risky.toVersion, risky.errors], [null, '1', []])
  assert.equal(risky.risks[0]?.code, '/nodes/build/job_type')
  assert.deepEqual(risky.diff, [`+ (document): ${JSON.stringify(DOC)}`])
  assert.equal(await codeOf(applyEsteira(human, projectKey, 'demo', { plan: risky.id })), 'DR363')
  assert.equal(await codeOf(applyEsteira(agent, projectKey, 'demo', { plan: risky.id, force: true })), 'DR453')
  const first = await applyEsteira(human, projectKey, 'demo', { plan: risky.id, force: true })
  assert.equal(first.version, '1')
  assert.equal(await codeOf(applyEsteira(human, projectKey, 'demo', { plan: risky.id, force: true })), 'DR362')

  // A plan made on v1 is stale once v2 is stored another way (cx-env's stale plan).
  await putJobType(human, projectKey, { key: 'noop', command: { program: 'node', args: ['-e', ''] } })
  const edit = { ...DOC, nodes: { ...DOC.nodes, build: { ...DOC.nodes.build, cwd: '/x' } } }
  const stale = await planEsteira(human, projectKey, 'demo', { doc: edit, reason: 'muda a pasta' })
  assert.deepEqual([stale.risks, stale.diff], [[], ['~ nodes.build.cwd: "{{input.cwd}}" → "/x"']])
  await putFlow(human, projectKey, { ...DOC, nodes: { ...DOC.nodes, build: { ...DOC.nodes.build, cwd: '/w' } } })
  assert.equal(await codeOf(applyEsteira(human, projectKey, 'demo', { plan: stale.id })), 'DR325')

  // A document with an issue is planned with its error and never stored.
  const broken = await planEsteira(human, projectKey, 'demo', { doc: { ...DOC, key: 'other' }, reason: 'x' })
  assert.equal(broken.errors.length, 1)
  assert.equal(await codeOf(applyEsteira(human, projectKey, 'demo', { plan: broken.id })), 'DR101')

  const back = await planEsteiraRollback(human, projectKey, 'demo', { version: '1', reason: 'volta' })
  assert.deepEqual([back.action, back.fromVersion, back.toVersion], ['rollback', '2', '3'])
  assert.equal((await applyEsteira(human, projectKey, 'demo', { plan: back.id })).version, '3')

  // The history reads the action and reason of the plan that stored each version; `flow set`'s v2 has none.
  const view = await esteiraFlow(human, projectKey, 'demo', null)
  assert.deepEqual(
    view.history.audit.map((a) => [a.toVersion, a.action, a.reason]),
    [
      ['3', 'rollback', 'volta'],
      ['2', 'apply', null],
      ['1', 'apply', 'novo'],
    ],
  )
})

// Why (F-0067): Excluir fluxo removes what triggers, schedules and other flows start; deleting a flow still named would
// make each of them fail at its next start, far from the delete.
test('a delete is refused while another flow names the flow, then hides every version and keeps numbering', async () => {
  const t = await testDb()
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(human, { key: projectKey, name: 'DevRounds' })
  await putJobType(human, projectKey, { key: 'noop', command: { program: 'node', args: ['-e', ''] } })
  await putFlow(human, projectKey, DOC)
  await putFlow(human, projectKey, { ...DOC, nodes: { ...DOC.nodes, build: { ...DOC.nodes.build, cwd: '/w' } } })
  const batch = (flow: string) => ({
    key: 'batch',
    start: 'each',
    nodes: {
      each: { kind: 'map', items: 'a', flow, concurrency: 1, deadline_s: 60, next: { timeout: 'end', default: 'end' } },
      end: { kind: 'finish' },
    },
  })
  await putFlow(human, projectKey, batch('demo'))

  const used = await planEsteira(human, projectKey, 'demo', { doc: null, reason: 'sai' })
  assert.deepEqual([used.action, used.toVersion, used.errors], ['delete', null, ['demo: still used by flow batch']])
  assert.equal(await codeOf(applyEsteira(human, projectKey, 'demo', { plan: used.id })), 'DR343')

  await putFlow(human, projectKey, { ...batch('demo'), nodes: { end: { kind: 'finish' } }, start: 'end' })
  const free = await planEsteira(human, projectKey, 'demo', { doc: null, reason: 'sai' })
  assert.deepEqual(free.errors, [])
  assert.deepEqual(await applyEsteira(human, projectKey, 'demo', { plan: free.id }), {
    kind: 'flow',
    name: 'demo',
    version: null,
    diff: free.diff,
  })
  assert.equal(await codeOf(esteiraFlow(human, projectKey, 'demo', null)), 'DR201')
  assert.equal((await putFlow(human, projectKey, DOC)).version, 3)
})
