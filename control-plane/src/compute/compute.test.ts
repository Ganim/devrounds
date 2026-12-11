import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { DevRoundsError } from '../errors/error.ts'
import type { Sessions } from '../executor/gateway.ts'
import { putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import { PairingLimiter, redeemPairingCode } from '../machines/pairing.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { putQueue } from '../queues/service.ts'
import { claimRun } from '../scheduler/claim.ts'
import { unplacedReasons } from '../scheduler/placeable.ts'
import { withTenant } from '../tenancy/scope.ts'
import { testDb } from '../test-support/db.ts'
import { ComputeEngine } from './engine.ts'
import type { ComputeProvider, Instance, ProvisionRequest } from './providers.ts'
import { connectPoolMachine, setPool } from './service.ts'

const projectKey = 'devrounds'
const URL_ = 'https://cp.example'
const IMAGE = `docker.io/library/node@sha256:${'a'.repeat(64)}`
const EXECUTOR = { os: 'linux', version: '0.1.0' }
const code = (expected: string) => (err: unknown) => err instanceof DevRoundsError && err.code === expected

/** Runs instances in memory: what the engine provisions shows up in list() until released. */
class FakeProvider implements ComputeProvider {
  readonly instances = new Map<string, Instance>()
  readonly provisioned: ProvisionRequest[] = []
  async provision(r: ProvisionRequest): Promise<void> {
    this.provisioned.push(r)
    this.instances.set(r.name, { name: r.name, pool: r.pool.key, deployment: r.deployment, running: true })
  }
  async list(): Promise<Instance[]> {
    return [...this.instances.values()]
  }
  async release(_tenantId: string, name: string): Promise<void> {
    this.instances.delete(name)
  }
}

async function setup() {
  const t = await testDb()
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const agent: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.agent.id, kind: 'agent' } }
  await createProject(ctx, { key: projectKey, name: 'DevRounds' })
  await putJobType(ctx, projectKey, { key: 'check', command: { program: 'pnpm', args: ['check'] } })
  const provider = new FakeProvider()
  const closed: string[] = []
  // The engine reads only which tenants are connected and closes released machines' sessions.
  const sessions = {
    list: () => [{ machineId: 'host', tenantId: tenant.tenantId, features: ['pool-host'] }],
    close: (machineId: string) => closed.push(machineId),
  } as unknown as Sessions // a partial Sessions: the engine calls nothing else
  const engine = new ComputeEngine({
    db: t.db,
    sessions,
    providers: { 'vps-container': provider },
    url: URL_,
    log: { warn: () => {}, error: (data) => assert.fail(JSON.stringify(data)) },
  })
  const setLimit = (max: number) =>
    t.admin
      .insertInto('tenant_limits')
      .values({ tenant_id: tenant.tenantId, key: 'pool_machines', max })
      .onConflict((oc) => oc.columns(['tenant_id', 'key']).doUpdateSet({ max }))
      .execute()
  const enqueue = async (queueKey?: string) =>
    (await enqueueRun(ctx, { projectKey, jobTypeKey: 'check', cwd: '/work', ...(queueKey ? { queueKey } : {}) })).id
  const machine = (name: string) =>
    t.admin
      .selectFrom('machines')
      .selectAll()
      .where('tenant_id', '=', tenant.tenantId)
      .where('name', '=', name)
      .executeTakeFirstOrThrow()
  const claim = (machineId: string) =>
    withTenant(t.db, tenant.tenantId, (trx) =>
      claimRun(trx, machineId, { freeBytes: 1n << 40n, reserveBytes: 0n, offerTimeoutS: 120 }),
    )
  return { t, tenant, ctx, agent, provider, closed, engine, setLimit, enqueue, machine, claim }
}

test('only a human sets a pool or moves a queue onto one', async () => {
  const s = await setup()
  await assert.rejects(setPool(s.agent, 'ci', { provider: 'vps-container', image: IMAGE }), code('DR453'))
  await setPool(s.ctx, 'ci', { provider: 'vps-container', image: IMAGE })
  await assert.rejects(putQueue(s.agent, projectKey, { key: 'pooled', pool: 'ci' }), code('DR453'))
  const queue = await putQueue(s.ctx, projectKey, { key: 'pooled', pool: 'ci' })
  assert.equal(queue.pool, 'ci')
  // The same value again is no change, so an agent may still set the queue's other fields.
  assert.equal((await putQueue(s.agent, projectKey, { key: 'pooled', pool: 'ci', priority: 3 })).priority, 3)
  // A vps-container pool without a pinned image is refused.
  await assert.rejects(setPool(s.ctx, 'bad', { provider: 'vps-container' }), code('DR101'))
})

