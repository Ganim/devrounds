import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createToken } from '../auth/tokens.ts'
import type { SessionState } from '../db/schema.ts'
import { putJobType } from '../job-types/service.ts'
import { enqueueRun } from '../jobs/enqueue.ts'
import { createPairingCode, PairingLimiter, redeemPairingCode } from '../machines/pairing.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { type TestDb, testDb } from '../test-support/db.ts'
import { buildServer } from './server.ts'

let t: TestDb
let app: ReturnType<typeof buildServer>

before(async () => {
  t = await testDb()
  app = buildServer({ db: t.db, logger: false })
  await app.ready()
})

after(() => app.close())

async function tenantWith(projects: [key: string, name: string][]) {
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  for (const [key, name] of projects) {
    await createProject(ctx, { key, name })
    await putJobType(ctx, key, { key: 'agent', command: { program: 'claude', args: [] } })
  }
  const { code } = await createPairingCode(ctx, 'build-01')
  const { machineId } = await redeemPairingCode(
    t.db,
    new PairingLimiter(),
    code,
    { os: 'windows', version: '0.1.0' },
    '127.0.0.1',
  )
  const token = await createToken(t.admin, tenant.tenantId, 'human', 'human')
  const list = async () => {
    const res = await app.inject({ method: 'GET', url: '/api/projects', headers: { authorization: `Bearer ${token}` } })
    assert.equal(res.statusCode, 200, res.body)
    return res.json().projects
  }
  // A session in `state` whose run is in `runState`, written as the owner: the counts read the rows, not how they came.
  const session = async (project: string, state: SessionState, runState: 'queued' | 'running' | 'finished') => {
    const first = await enqueueRun(ctx, { projectKey: project, jobTypeKey: 'agent', cwd: 'C:\\work' })
    const row = await t.admin
      .updateTable('runs')
      .set({ state: runState, machine_id: runState === 'queued' ? null : machineId })
      .where('id', '=', first.id)
      .returning(['job_id', 'project_id'])
      .executeTakeFirstOrThrow()
    await t.admin
      .insertInto('sessions')
      .values({
        tenant_id: tenant.tenantId,
        project_id: row.project_id,
        job_id: row.job_id,
        run_id: first.id,
        created_by: tenant.human.id,
        mode: 'hidden',
        state,
      })
      .execute()
  }
  return { list, session }
}

test('a member lists its tenant projects with live sessions, sessions waiting for a person and running runs', async () => {
  const mine = await tenantWith([
    ['beta', 'Beta'],
    ['alpha', 'Alpha'],
  ])
  const theirs = await tenantWith([['gamma', 'Gamma']])
  await mine.session('alpha', 'working', 'running')
  await mine.session('alpha', 'question', 'running')
  await mine.session('alpha', 'waiting_input', 'queued')
  // Not online: parked, and a session whose run ended without the session row catching up.
  await mine.session('alpha', 'parked', 'queued')
  await mine.session('alpha', 'working', 'finished')
  await theirs.session('gamma', 'question', 'running')

  assert.deepEqual(await mine.list(), [
    { key: 'alpha', name: 'Alpha', online: 3, waiting: 2, running: 2 },
    { key: 'beta', name: 'Beta', online: 0, waiting: 0, running: 0 },
  ])
  // The other tenant sees only its own project.
  assert.deepEqual(await theirs.list(), [{ key: 'gamma', name: 'Gamma', online: 1, waiting: 1, running: 1 }])
})
