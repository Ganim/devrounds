import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { sql } from 'kysely'
import { buildServer } from '../api/server.ts'
import { createToken } from '../auth/tokens.ts'
import { putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import { createPairingCode, PairingLimiter, redeemPairingCode } from '../machines/pairing.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { type TestDb, testDb } from '../test-support/db.ts'

let t: TestDb
let app: ReturnType<typeof buildServer>

before(async () => {
  t = await testDb()
  app = buildServer({ db: t.db, logger: false })
  await app.ready()
})

after(() => app.close())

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
    const res = await app.inject({
      method: 'GET',
      url: '/api/projects/alpha/environments',
      headers: { authorization: `Bearer ${token}` },
    })
    return { status: res.statusCode, body: res.json() }
  }
  // A run in `cwd` placed on the machine, in `state`, started `minutes` ago, with `environment` as read at its start.
  const placed = async (cwd: string, state: string, minutes: number, environment: unknown = null) => {
    const r = await enqueueRun(ctx, { projectKey: 'alpha', jobTypeKey: 'check', cwd })
    await t.admin
      .updateTable('runs')
      .set({
        state: state as 'running',
        machine_id: machineId,
        started_at: sql<Date>`now() - make_interval(mins => ${minutes})`,
        finished_at: state === 'running' ? null : sql<Date>`now() - make_interval(mins => ${minutes})`,
        environment: environment === null ? null : JSON.stringify(environment),
      })
      .where('id', '=', r.id)
      .execute()
    return r.id
  }
  return { placed, get }
}

const lane = {
  provider: 'devlanes',
  mode: 'with',
  probeExitCode: 0,
  error: null,
  lane: {
    reference: 'a',
    branch: 'lane-a',
    path: 'C:\\work\\a',
    state: 'ready',
    units: [{ name: 'web', state: 'ready', urls: ['https://a.localhost'] }],
  },
}

test('worktrees merge cwd spellings per machine, with live runs first and the latest lane reading', async () => {
  const { placed, get } = await setup()
  const other = await setup()
  const read = await placed('C:/work/a', 'finished', 30, lane)
  await placed('C:\\work\\b', 'failed', 5)
  const live = await placed('c:\\work\\a\\', 'running', 1)
  await other.placed('C:\\theirs', 'finished', 2)

  const { status, body } = await get()
  assert.equal(status, 200, JSON.stringify(body))
  assert.deepEqual(body.jobTypes, ['check'])
  assert.deepEqual(
    body.worktrees.map((w: { cwdKey: string; cwd: string; runs: number; live: { id: string }[] }) => [
      w.cwdKey,
      w.cwd,
      w.runs,
      w.live.map((r) => r.id),
    ]),
    [
      ['c:\\work\\a', 'c:\\work\\a\\', 2, [live]],
      ['c:\\work\\b', 'C:\\work\\b', 1, []],
    ],
  )
  const [a] = body.worktrees
  assert.equal(a.lastRun.id, live)
  assert.equal(a.environment.runId, read)
  assert.deepEqual(a.environment.lane, lane.lane)
  assert.equal(body.worktrees[1].environment, null)

  // The other tenant sees only its own worktree.
  const theirs = await other.get()
  assert.deepEqual(
    theirs.body.worktrees.map((w: { cwdKey: string }) => w.cwdKey),
    ['c:\\theirs'],
  )
})
