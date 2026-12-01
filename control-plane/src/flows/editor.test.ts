import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DevRoundsError } from '../errors/error.ts'
import { putJobType } from '../job-types/service.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { testDb } from '../test-support/db.ts'
import { parseFlowFile } from './document.ts'
import { applyFlow, listFlowVersions, planFlow, rollbackFlow } from './editor.ts'
import { getFlow, putFlow } from './service.ts'

// Why: the web editor saves flows that the engine then runs. If its plan accepted a document `flow set` refuses (or
// the other way round), a person would plan a flow that cannot be stored or be told a storable one is wrong, and
// nothing would say which check is right. If apply ignored the version the plan was made on, two people (or a person
// and an agent's `flow set`) would silently overwrite each other's version; if an agent token could apply or roll
// back, the human-only write would be a label.

const projectKey = 'devrounds'

const DOC = {
  key: 'demo',
  start: 'build',
  nodes: {
    build: { kind: 'job', job_type: 'noop', cwd: '{{input.cwd}}', next: { done: 'end', failed: 'end' } },
    end: { kind: 'finish' },
  },
}

async function setup() {
  const t = await testDb()
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const agent: Ctx = { ...human, actor: { id: tenant.agent.id, kind: 'agent' } }
  await createProject(human, { key: projectKey, name: 'DevRounds' })
  return { human, agent }
}

const dataOf = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (err) {
    if (err instanceof DevRoundsError) return { code: err.code, data: err.data }
    throw err
  }
  return null
}

// YAML of a JSON value: JSON is YAML, so `flow set` reads the same document the editor sends.
const asFile = (doc: unknown) => JSON.stringify(doc)

test('plan reports exactly what flow set refuses, and a storable document with its changes and warnings', async () => {
  const { human } = await setup()
  const broken: unknown[] = [
    { ...DOC, start: 'nowhere' },
    { ...DOC, nodes: { ...DOC.nodes, build: { ...DOC.nodes.build, next: { done: 'gone' } } } },
    { ...DOC, nodes: { ...DOC.nodes, build: { ...DOC.nodes.build, cwd: '{{task.title}}' } } },
    { ...DOC, nodes: { ...DOC.nodes, end: { kind: 'teleport' } } },
    { ...DOC, nodes: { ...DOC.nodes, build: { ...DOC.nodes.build, next: { done: 'build' } } } },
    { ...DOC, nodes: { ...DOC.nodes, gate: { kind: 'join', branches: { a: 'end' } } } },
    { ...DOC, extra: true },
  ]
  for (const doc of broken) {
    const plan = await planFlow(human, projectKey, 'demo', doc)
    const stored = await dataOf(putFlow(human, projectKey, doc))
    assert.equal(stored?.code, 'DR101')
    assert.deepEqual(plan.issue, stored?.data, JSON.stringify(doc))
    // The CLI parses the file first and fails at the same path.
    assert.equal((await dataOf(Promise.resolve().then(() => parseFlowFile(asFile(doc)))))?.data.path, plan.issue?.path)
    assert.equal(plan.sha, null)
  }
  assert.deepEqual((await planFlow(human, projectKey, 'other', DOC)).issue, {
    path: '/key',
    reason: 'must be other, the flow being edited',
  })

  const first = await planFlow(human, projectKey, 'demo', DOC)
  assert.equal(first.issue, null)
  assert.equal(first.base, null)
  assert.deepEqual(first.warnings, [
    { path: '/nodes/build/job_type', reason: 'names no job type (noop); a start would refuse it' },
  ])
  // flow set answers the same warnings the plan shows (flows/warnings.ts), the version stored anyway.
  const env = { ...DOC, key: 'env', nodes: { ...DOC.nodes, build: { ...DOC.nodes.build, env: { CI: '1' } } } }
  await putJobType(human, projectKey, { key: 'noop', command: { program: 'node', args: ['-e', ''] } })
  const envSet = await putFlow(human, projectKey, env)
  assert.deepEqual(envSet.warnings, (await planFlow(human, projectKey, 'env', env)).warnings)
  assert.equal(envSet.warnings[0]?.path, '/nodes/build/env/CI')
  const v1 = await applyFlow(human, projectKey, 'demo', { document: DOC, baseVersion: null })
  assert.equal(v1.version, 1)
  const edited = { ...DOC, nodes: { ...DOC.nodes, build: { ...DOC.nodes.build, max_visits: 2 } } }
  const second = await planFlow(human, projectKey, 'demo', edited)
  assert.deepEqual(second.base, { version: 1, sha: v1.sha })
  assert.deepEqual(second.warnings, [])
  assert.equal(second.unchanged, false)
  assert.deepEqual(second.changes, [{ path: '/nodes/build/max_visits', op: 'add', after: 2 }])
  assert.equal((await planFlow(human, projectKey, 'demo', DOC)).unchanged, true)
})

