import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { sql } from 'kysely'
import { DevRoundsError } from '../../errors/error.ts'
import { FEATURES, type RunEvent } from '../../executor/protocol.ts'
import { parseJobTypeFile } from '../../job-types/file.ts'
import { putJobType } from '../../job-types/service.ts'
import { enqueueRun } from '../../jobs/enqueue.ts'
import type { Ctx } from '../../planning/resolve.ts'
import { addTask, createProject } from '../../planning/service.ts'
import { claimedOffer, runEvents } from '../../runs/dispatch.ts'
import { applyRunEvent } from '../../runs/record.ts'
import { kekFromBytes } from '../../secrets/kek.ts'
import { grantSecret, setSecret } from '../../secrets/service.ts'
import { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { testDb } from '../../test-support/db.ts'
import { listToolsFor } from '../hub/calls.ts'
import type { HubCaller } from '../hub/tokens.ts'
import { callCodeRun } from './tool.ts'

// code_run's promise (P7-T07 criterion): the child of an agent run gets no network and no secrets, whatever its
// parent's job type has, and every call is in hub_calls, refused ones included.

const projectKey = 'alpha'
const code = (expected: string) => (err: unknown) => err instanceof DevRoundsError && err.code === expected

test('code_run runs a child run with no network and no secrets, and every call is in hub_calls', async () => {
  const { db, admin, newTenant } = await testDb()
  const tenant = await newTenant()
  const human: Ctx = { db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(human, { key: projectKey, name: 'Alpha' })
  await addTask(human, { projectKey, key: 'T1', title: 'task' })
  // The parent's job type has a secret: the child must not get it.
  const vault = new Vault(kekFromBytes(randomBytes(32)))
  const scope = { project: null, environment: 'default' }
  await setSecret(human, vault, { name: 'api-key', scope, value: 'dr-canary-code-run-7a1c' })
  const work = 'key: work\ncommand: { program: agent }\nsecrets: [{ name: api-key }]\n'
  await putJobType(human, projectKey, parseJobTypeFile(`${work}hub: { families: [code], max_risk: write-internal }\n`))
  await grantSecret(human, 'api-key', scope, { jobType: { project: projectKey, key: 'work' } })
  const parent = await enqueueRun(human, { projectKey, jobTypeKey: 'work', cwd: '/srv/alpha', taskKey: 'T1' })
  const ids = await withTenant(db, tenant.tenantId, async (trx) => {
    const row = await trx
      .selectFrom('runs')
      .select(['project_id', 'job_id'])
      .where('id', '=', parent.id)
      .executeTakeFirstOrThrow()
    const job = await trx.selectFrom('jobs').select('task_id').where('id', '=', row.job_id).executeTakeFirstOrThrow()
    const machine = await trx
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
    return { projectId: row.project_id, taskId: job.task_id, machineId: machine.id }
  })
  const caller: HubCaller = {
    tenantId: tenant.tenantId,
    runId: parent.id,
    projectId: ids.projectId,
    taskId: ids.taskId,
    memberId: tenant.agent.id,
    machineId: ids.machineId,
    scope: { families: ['code'], maxRisk: 'write-internal', allowPublish: [] },
  }
  assert.ok(listToolsFor(caller).some((tool) => tool.name === 'code_run'))
  const logsRoot = await mkdtemp(join(tmpdir(), 'code-run-'))
  const source = 'export default async (input: { n: number }) => ({ doubled: input.n * 2 })\n'

  const call = callCodeRun(db, logsRoot, caller, { language: 'ts', source, input: { n: 21 }, timeout_s: 30 })
  // The child appears as the runner's claim would find it; a bounded wait for the call's insert.
  let child: { id: string } | undefined
  for (let i = 0; i < 100 && child === undefined; i++) {
    child = await admin.selectFrom('runs').select('id').where('parent_run_id', '=', parent.id).executeTakeFirst()
    if (child === undefined) await new Promise((done) => setTimeout(done, 20))
  }
  assert.ok(child, 'code_run inserted no child run')
  const childId = child.id
  await admin
    .updateTable('runs')
    .set({ state: 'offered', machine_id: ids.machineId, offered_at: sql<Date>`now()` })
    .where('id', '=', childId)
    .execute()
  const offer = await withTenant(db, tenant.tenantId, (trx) =>
    claimedOffer(trx, tenant.tenantId, childId, 256n << 20n, null, { vault, features: FEATURES, secure: true }),
  )
  assert.equal(offer.offer?.job.isolation?.network, 'none')
  assert.equal(offer.offer?.job.isolation?.checkout_read_only, true)
  assert.equal(offer.offer?.secret_env, undefined)
  assert.equal(offer.offer?.job.timeout_s, 30)
  const event = (e: RunEvent) => applyRunEvent(human, ids.machineId, e, new Date())
  await event({ kind: 'Admitted', run: childId })
  await event({ kind: 'RunStarted', run: childId, pid: 42, start_time: '1', boot_id: 'boot-1' })
  await event({
    kind: 'RunFinished',
    run: childId,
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
    result: { doubled: 42 },
  })
  runEvents.emit('changed', childId)
  const answer = await call
  assert.equal(answer.run, childId)
  assert.equal(answer.state, 'finished')
  assert.deepEqual(answer.result, { doubled: 42 })
  const job = await admin
    .selectFrom('runs as r')
    .innerJoin('jobs as j', 'j.id', 'r.job_id')
    .select(['j.cwd', 'j.task_id'])
    .where('r.id', '=', childId)
    .executeTakeFirstOrThrow()
  assert.deepEqual(job, { cwd: '/srv/alpha', task_id: ids.taskId })

  await assert.rejects(
    callCodeRun(db, logsRoot, caller, { language: 'js', source: "import x from 'lodash'\nexport default () => x" }),
    code('DR108'),
  )
  const without = { ...caller, scope: { ...caller.scope, families: ['github'] } }
  assert.ok(!listToolsFor(without).some((tool) => tool.name === 'code_run'))
  await assert.rejects(callCodeRun(db, logsRoot, without, { language: 'js', source }), code('DR455'))

  const audited = await admin
    .selectFrom('hub_calls')
    .select(['tool', 'run_id', 'outcome', 'error_code'])
    .where('tenant_id', '=', tenant.tenantId)
    .orderBy('at')
    .execute()
  assert.deepEqual(audited, [
    { tool: 'code_run', run_id: parent.id, outcome: 'ok', error_code: null },
    { tool: 'code_run', run_id: parent.id, outcome: 'refused', error_code: 'DR108' },
    { tool: 'code_run', run_id: parent.id, outcome: 'refused', error_code: 'DR455' },
  ])
})
