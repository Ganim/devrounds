import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'kysely'
import { DevRoundsError } from '../errors/error.ts'
import type { RunEvent } from '../executor/protocol.ts'
import type { Ctx } from '../planning/resolve.ts'
import { addTask, createProject } from '../planning/service.ts'
import { applyRunEvent } from '../runs/record.ts'
import { kekFromBytes } from '../secrets/kek.ts'
import { grantSecret, type RunSecretWant, resolveRunSecrets, setSecret } from '../secrets/service.ts'
import { Vault } from '../secrets/vault.ts'
import { withTenant } from '../tenancy/scope.ts'
import { testDb } from '../test-support/db.ts'
import { CODE_NODE_JOB_TYPE, type CodeJob, codeSecretWants } from './code-node.ts'
import type { FlowDocument } from './document.ts'
import { flowRunView, putFlow, startFlowRun } from './service.ts'

const projectKey = 'devrounds'
const code = (expected: string) => (err: unknown) => err instanceof DevRoundsError && err.code === expected

// Doubles its input's n; the output schema wants a number, so a run that returns anything else is output_invalid.
const DOUBLE: FlowDocument = {
  key: 'double',
  start: 'calc',
  nodes: {
    calc: {
      kind: 'code',
      language: 'ts',
      cwd: '{{input.cwd}}',
      source: 'export default async function (input: { n: string }) {\n  return { doubled: Number(input.n) * 2 }\n}\n',
      input: { n: '{{input.n}}' },
      output_schema: { type: 'object', properties: { doubled: { type: 'number' } }, required: ['doubled'] },
      next: { done: 'finish' },
    },
    finish: { kind: 'finish' },
  },
}

