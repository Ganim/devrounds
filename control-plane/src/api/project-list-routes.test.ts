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
  // A running run no session shows (a gate check, a headless agent).
  const headless = async (project: string) => {
    const queued = await enqueueRun(ctx, { projectKey: project, jobTypeKey: 'agent', cwd: 'C:\\work' })
    await t.admin
      .updateTable('runs')
      .set({ state: 'running', machine_id: machineId })
      .where('id', '=', queued.id)
      .execute()
  }
  return { list, session, headless, token }
}

test('a member lists its tenant projects with live sessions, sessions waiting for a person and runs with no session', async () => {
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
  // Only these count as running: the sessions' own runs are already online (the header's "em segundo plano").
  await mine.headless('alpha')
  await theirs.headless('gamma')
  await theirs.headless('gamma')

  const launcher = { isDefault: false, path: null, skipPermissions: false, startCommands: [] }
  assert.deepEqual(await mine.list(), [
    { key: 'alpha', name: 'Alpha', online: 3, waiting: 2, running: 1, ...launcher },
    { key: 'beta', name: 'Beta', online: 0, waiting: 0, running: 0, ...launcher },
  ])
  // The other tenant sees only its own project.
  assert.deepEqual(await theirs.list(), [
    { key: 'gamma', name: 'Gamma', online: 1, waiting: 1, running: 2, ...launcher },
  ])
})

// The picker's writes (P5-T124): one default per tenant swaps in one call, and "Remover" archives anything but it.
test('a member creates a project, makes it the default and removes another one', async () => {
  const mine = await tenantWith([['alpha', 'Alpha']])
  const call = (method: 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${mine.token}` }, ...(payload ? { payload } : {}) })
  const body = { name: 'Clickmax Ação', path: 'C:\\work\\cm', skipPermissions: true, startCommands: ['/a', ' ', '/b'] }

  const created = await call('POST', '/api/projects', body)
  assert.equal(created.statusCode, 200, created.body)
  assert.equal(created.json().key, 'clickmax-acao')
  const made = await call('PUT', '/api/projects/clickmax-acao/launcher', { ...body, default: true })
  assert.equal(made.statusCode, 200, made.body)
  await call('PUT', '/api/projects/alpha/launcher', { ...body, name: 'Alpha', default: true })
  assert.deepEqual(
    (await mine.list()).map((p: { key: string; isDefault: boolean }) => [p.key, p.isDefault]),
    [
      ['alpha', true],
      ['clickmax-acao', false],
    ],
  )
  assert.equal((await call('DELETE', '/api/projects/alpha')).statusCode, 400)
  assert.equal((await call('DELETE', '/api/projects/clickmax-acao')).statusCode, 200)
  const [alpha, ...rest] = await mine.list()
  assert.equal(rest.length, 0)
  assert.deepEqual(alpha.startCommands, ['/a', '/b'])
  assert.equal(alpha.skipPermissions, true)
})