test('apply and rollback store versions only for a human, only against the latest version', async () => {
  const { human, agent } = await setup()
  assert.deepEqual(await dataOf(applyFlow(agent, projectKey, 'demo', { document: DOC, baseVersion: null })), {
    code: 'DR453',
    data: { action: 'apply a flow from the editor' },
  })
  const v1 = await applyFlow(human, projectKey, 'demo', { document: DOC, baseVersion: null })
  // A version stored since the plan (here an agent's flow set) refuses the stale apply instead of replacing it.
  const v2doc = { ...DOC, nodes: { ...DOC.nodes, build: { ...DOC.nodes.build, cwd: 'C:\\src' } } }
  const v2 = await putFlow(agent, projectKey, v2doc)
  assert.equal(v2.version, 2)
  const v3doc = { ...DOC, nodes: { ...DOC.nodes, build: { ...DOC.nodes.build, max_visits: 3 } } }
  assert.deepEqual(await dataOf(applyFlow(human, projectKey, 'demo', { document: v3doc, baseVersion: 1 })), {
    code: 'DR325',
    data: { flow: 'demo', base: 1, latest: 2 },
  })
  assert.equal(
    (await dataOf(applyFlow(human, projectKey, 'demo', { document: v3doc, baseVersion: null })))?.code,
    'DR325',
  )
  assert.equal(
    (await dataOf(applyFlow(human, projectKey, 'demo', { document: { ...v3doc, key: 'x' }, baseVersion: 2 })))?.code,
    'DR101',
  )
  const v3 = await applyFlow(human, projectKey, 'demo', { document: v3doc, baseVersion: 2 })
  assert.equal(v3.version, 3)

  assert.equal((await dataOf(rollbackFlow(agent, projectKey, 'demo', { version: 1, baseVersion: 3 })))?.code, 'DR453')
  assert.equal((await dataOf(rollbackFlow(human, projectKey, 'demo', { version: 1, baseVersion: 2 })))?.code, 'DR325')
  assert.equal((await dataOf(rollbackFlow(human, projectKey, 'demo', { version: 9, baseVersion: 3 })))?.code, 'DR201')
  const v4 = await rollbackFlow(human, projectKey, 'demo', { version: 1, baseVersion: 3 })
  assert.equal(v4.version, 4)
  assert.equal(v4.sha, v1.sha)
  assert.deepEqual((await getFlow(human, projectKey, 'demo')).document, DOC)
  // Rolling back to what is already the latest stores nothing.
  const same = await rollbackFlow(human, projectKey, 'demo', { version: 1, baseVersion: 4 })
  assert.equal(same.version, 4)
  assert.equal(same.created, false)

  const versions = await listFlowVersions(human, projectKey, 'demo')
  assert.deepEqual(
    versions.map((v) => [v.version, v.createdBy]),
    [
      [4, 'human'],
      [3, 'human'],
      [2, 'agent'],
      [1, 'human'],
    ],
  )
  assert.equal((await dataOf(listFlowVersions(human, projectKey, 'missing')))?.code, 'DR201')
})