async function setup() {
  const { db, admin, newTenant } = await testDb()
  const tenant = await newTenant()
  const human: Ctx = { db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const agent: Ctx = { ...human, actor: { id: tenant.agent.id, kind: 'agent' } }
  await createProject(human, { key: projectKey, name: 'DevRounds' })
  await addTask(human, { projectKey, key: 'P7-T03', title: 'code node' })
  const machineId = await withTenant(db, tenant.tenantId, async (trx) => {
    const row = await trx
      .insertInto('machines')
      .values({
        tenant_id: tenant.tenantId,
        name: 'linux-01',
        token_hash: randomBytes(32),
        os: 'linux',
        executor_version: '0.1.0',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  })
  const event = (e: RunEvent) => applyRunEvent(human, machineId, e, new Date())
  // Runs `runId` to its end as the runner would: exit 0 with `result` as out/result.json.
  const finish = async (runId: string, result: unknown) => {
    await admin
      .updateTable('runs')
      .set({ state: 'offered', machine_id: machineId, offered_at: sql<Date>`now()` })
      .where('id', '=', runId)
      .execute()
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
      result,
    })
  }
  return { db, admin, tenant, human, agent, finish }
}

test('a code node runs as a job of the engine job type, and a result off its output schema fails output_invalid', async () => {
  const s = await setup()
  await putFlow(s.human, projectKey, DOUBLE)
  const start = () => startFlowRun(s.human, projectKey, 'double', { task: 'P7-T03', input: { cwd: '/srv', n: '21' } })

  const good = await start()
  const goodRun = good.nodes.at(-1)?.run?.id as string
  const job = await s.admin
    .selectFrom('runs as r')
    .innerJoin('jobs as j', 'j.id', 'r.job_id')
    .innerJoin('job_types as jt', 'jt.id', 'r.job_type_id')
    .select(['jt.key', 'jt.isolation', 'j.code_node', 'j.id'])
    .where('r.id', '=', goodRun)
    .executeTakeFirstOrThrow()
  assert.equal(job.key, CODE_NODE_JOB_TYPE)
  assert.equal((job.isolation as { network: string }).network, 'none')
  assert.deepEqual(job.code_node, {
    flow: 'double',
    node: 'calc',
    network: 'none',
    memory_mb: 256,
    timeout_s: 60,
    secrets: [],
    output_schema: DOUBLE.nodes.calc.kind === 'code' ? DOUBLE.nodes.calc.output_schema : null,
  })
  const files = await s.admin
    .selectFrom('job_files')
    .select('path')
    .where('job_id', '=', job.id)
    .orderBy('path')
    .execute()
  assert.deepEqual(
    files.map((f) => f.path),
    ['node.json', 'node.ts', 'runner.mjs'],
  )
  await s.finish(goodRun, { doubled: 42 })
  const done = await flowRunView(s.human, projectKey, good.id)
  assert.equal(done.state, 'done')
  assert.deepEqual(done.nodes[0].data?.result, { doubled: 42 })

  const bad = await start()
  const badRun = bad.nodes.at(-1)?.run?.id as string
  await s.finish(badRun, { doubled: 'forty-two' })
  const failed = await s.admin
    .selectFrom('runs')
    .select(['state', 'failure_class', 'failure_summary'])
    .where('id', '=', badRun)
    .executeTakeFirstOrThrow()
  assert.equal(failed.state, 'failed')
  assert.equal(failed.failure_class, 'output_invalid')
  assert.match(failed.failure_summary ?? '', /^DR370 .*output\/doubled: is string, not number/)
  const parked = await flowRunView(s.human, projectKey, bad.id)
  assert.equal(parked.nodes[0].outcome, 'failed')
  assert.deepEqual(parked.nodes[0].data?.result, { doubled: 'forty-two' })
})

test('code nodes import node: builtins only, and an agent cannot save a new node with secrets and egress', async () => {
  const s = await setup()
  const calc = DOUBLE.nodes.calc as Extract<FlowDocument['nodes'][string], { kind: 'code' }>
  const withSource = (source: string): FlowDocument => ({
    ...DOUBLE,
    nodes: { ...DOUBLE.nodes, calc: { ...calc, source } },
  })
  for (const source of [
    "import lodash from 'lodash'\nexport default async () => 1",
    "export default async () => (await import('./x.js')).v",
    'const m = "fs"\nexport default async () => require(m)',
    "import { createRequire } from 'node:module'\nexport default async () => createRequire(import.meta.url)('lodash')",
    "export default async () => process.getBuiltinModule('node:module').createRequire('/')('lodash')",
    "export default async () => eval('1')",
  ]) {
    await assert.rejects(async () => putFlow(s.human, projectKey, withSource(source)), code('DR108'))
  }
  await putFlow(
    s.agent,
    projectKey,
    withSource("import { createHash } from 'node:crypto'\nexport default async () => 1"),
  )

  const risky: FlowDocument = {
    ...DOUBLE,
    nodes: { ...DOUBLE.nodes, calc: { ...calc, network: 'egress', secrets: ['api-key'] } },
  }
  await assert.rejects(async () => putFlow(s.agent, projectKey, risky), code('DR453'))
  await putFlow(s.human, projectKey, risky)
  // Unchanged, the node was a human's decision: the agent may change the rest of the flow.
  await putFlow(s.agent, projectKey, { ...risky, description: 'doubles n' })
  const changed = { ...risky, nodes: { ...risky.nodes, calc: { ...risky.nodes.calc, timeout_s: 30 } } }
  await assert.rejects(async () => putFlow(s.agent, projectKey, changed as FlowDocument), code('DR453'))

  // Without egress an agent writes a node with secrets, until a human grants one: then its code is the human's.
  const offline = { ...DOUBLE, nodes: { ...DOUBLE.nodes, calc: { ...calc, secrets: ['api-key'] } } } as FlowDocument
  await putFlow(s.agent, projectKey, offline)
  const vault = new Vault(kekFromBytes(randomBytes(32)))
  const scope = { project: null, environment: 'default' }
  await setSecret(s.human, vault, { name: 'api-key', scope, value: 'dr-canary-0b6f2d8e4a1c3579' })
  await grantSecret(s.human, 'api-key', scope, { flowNode: { flow: 'double', node: 'calc' } })
  const leak = 'export default async (_input: unknown, ctx: { secret(n: string): string }) => ctx.secret("api-key")\n'
  const leaking = { ...offline, nodes: { ...offline.nodes, calc: { ...offline.nodes.calc, source: leak } } }
  await assert.rejects(async () => putFlow(s.agent, projectKey, leaking as FlowDocument), code('DR453'))
  await putFlow(s.agent, projectKey, { ...offline, description: 'still the same node' })
})

test('a secret granted to one code node is not readable by another node of the same flow', async () => {
  const s = await setup()
  const vault = new Vault(kekFromBytes(randomBytes(32)))
  const scope = { project: null, environment: 'default' }
  await setSecret(s.human, vault, { name: 'api-key', scope, value: 'dr-canary-5c1e0a9b7d3f2468' })
  await grantSecret(s.human, 'api-key', scope, { flowNode: { flow: 'double', node: 'a' } })
  await putFlow(s.human, projectKey, DOUBLE)
  const view = await startFlowRun(s.human, projectKey, 'double', { task: 'P7-T03', input: { cwd: '/srv', n: '1' } })
  const runId = view.nodes.at(-1)?.run?.id as string
  const node = (name: string): CodeJob => ({
    flow: 'double',
    node: name,
    network: 'none',
    memory_mb: 256,
    timeout_s: 60,
    secrets: ['api-key'],
    output_schema: null,
  })
  const resolve = (wanted: RunSecretWant[]) =>
    withTenant(s.db, s.tenant.tenantId, async (trx) => {
      const row = await trx
        .selectFrom('runs')
        .select(['project_id', 'job_type_id'])
        .where('id', '=', runId)
        .executeTakeFirstOrThrow()
      return resolveRunSecrets(trx, vault, s.tenant.tenantId, {
        runId,
        projectId: row.project_id,
        jobTypeId: row.job_type_id,
        jobTypeKey: CODE_NODE_JOB_TYPE,
        taskId: null,
        memberId: s.tenant.human.id,
        wanted,
      })
    })
  const granted = await resolve(codeSecretWants(node('a')))
  assert.deepEqual(
    granted.env.map((e) => e.name),
    ['API_KEY'],
  )
  await assert.rejects(async () => resolve(codeSecretWants(node('b'))), code('DR403'))
  // Nor as the engine job type every code node runs as.
  await assert.rejects(async () => resolve([{ name: 'api-key', as: 'API_KEY', environment: 'default' }]), code('DR403'))
})
