import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { sql } from 'kysely'
import { createToken } from '../auth/tokens.ts'
import { putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import { createPairingCode, PairingLimiter, redeemPairingCode } from '../machines/pairing.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { type TestDb, testDb } from '../test-support/db.ts'
import { buildServer } from './server.ts'

const GIB = 1024 * 1024 * 1024

let t: TestDb
let app: ReturnType<typeof buildServer>

before(async () => {
  t = await testDb()
  app = buildServer({ db: t.db, logger: false })
  await app.ready()
})

after(() => app.close())

// A tenant with project `alpha`, job type `check`, machine `build-01` paired and a token for its human member.
async function setup() {
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: 'alpha', name: 'Alpha' })
  await putJobType(ctx, 'alpha', { key: 'check', command: { program: 'pnpm', args: ['check'] } })
  const { code } = await createPairingCode(ctx, 'build-01')
  const { machineId } = await redeemPairingCode(
    t.db,
    new PairingLimiter(),
    code,
    { os: 'windows', version: '0.1.0' },
    '127.0.0.1',
  )
  const token = await createToken(t.admin, tenant.tenantId, 'human', 'human')
  const get = async () => {
    const res = await app.inject({ method: 'GET', url: '/api/system', headers: { authorization: `Bearer ${token}` } })
    return { status: res.statusCode, body: res.json() }
  }
  return { ctx, machineId, get }
}

const memory = {
  categories: [
    { category: 'runs', bytes: 3 * GIB, processes: 12 },
    { category: 'system', bytes: GIB, processes: 140 },
  ],
  top: [{ name: 'node.exe', category: 'runs', bytes: 2 * GIB, processes: 9 }],
}

test('the system view carries the report, its memory by category and the runs held at the gate', async () => {
  const { ctx, machineId, get } = await setup()
  const other = await setup()
  await t.admin
    .updateTable('machines')
    .set({
      last_report: JSON.stringify({
        type: 'MachineReport',
        total_memory: 32 * GIB,
        available_memory: 8 * GIB,
        commit_total: 20 * GIB,
        commit_limit: 64 * GIB,
        cpu_percent: 12.5,
        memory_pressure: 'normal',
        running: 1,
        executor_private_bytes: 18_000_000,
        memory,
      }),
      last_seen_at: sql<Date>`now()`,
    })
    .where('id', '=', machineId)
    .execute()
  const held = await enqueueRun(ctx, { projectKey: 'alpha', jobTypeKey: 'check', cwd: 'C:\\work' })
  await t.admin
    .updateTable('runs')
    .set({
      state: 'offered',
      machine_id: machineId,
      memory_need: GIB,
      offered_at: sql<Date>`now()`,
      offer_expires_at: sql<Date>`now() + interval '1 hour'`,
    })
    .where('id', '=', held.id)
    .execute()
  // Two delays: the view shows the latest.
  for (const [at, position] of [
    ['2026-11-28T10:00:00Z', 2],
    ['2026-11-28T10:00:05Z', 1],
  ] as const) {
    await t.admin
      .insertInto('run_delays')
      .values({
        tenant_id: ctx.tenantId,
        run_id: held.id,
        at: new Date(at),
        reason: 'memory',
        need_bytes: GIB,
        available_bytes: 4 * GIB,
        position,
      })
      .execute()
  }
  await enqueueRun(ctx, { projectKey: 'alpha', jobTypeKey: 'check', cwd: 'C:\\work' })

  const { status, body } = await get()
  assert.equal(status, 200, JSON.stringify(body))
  assert.equal(body.queued, 1)
  const [machine] = body.machines
  assert.equal(machine.connected, false)
  assert.deepEqual(machine.memory, memory)
  assert.equal(machine.figures.availableBytes, 8 * GIB)
  // 8 GiB free − 2 GiB reserve − 1 GiB reserved by the offered run.
  assert.equal(machine.admission.roomBytes, 5 * GIB)
  assert.deepEqual(
    machine.admission.waiting.map((w: { runId: string; jobType: string; delay: { position: number } }) => [
      w.runId,
      w.jobType,
      w.delay.position,
    ]),
    [[held.id, 'check', 1]],
  )

  // Another tenant sees its own machine, with no report, nothing held and nothing queued.
  const theirs = await other.get()
  assert.equal(theirs.body.queued, 0)
  assert.deepEqual(
    theirs.body.machines.map((m: { memory: unknown; figures: unknown; admission: { waiting: unknown[] } }) => [
      m.memory,
      m.figures,
      m.admission.waiting.length,
    ]),
    [[null, null, 0]],
  )
})
