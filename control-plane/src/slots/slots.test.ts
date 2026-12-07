import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { putJobType } from '../job-types/service.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { withTenant } from '../tenancy/scope.ts'
import { testDb } from '../test-support/db.ts'
import type { SlotHealth } from './contract.ts'
import { laneDbOfTemplate, templateDbName } from './lane-db.ts'
import {
  createSlot,
  reportSlot,
  SLOT_JOB_TYPE,
  SLOT_LIGHT_JOB_TYPE,
  slotsView,
  startVerb,
  tickSlots,
} from './service.ts'

// Why: every slot verb is a run on a machine, and the card reads its busy state, outcome and freshness off that run
// and the machine's report. A second verb queued over a running one would run two git/devlanes jobs in the same
// folder; a first refresh queued inside the folder it creates fails on every machine; a tick that refreshes a slot
// with local changes, or retries a broken base every few minutes, burns a machine without anyone seeing it.

const projectKey = 'clickmax'
const MINUTE = 60_000

function health(o: { head: string; behind: number; blocker?: string }): SlotHealth {
  return {
    worktree: { exists: true, clean: true, detached: true, head: o.head, behind: o.behind, changes: 0 },
    lane: { reference: null, running: false, live: [], db: null, url: null },
    templateDb: { name: null, exists: null },
    refreshBlocker: o.blocker ?? null,
  }
}