test('a pool code pairs a pool machine, and pool queues and pool machines only meet each other', async () => {
  const s = await setup()
  await s.setLimit(2)
  await setPool(s.ctx, 'box', { provider: 'vps', perJob: true })
  await putQueue(s.ctx, projectKey, { key: 'pooled', pool: 'box' })
  const connect = await connectPoolMachine(s.ctx, 'box', 'box-01', URL_)
  assert.match(connect.commands[0], /^devrounds-executor pair --url https:\/\/cp\.example --code [0-9A-Z]{8}$/)
  const paired = await redeemPairingCode(s.t.db, new PairingLimiter(), connect.code, EXECUTOR, '127.0.0.1')
  const row = await s.machine('box-01')
  assert.equal(row.lifecycle, 'ephemeral')
  assert.notEqual(row.pool_id, null)
  const usage = await s.t.admin
    .selectFrom('machine_usage')
    .select('ended_at')
    .where('machine_id', '=', paired.machineId)
    .execute()
  assert.deepEqual(usage, [{ ended_at: null }])

  // A machine of the tenant's own, paired with a plain code.
  const own = await s.t.admin
    .insertInto('machines')
    .values({
      tenant_id: s.tenant.tenantId,
      name: 'own-01',
      token_hash: randomBytes(32),
      os: 'linux',
      executor_version: '0.1.0',
    })
    .returning('id')
    .executeTakeFirstOrThrow()

  const plain = await s.enqueue()
  const pooled = await s.enqueue('pooled')
  const second = await s.enqueue('pooled')
  const byOwn = await s.claim(own.id)
  assert.equal(byOwn?.runId, plain)
  // The own machine never takes a pool queue's run, the pool machine never a plain one.
  assert.equal(await s.claim(own.id), null)
  const byPool = await s.claim(paired.machineId)
  assert.equal(byPool?.runId, pooled)
  // per_job: the pool machine took its one run and takes no other.
  assert.equal(await s.claim(paired.machineId), null)
  const noSessions = { list: () => [] } as unknown as Sessions // placement reads only list()
  assert.deepEqual((await unplacedReasons(s.ctx, noSessions, [second])).get(second), {
    reason: 'provisioning',
    pool: 'box',
  })
  await s.setLimit(1)
  assert.deepEqual((await unplacedReasons(s.ctx, noSessions, [second])).get(second), {
    reason: 'compute_budget',
    pool: 'box',
    cause: 'pool_limit',
  })
})

test('the engine provisions within the pool_machines limit and reaps what it does not know', async () => {
  const s = await setup()
  await setPool(s.ctx, 'ci', { provider: 'vps-container', image: IMAGE, max: 2, perJob: true })
  await putQueue(s.ctx, projectKey, { key: 'pooled', pool: 'ci' })
  const run = await s.enqueue('pooled')

  // The limit is 0 unless the operator raised it: nothing starts.
  await s.engine.tick()
  assert.equal(s.provider.provisioned.length, 0)

  await s.setLimit(2)
  await s.engine.tick()
  assert.equal(s.provider.provisioned.length, 1)
  const [request] = s.provider.provisioned
  assert.equal(request.url, URL_)
  assert.match(request.code, /^[0-9A-Z]{8}$/)
  // A code on its way counts: the next tick starts no second machine for the same run.
  await s.engine.tick()
  assert.equal(s.provider.provisioned.length, 1)
  assert.deepEqual((await unplacedReasons(s.ctx, { list: () => [] } as unknown as Sessions, [run])).get(run), {
    reason: 'provisioning',
    pool: 'ci',
  })
  // Still provisioning: the reaper keeps the instance whose code is unused.
  await s.engine.reap()
  assert.equal(s.provider.instances.has(request.name), true)

  // A leaked instance (no machine row, no code) is ended by the next reap.
  s.provider.instances.set('ci-dead00', {
    name: 'ci-dead00',
    pool: 'ci',
    deployment: s.engine.deployment(s.tenant.tenantId),
    running: true,
  })
  // Another deployment's instance is never touched.
  s.provider.instances.set('ci-other0', { name: 'ci-other0', pool: 'ci', deployment: 'elsewhere', running: true })
  await s.engine.reap()
  assert.equal(s.provider.instances.has('ci-dead00'), false)
  assert.equal(s.provider.instances.has('ci-other0'), true)

  // The machine pairs, then its instance disappears: the row is released as reaped and its session closed.
  const paired = await redeemPairingCode(s.t.db, new PairingLimiter(), request.code, EXECUTOR, '127.0.0.1')
  await s.t.admin
    .updateTable('machines')
    .set({ provisioned_at: new Date(Date.now() - 60_000) })
    .where('id', '=', paired.machineId)
    .execute()
  s.provider.instances.delete(request.name)
  await s.engine.reap()
  const row = await s.machine(request.name)
  assert.equal(row.release_reason, 'reaped')
  assert.notEqual(row.revoked_at, null)
  assert.deepEqual(s.closed, [paired.machineId])
})

test('a per_job pool machine is released once its run ended', async () => {
  const s = await setup()
  await s.setLimit(1)
  await setPool(s.ctx, 'ci', { provider: 'vps-container', image: IMAGE, max: 1, perJob: true })
  await putQueue(s.ctx, projectKey, { key: 'pooled', pool: 'ci' })
  const run = await s.enqueue('pooled')
  await s.engine.tick()
  const [request] = s.provider.provisioned
  const paired = await redeemPairingCode(s.t.db, new PairingLimiter(), request.code, EXECUTOR, '127.0.0.1')
  assert.equal((await s.claim(paired.machineId))?.runId, run)
  await s.t.admin
    .updateTable('runs')
    .set({ state: 'finished', finished_at: new Date() })
    .where('id', '=', run)
    .execute()
  await s.engine.tick()
  assert.equal((await s.machine(request.name)).release_reason, 'per_job')
  assert.equal(s.provider.instances.has(request.name), false)
})