async function setup() {
  const t = await testDb()
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: projectKey, name: 'Clickmax' })
  await putJobType(ctx, projectKey, {
    key: SLOT_JOB_TYPE,
    command: { program: 'devrounds', args: ['slot', 'exec'] },
    args_from_job: true,
  })
  const ids = await withTenant(t.db, tenant.tenantId, async (trx) => {
    const machine = await trx
      .insertInto('machines')
      .values({
        tenant_id: tenant.tenantId,
        name: 'build-01',
        token_hash: randomBytes(32),
        os: 'windows',
        executor_version: '0.1.0',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const project = await trx.selectFrom('projects').select('id').executeTakeFirstOrThrow()
    const type = await trx.selectFrom('job_types').select('id').executeTakeFirstOrThrow()
    return { machine: machine.id, project: project.id, type: type.id }
  })
  const withDefaults = () =>
    t.admin
      .insertInto('session_defaults')
      .values({
        tenant_id: tenant.tenantId,
        project_id: ids.project,
        job_type_id: ids.type,
        cwd: 'C:\\Code\\clickmax',
        machine_id: ids.machine,
        start_commands: JSON.stringify([]),
        updated_by: tenant.human.id,
      })
      .execute()
  const runOf = (id: string) =>
    t.admin
      .selectFrom('runs as r')
      .innerJoin('jobs as j', 'j.id', 'r.job_id')
      .select(['j.cwd', 'j.args'])
      .where('r.id', '=', id)
      .executeTakeFirstOrThrow()
  const finish = (id: string, state: 'finished' | 'failed') =>
    t.admin.updateTable('runs').set({ state, finished_at: new Date() }).where('id', '=', id).execute()
  const typeOf = (id: string) =>
    t.admin
      .selectFrom('runs as r')
      .innerJoin('jobs as j', 'j.id', 'r.job_id')
      .innerJoin('job_types as jt', 'jt.id', 'r.job_type_id')
      .select(['jt.key', 'j.env'])
      .where('r.id', '=', id)
      .executeTakeFirstOrThrow()
  return { ctx, withDefaults, runOf, finish, typeOf }
}

test('a slot needs the project folder, queues its first refresh outside the folder and refuses a second verb meanwhile', async () => {
  const s = await setup()
  await assert.rejects(createSlot(s.ctx, projectKey, { name: 'a' }), { code: 'DR341' })
  await s.withDefaults()

  const created = await createSlot(s.ctx, projectKey, { name: 'a', profile: 'web' })
  const run = await s.runOf(created.run)
  assert.equal(run.cwd, 'C:\\Code\\clickmax')
  assert.deepEqual(run.args, ['refresh', 'a'])
  const [card] = (await slotsView(s.ctx, projectKey)).slots
  assert.equal(card.path, 'C:\\Code\\WorkTree\\slot-a')
  assert.equal(card.state, 'refreshing')
  assert.equal(card.busy, 'refresh')
  await assert.rejects(startVerb(s.ctx, projectKey, 'a', 'start'), { code: 'DR340' })

  await s.finish(created.run, 'finished')
  await reportSlot(s.ctx, projectKey, 'a', {
    verb: 'refresh',
    state: 'ready',
    preparedAt: Date.now(),
    prepHead: 'abc',
    templateDb: 'clickmax_v2_lane6_tpl',
    health: health({ head: 'abc', behind: 0 }),
  })
  const ready = (await slotsView(s.ctx, projectKey)).slots[0]
  assert.equal(ready.templateDb, 'clickmax_v2_lane6_tpl')
  assert.equal(ready.state, 'ready')
  assert.equal(ready.busy, null)
  assert.equal(ready.health?.marker.fresh, true)
  assert.equal(ready.action?.ok, true)

  // Once it exists, a verb runs inside the slot's folder.
  const started = await startVerb(s.ctx, projectKey, 'a', 'start')
  assert.equal((await s.runOf(started.run)).cwd, 'C:\\Code\\WorkTree\\slot-a')
  await s.finish(started.run, 'finished')

  // A reading with local changes refuses a plain delete (the screen reopens the modal with force); force queues it.
  const dirty = health({ head: 'abc', behind: 0 })
  dirty.worktree = { ...dirty.worktree, clean: false, changes: 2 }
  await reportSlot(s.ctx, projectKey, 'a', { verb: 'health', health: dirty })
  await assert.rejects(startVerb(s.ctx, projectKey, 'a', 'delete'), { code: 'DR342' })
  const forced = await startVerb(s.ctx, projectKey, 'a', 'delete', { force: true })
  assert.deepEqual((await s.runOf(forced.run)).args, ['delete', 'a', '--force'])
})

test('only a lane DB of lane 1 or above is ever cloned over or dropped', () => {
  assert.equal(templateDbName('clickmax_v2_lane6'), 'clickmax_v2_lane6_tpl')
  assert.equal(laneDbOfTemplate('clickmax_v2_lane12_tpl'), 'clickmax_v2_lane12')
  for (const db of ['clickmax_v2', 'clickmax_v2_lane0', 'clickmax_v2_test', 'x"; drop database y; --_lane1'])
    assert.throws(() => templateDbName(db), /SLOT_DB_UNSAFE/)
  assert.throws(() => laneDbOfTemplate('clickmax_v2_tpl'), /SLOT_DB_UNSAFE/)
})

test('the tick refreshes a slot behind its base only with nothing in the way, and a failed one an hour after it failed', async () => {
  const s = await setup()
  await s.withDefaults()
  const now = Date.now()
  for (const name of ['behind', 'blocked', 'broken']) {
    const created = await createSlot(s.ctx, projectKey, { name })
    await s.finish(created.run, 'finished')
  }
  await reportSlot(s.ctx, projectKey, 'behind', {
    verb: 'refresh',
    state: 'ready',
    prepHead: 'a',
    health: health({ head: 'a', behind: 3 }),
  })
  await reportSlot(s.ctx, projectKey, 'blocked', {
    verb: 'refresh',
    state: 'ready',
    prepHead: 'a',
    health: health({ head: 'a', behind: 3, blocker: '2 alterações locais' }),
  })
  await reportSlot(s.ctx, projectKey, 'broken', { verb: 'refresh', state: 'failed', lastError: 'install failed' })
  // A health reading after the failure does not move the retry.
  await reportSlot(s.ctx, projectKey, 'broken', { verb: 'health', health: health({ head: 'a', behind: 0 }) })

  const soon = await tickSlots(s.ctx, projectKey, now + 11 * MINUTE)
  assert.deepEqual(soon.queued.map((q) => `${q.verb} ${q.name}`).sort(), [
    'health blocked',
    'health broken',
    'refresh behind',
  ])
})

test('a failed refresh is retried once the hour since it failed has passed', async () => {
  const s = await setup()
  await s.withDefaults()
  const created = await createSlot(s.ctx, projectKey, { name: 'broken' })
  await s.finish(created.run, 'failed')
  await reportSlot(s.ctx, projectKey, 'broken', { verb: 'refresh', state: 'failed', lastError: 'install failed' })
  const later = await tickSlots(s.ctx, projectKey, Date.now() + 61 * MINUTE)
  assert.deepEqual(later.queued, [{ name: 'broken', verb: 'refresh' }])
})

test('stop and health run as work-slot-light when the project has it, with the template-DB variables of work-slot', async () => {
  const s = await setup()
  await s.withDefaults()
  const created = await createSlot(s.ctx, projectKey, { name: 'a' })
  await s.finish(created.run, 'finished')
  // Without the light type every verb stays on work-slot.
  const before = await startVerb(s.ctx, projectKey, 'a', 'stop')
  assert.equal((await s.typeOf(before.run)).key, SLOT_JOB_TYPE)
  await s.finish(before.run, 'finished')

  await putJobType(s.ctx, projectKey, {
    key: SLOT_JOB_TYPE,
    command: { program: 'devrounds', args: ['slot', 'exec'] },
    args_from_job: true,
    env_set: { DEVROUNDS_SLOT_PG_CONTAINER: 'pg', OTHER: 'x' },
  })
  await putJobType(s.ctx, projectKey, {
    key: SLOT_LIGHT_JOB_TYPE,
    command: { program: 'devrounds', args: ['slot', 'exec'] },
    args_from_job: true,
    job_env: ['DEVROUNDS_SLOT_PG_CONTAINER'],
  })
  const stop = await startVerb(s.ctx, projectKey, 'a', 'stop')
  const light = await s.typeOf(stop.run)
  assert.equal(light.key, SLOT_LIGHT_JOB_TYPE)
  assert.deepEqual(light.env, { DEVROUNDS_SLOT_PG_CONTAINER: 'pg' })
  await s.finish(stop.run, 'finished')
  assert.equal((await s.typeOf((await startVerb(s.ctx, projectKey, 'a', 'refresh')).run)).key, SLOT_JOB_TYPE)
})
