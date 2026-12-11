import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { buildServer } from '../api/server.ts'
import { createToken } from '../auth/tokens.ts'
import { runCli } from '../cli/commands.ts'
import { DevRoundsError } from '../errors/error.ts'
import { putJobType } from '../job-types/service.ts'
import { createPairingCode, PairingLimiter, redeemPairingCode } from '../machines/pairing.ts'
import { revokeMachine } from '../machines/service.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { putQueue } from '../queues/service.ts'
import { claimRun } from '../scheduler/claim.ts'
import { withTenant } from '../tenancy/scope.ts'
import { TEST_DATABASE_URL, testDb } from '../test-support/db.ts'
import type { BatchInput } from './batch-file.ts'
import { batchView, enqueueRun, submitBatch } from './enqueue.ts'
import { settleJob } from './outcome.ts'

const projectKey = 'devrounds'

const notFound = (kind: string) => (err: unknown) =>
  err instanceof DevRoundsError && err.code === 'DR201' && err.data.kind === kind

// A tenant with project `devrounds`, job types `check` and `lint`, and machine `build-01` paired.
async function setup() {
  const t = await testDb()
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(ctx, { key: projectKey, name: 'DevRounds' })
  for (const key of ['check', 'lint']) {
    await putJobType(ctx, projectKey, { key, command: { program: 'pnpm', args: [key] } })
  }
  const { code } = await createPairingCode(ctx, 'build-01')
  await redeemPairingCode(t.db, new PairingLimiter(), code, { os: 'windows', version: '0.1.0' }, '127.0.0.1')
  return { t, tenant, ctx }
}

const DAY_MS = 24 * 60 * 60 * 1000

// Ends run `runId` `ageMs` ago, as the executor's last event would; `cachedFrom` makes it a cache hit itself.
async function end(
  t: Awaited<ReturnType<typeof testDb>>,
  runId: string,
  o: { state?: 'finished' | 'failed'; ageMs?: number; cachedFrom?: string } = {},
) {
  await t.admin
    .updateTable('runs')
    .set({
      state: o.state ?? 'finished',
      failure_class: o.state === 'failed' ? 'check_red' : null,
      finished_at: new Date(Date.now() - (o.ageMs ?? 0)),
      cached_from_run_id: o.cachedFrom ?? null,
    })
    .where('id', '=', runId)
    .execute()
}

const DIAMOND: BatchInput = {
  jobs: [
    { ref: 'a', job_type: 'check', cwd: 'C:\\work' },
    { ref: 'b', job_type: 'lint', cwd: 'C:\\work', depends_on: ['a'] },
    { ref: 'c', job_type: 'check', cwd: 'C:\\work', depends_on: ['a'] },
    { ref: 'd', job_type: 'lint', cwd: 'C:\\work', depends_on: ['b', 'c'], machine: 'build-01' },
  ],
}

test('a batch creates one queued run per job, attempt 1, cause first, in the default queue, and the dependency edges', async () => {
  const { t, ctx } = await setup()
  const batch = await submitBatch(ctx, projectKey, DIAMOND)
  assert.deepEqual(
    batch.jobs.map((j) => [j.ref, j.jobType, j.state]),
    [
      ['a', 'check', 'open'],
      ['b', 'lint', 'open'],
      ['c', 'check', 'open'],
      ['d', 'lint', 'open'],
    ],
  )
  assert.deepEqual(await batchView(ctx, projectKey, batch.id), batch)

  const runs = await t.admin
    .selectFrom('runs as r')
    .innerJoin('jobs as j', 'j.id', 'r.job_id')
    .innerJoin('queues as q', 'q.id', 'j.queue_id')
    .leftJoin('machines as m', 'm.id', 'j.machine_id')
    .select(['j.ref', 'r.id', 'r.state', 'r.attempt', 'r.cause', 'r.machine_id', 'q.key as queue', 'm.name as pin'])
    .where('j.batch_id', '=', batch.id)
    .orderBy('j.ref')
    .execute()
  assert.deepEqual(
    runs.map((r) => [r.ref, r.state, r.attempt, r.cause, r.machine_id, r.queue, r.pin]),
    [
      ['a', 'queued', 1, 'first', null, 'default', null],
      ['b', 'queued', 1, 'first', null, 'default', null],
      ['c', 'queued', 1, 'first', null, 'default', null],
      ['d', 'queued', 1, 'first', null, 'default', 'build-01'],
    ],
  )
  assert.deepEqual(
    runs.map((r) => r.id),
    batch.jobs.map((j) => j.runId),
  )

  const edges = await t.admin
    .selectFrom('job_dependencies as e')
    .innerJoin('jobs as j', 'j.id', 'e.job_id')
    .innerJoin('jobs as d', 'd.id', 'e.depends_on_job_id')
    .select(['j.ref as job', 'd.ref as dependsOn'])
    .where('j.batch_id', '=', batch.id)
    .orderBy(['j.ref', 'd.ref'])
    .execute()
  assert.deepEqual(
    edges.map((e) => `${e.job}→${e.dependsOn}`),
    ['b→a', 'c→a', 'd→b', 'd→c'],
  )
})

test('a batch with a cycle inserts nothing', async () => {
  const { t, tenant, ctx } = await setup()
  const cyclic: BatchInput = {
    jobs: [
      { ref: 'a', job_type: 'check', cwd: 'C:\\work', depends_on: ['b'] },
      { ref: 'b', job_type: 'check', cwd: 'C:\\work', depends_on: ['a'] },
    ],
  }
  await assert.rejects(
    submitBatch(ctx, projectKey, cyclic),
    (err: unknown) => err instanceof DevRoundsError && err.code === 'DR152' && err.data.cycle === 'a → b → a',
  )
  for (const table of ['job_batches', 'jobs', 'runs', 'job_dependencies', 'queues'] as const) {
    const rows = await t.admin.selectFrom(table).select('tenant_id').where('tenant_id', '=', tenant.tenantId).execute()
    assert.equal(rows.length, 0, table)
  }
})

test('a job type not listed by the queue answers DR153', async () => {
  const { ctx } = await setup()
  await putQueue(ctx, projectKey, { key: 'fast', jobTypes: ['lint'] })
  await assert.rejects(
    submitBatch(ctx, projectKey, { jobs: [{ ref: 'a', job_type: 'check', cwd: 'C:\\work', queue: 'fast' }] }),
    (err: unknown) =>
      err instanceof DevRoundsError &&
      err.code === 'DR153' &&
      err.data.jobType === 'check' &&
      err.data.queue === 'fast',
  )
  // The listed job type is accepted on that queue.
  const view = await enqueueRun(ctx, { projectKey, jobTypeKey: 'lint', cwd: 'C:\\work', queueKey: 'fast' })
  assert.equal(view.queue, 'fast')
})

const DR101At = (path: string, reason: string) => (err: unknown) =>
  err instanceof DevRoundsError && err.code === 'DR101' && err.data.path === path && err.data.reason === reason

test('job args on a job type without args_from_job answer DR101 at /jobs/0/args', async () => {
  const { ctx } = await setup()
  await assert.rejects(
    submitBatch(ctx, projectKey, { jobs: [{ ref: 'a', job_type: 'check', cwd: 'C:\\work', args: ['--x'] }] }),
    DR101At('/jobs/0/args', 'job type check does not take job args (args_from_job)'),
  )
})

test('an env name outside job_env answers DR101 at /jobs/1/env/OTHER and inserts nothing', async () => {
  const { t, tenant, ctx } = await setup()
  await putJobType(ctx, projectKey, { key: 'test', command: { program: 'node' }, job_env: ['DB_NAME'] })
  const batch: BatchInput = {
    jobs: [
      { ref: 'a', job_type: 'test', cwd: 'C:\\work', env: { DB_NAME: 'one' } },
      { ref: 'b', job_type: 'test', cwd: 'C:\\work', env: { DB_NAME: 'two', OTHER: 'x' } },
    ],
  }
  await assert.rejects(
    submitBatch(ctx, projectKey, batch),
    DR101At('/jobs/1/env/OTHER', 'job type test does not let a job set OTHER (job_env)'),
  )
  for (const table of ['job_batches', 'jobs', 'runs'] as const) {
    const rows = await t.admin.selectFrom(table).select('tenant_id').where('tenant_id', '=', tenant.tenantId).execute()
    assert.equal(rows.length, 0, table)
  }
})

test('two env names differing only by case answer DR101 at the second', async () => {
  const { ctx } = await setup()
  await putJobType(ctx, projectKey, { key: 'test', command: { program: 'node' }, job_env: ['DB_NAME'] })
  await assert.rejects(
    enqueueRun(ctx, { projectKey, jobTypeKey: 'test', cwd: 'C:\\work', env: { DB_NAME: 'a', db_name: 'b' } }),
    DR101At('/env/db_name', 'set twice, names differing only by case'),
  )
})

test('db_name is accepted when job_env lists DB_NAME', async () => {
  const { t, ctx } = await setup()
  await putJobType(ctx, projectKey, {
    key: 'test',
    command: { program: 'node' },
    args_from_job: true,
    job_env: ['DB_NAME'],
  })
  const view = await enqueueRun(ctx, {
    projectKey,
    jobTypeKey: 'test',
    cwd: 'C:\\work',
    args: ['--shard', '1'],
    env: { db_name: 'devrounds_test_1' },
  })
  const job = await t.admin
    .selectFrom('runs')
    .innerJoin('jobs', 'jobs.id', 'runs.job_id')
    .select(['jobs.args', 'jobs.env'])
    .where('runs.id', '=', view.id)
    .executeTakeFirstOrThrow()
  assert.deepEqual(job, { args: ['--shard', '1'], env: { db_name: 'devrounds_test_1' } })
})

test('an unknown queue answers DR201 kind queue', async () => {
  const { ctx } = await setup()
  await assert.rejects(
    enqueueRun(ctx, { projectKey, jobTypeKey: 'check', cwd: 'C:\\work', queueKey: 'nightly' }),
    notFound('queue'),
  )
})

test('a pinned machine that is revoked answers DR201 kind machine', async () => {
  const { ctx } = await setup()
  await revokeMachine(ctx, 'build-01')
  await assert.rejects(
    submitBatch(ctx, projectKey, { jobs: [{ ref: 'a', job_type: 'check', cwd: 'C:\\work', machine: 'build-01' }] }),
    notFound('machine'),
  )
})

test('a batch of another tenant is not found (DR201)', async () => {
  const { ctx } = await setup()
  const other = await setup()
  const batch = await submitBatch(ctx, projectKey, DIAMOND)
  await assert.rejects(batchView(other.ctx, projectKey, batch.id), notFound('batch'))
  await assert.rejects(batchView(ctx, projectKey, 'not-a-uuid'), notFound('batch'))
})

test('enqueue notifies devrounds_scheduler with the tenant id after commit', async () => {
  const { t, tenant, ctx } = await setup()
  const listener = new pg.Client({ connectionString: TEST_DATABASE_URL })
  await listener.connect()
  try {
    const payloads: string[] = []
    listener.on('notification', (n) => {
      if (n.channel === 'devrounds_scheduler' && n.payload === tenant.tenantId) payloads.push(n.payload)
    })
    await listener.query('listen devrounds_scheduler')
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let enqueued: () => void = () => {}
    const ready = new Promise<void>((resolve) => {
      enqueued = resolve
    })
    // The transaction stays open after the enqueue until the test releases it.
    const committed = withTenant(t.db, tenant.tenantId, async (trx) => {
      const view = await enqueueRun({ ...ctx, trx }, { projectKey, jobTypeKey: 'check', cwd: 'C:\\work' })
      assert.equal(view.state, 'queued')
      assert.equal(view.machine, null)
      assert.equal(view.cause, 'first')
      enqueued()
      await held
    })
    await ready
    await sleep(200)
    assert.deepEqual(payloads, [], 'nothing is delivered before the commit')
    release()
    await committed
    const deadline = Date.now() + 5000
    while (payloads.length === 0 && Date.now() < deadline) await sleep(20)
    assert.deepEqual(payloads, [tenant.tenantId])
  } finally {
    await listener.end()
  }
})

test('queue set, batch submit and batch show through the CLI and the API', async () => {
  const { t, tenant } = await setup()
  const app = buildServer({ db: t.db, logger: false })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const scratchRoot = join(fileURLToPath(new URL('../../../', import.meta.url)), '.superpowers', 'tmp')
  await mkdir(scratchRoot, { recursive: true })
  const scratch = await mkdtemp(join(scratchRoot, 'batch-'))
  try {
    const env = {
      DEVROUNDS_URL: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`,
      DEVROUNDS_TOKEN: await createToken(t.admin, tenant.tenantId, 'human', 'human'),
      DEVROUNDS_PROJECT: projectKey,
    }
    const cli = (...argv: string[]) => runCli(argv, { env, configPath: join(scratch, 'config.json') })

    const set = await cli(
      'queue',
      'set',
      'fast',
      '--priority',
      '-1',
      '--concurrency',
      '2',
      '--machine-concurrency',
      '1',
      '--job-types',
      'check, lint',
    )
    assert.equal(set.exitCode, 0, set.stderr)
    assert.match(set.stdout, /^fast {2}priority -1 · concurrency 2 · per machine 1 · job types check, lint · depth 0 /)
    const cleared = await cli(
      'queue',
      'set',
      'fast',
      '--concurrency',
      'none',
      '--machine-concurrency',
      'none',
      '--job-types',
      'none',
    )
    assert.match(cleared.stdout, /^fast {2}priority -1 · concurrency none · per machine none · job types any · /)
    // Only `none` empties the list; a stray separator is a typo, not "every job type".
    for (const empty of [',', ' ']) {
      const typo = await cli('queue', 'set', 'fast', '--job-types', empty)
      assert.equal(typo.exitCode, 2, typo.stdout)
      assert.match(typo.stderr + typo.stdout, /DR101.*--job-types/)
    }

    const file = join(scratch, 'batch.yaml')
    await writeFile(
      file,
      'jobs:\n  - { ref: a, job_type: check, cwd: C:/w, queue: fast }\n  - { ref: b, job_type: lint, cwd: C:/w, depends_on: [a] }\n',
    )
    const submitted = await cli('batch', 'submit', file)
    assert.equal(submitted.exitCode, 0, submitted.stderr)
    const lines = submitted.stdout.trimEnd().split('\n')
    assert.match(lines[0], /^a {2}open · check · run [0-9a-f-]{36}$/)
    assert.match(lines[1], /^b {2}open · lint · run [0-9a-f-]{36}$/)
    const id = /^next: devrounds batch show ([0-9a-f-]{36})$/.exec(lines[2])?.[1] as string
    assert.ok(id, submitted.stdout)

    // A failed job prints before the rest, and the next step reads its run.
    await t.admin
      .updateTable('jobs')
      .set({ state: 'failed' })
      .where('batch_id', '=', id)
      .where('ref', '=', 'b')
      .execute()
    const shown = await cli('batch', 'show', id)
    const shownLines = shown.stdout.trimEnd().split('\n')
    assert.match(shownLines[0], /^b {2}failed · lint · run /)
    assert.equal(shownLines[1], `batch ${id} · 2 jobs`)
    assert.match(shownLines[2], /^a {2}open · check/)
    assert.match(shownLines[3], /^next: devrounds run show [0-9a-f-]{36}$/)

    const list = await cli('queue', 'list')
    assert.match(list.stdout, /^fast {2}priority -1 · .* · depth 1 · in flight 0 · /m)
    assert.match(list.stdout, /^default {2}priority 0 · .* · depth 1 · in flight 0 · /m)
    assert.match(list.stdout, /^next: devrounds batch submit <file\.yaml>$/m)

    const noValue = await cli('run', 'start', 'check', '--cwd', 'C:/w', '--env', 'DB_NAME')
    assert.equal(noValue.exitCode, 2, noValue.stdout)
    assert.match(noValue.stderr + noValue.stdout, /DR101.*--env/)
    const notAllowed = await cli('run', 'start', 'check', '--cwd', 'C:/w', '--arg=--shard', '--env', 'DB_NAME=x')
    assert.equal(notAllowed.exitCode, 2, notAllowed.stdout)
    assert.match(notAllowed.stderr + notAllowed.stdout, /DR101.*\/args/)

    const bad = await cli('batch', 'submit', file.replace('batch.yaml', 'missing.yaml'))
    assert.equal(bad.exitCode, 2, bad.stderr)
  } finally {
    await app.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

test('a job whose cache_key matches a finished run of its job type ends finished at submit, cached from that run', async () => {
  const { t, ctx } = await setup()
  const source = await enqueueRun(ctx, { projectKey, jobTypeKey: 'check', cwd: 'C:work', cacheKey: 'tree-1' })
  assert.equal(source.cachedFrom, null)
  await end(t, source.id)

  const hit = await enqueueRun(ctx, { projectKey, jobTypeKey: 'check', cwd: 'C:work', cacheKey: 'tree-1' })
  assert.deepEqual([hit.state, hit.cachedFrom], ['finished', source.id])
  assert.ok(hit.timeline.finishedAt)
  // Nothing ran: no machine, no offer, no start, no exit.
  assert.deepEqual(
    [hit.machine, hit.timeline.offeredAt, hit.timeline.startedAt, hit.outcome.exitCode],
    [null, null, null, null],
  )
  const job = await t.admin
    .selectFrom('runs')
    .innerJoin('jobs', 'jobs.id', 'runs.job_id')
    .select(['jobs.state', 'jobs.cache_key'])
    .where('runs.id', '=', hit.id)
    .executeTakeFirstOrThrow()
  assert.deepEqual(job, { state: 'finished', cache_key: 'tree-1' })

  const batch = await submitBatch(ctx, projectKey, {
    jobs: [
      { ref: 'a', job_type: 'check', cwd: 'C:work', cache_key: 'tree-1' },
      { ref: 'b', job_type: 'check', cwd: 'C:work', cache_key: 'tree-2' },
    ],
  })
  assert.deepEqual(
    batch.jobs.map((j) => [j.ref, j.state, j.cachedFrom]),
    [
      ['a', 'finished', source.id],
      ['b', 'open', null],
    ],
  )
})

test('its dependents are claimable at once', async () => {
  const { t, tenant, ctx } = await setup()
  const source = await enqueueRun(ctx, { projectKey, jobTypeKey: 'check', cwd: 'C:work', cacheKey: 'tree-1' })
  await end(t, source.id)
  const batch = await submitBatch(ctx, projectKey, {
    jobs: [
      { ref: 'a', job_type: 'check', cwd: 'C:work', cache_key: 'tree-1' },
      { ref: 'b', job_type: 'lint', cwd: 'C:work', depends_on: ['a'] },
    ],
  })
  const machine = await t.admin
    .selectFrom('machines')
    .select('id')
    .where('tenant_id', '=', tenant.tenantId)
    .executeTakeFirstOrThrow()
  const claimed = await withTenant(t.db, tenant.tenantId, (trx) =>
    claimRun(trx, machine.id, { freeBytes: 64n << 30n, reserveBytes: 0n, offerTimeoutS: 120 }),
  )
  assert.equal(claimed?.runId, batch.jobs.find((j) => j.ref === 'b')?.runId)
})

test('a failed source, a cached source, a source older than 7 days, another job type and another project are no hit', async () => {
  const { t, ctx } = await setup()
  const start = (cacheKey: string, jobTypeKey = 'check', key = projectKey) =>
    enqueueRun(ctx, { projectKey: key, jobTypeKey, cwd: 'C:work', cacheKey })

  await end(t, (await start('failed')).id, { state: 'failed' })
  // The cache hit is the only run of its key in the window; the run it came from is past it.
  const past = await start('cached')
  await end(t, past.id, { ageMs: 8 * DAY_MS })
  await end(t, (await start('cached')).id, { cachedFrom: past.id })
  await end(t, (await start('old')).id, { ageMs: 7 * DAY_MS + 60_000 })
  await end(t, (await start('other-type', 'lint')).id)
  await createProject(ctx, { key: 'other', name: 'Other' })
  await putJobType(ctx, 'other', { key: 'check', command: { program: 'pnpm', args: ['check'] } })
  await end(t, (await start('other-project', 'check', 'other')).id)

  for (const key of ['failed', 'cached', 'old', 'other-type', 'other-project']) {
    const view = await start(key)
    assert.deepEqual([key, view.state, view.cachedFrom], [key, 'queued', null])
  }
})

test('a job type put with the same values keeps its cache, a changed one ends it', async () => {
  const { t, ctx } = await setup()
  const start = () => enqueueRun(ctx, { projectKey, jobTypeKey: 'check', cwd: 'C:work', cacheKey: 'tree-1' })
  const source = await start()
  await end(t, source.id)
  await putJobType(ctx, projectKey, { key: 'check', command: { program: 'pnpm', args: ['check'] } })
  assert.equal((await start()).cachedFrom, source.id)
  await putJobType(ctx, projectKey, { key: 'check', command: { program: 'pnpm', args: ['check', '--strict'] } })
  assert.deepEqual([(await start()).cachedFrom], [null])
})

test('the newest of two sources is chosen', async () => {
  const { t, ctx } = await setup()
  const start = () => enqueueRun(ctx, { projectKey, jobTypeKey: 'check', cwd: 'C:work', cacheKey: 'tree-1' })
  const first = await start()
  const second = await start()
  // The run queued first finished last: finished_at decides, not queued_at.
  await end(t, first.id, { ageMs: 60_000 })
  await end(t, second.id, { ageMs: DAY_MS })
  assert.equal((await start()).cachedFrom, first.id)
})

// A source run of `cacheKey` for job type `check`, finished now.
async function source(t: Awaited<ReturnType<typeof testDb>>, ctx: Ctx, cacheKey: string) {
  const view = await enqueueRun(ctx, { projectKey, jobTypeKey: 'check', cwd: 'C:work', cacheKey })
  await end(t, view.id)
  return view.id
}

// Offers the next claimable run of the tenant on build-01 (with room for anything), or null.
async function claimNext(t: Awaited<ReturnType<typeof testDb>>, tenantId: string) {
  const machine = await t.admin
    .selectFrom('machines')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .executeTakeFirstOrThrow()
  const claimed = await withTenant(t.db, tenantId, (trx) =>
    claimRun(trx, machine.id, { freeBytes: 64n << 30n, reserveBytes: 0n, offerTimeoutS: 120 }),
  )
  return claimed?.runId ?? null
}

test('a job behind a job that runs is no hit: it waits, and a red dependency skips it and its dependents', async () => {
  const { t, tenant, ctx } = await setup()
  await source(t, ctx, 'tree-c')
  // Every earlier run is ended, so only this batch can be claimed.
  const batch = await submitBatch(ctx, projectKey, {
    jobs: [
      { ref: 'a', job_type: 'lint', cwd: 'C:work' },
      { ref: 'c', job_type: 'check', cwd: 'C:work', cache_key: 'tree-c', depends_on: ['a'] },
      { ref: 'd', job_type: 'lint', cwd: 'C:work', depends_on: ['c'] },
    ],
  })
  const runOf = (ref: string) => batch.jobs.find((j) => j.ref === ref)?.runId as string
  assert.deepEqual(
    batch.jobs.map((j) => [j.ref, j.state, j.cachedFrom]),
    [
      ['a', 'open', null],
      ['c', 'open', null],
      ['d', 'open', null],
    ],
  )
  assert.equal(await claimNext(t, tenant.tenantId), runOf('a'))
  assert.equal(await claimNext(t, tenant.tenantId), null, 'c and d wait for a')

  await withTenant(t.db, tenant.tenantId, async (trx) => {
    await trx
      .updateTable('runs')
      .set({ state: 'failed', failure_class: 'check_red', finished_at: new Date() })
      .where('id', '=', runOf('a'))
      .execute()
    await settleJob(trx, tenant.tenantId, runOf('a'))
  })
  const after = await batchView(ctx, projectKey, batch.id)
  assert.deepEqual(
    after.jobs.map((j) => [j.ref, j.state]),
    [
      ['a', 'failed'],
      ['c', 'skipped'],
      ['d', 'skipped'],
    ],
  )
})

test('a chain of hits ends at submit and the job after it is claimable at once', async () => {
  const { t, tenant, ctx } = await setup()
  const sourceA = await source(t, ctx, 'tree-a')
  const sourceC = await source(t, ctx, 'tree-c')
  const batch = await submitBatch(ctx, projectKey, {
    jobs: [
      { ref: 'a', job_type: 'check', cwd: 'C:work', cache_key: 'tree-a' },
      { ref: 'c', job_type: 'check', cwd: 'C:work', cache_key: 'tree-c', depends_on: ['a'] },
      { ref: 'd', job_type: 'lint', cwd: 'C:work', depends_on: ['c'] },
    ],
  })
  assert.deepEqual(
    batch.jobs.map((j) => [j.ref, j.state, j.cachedFrom]),
    [
      ['a', 'finished', sourceA],
      ['c', 'finished', sourceC],
      ['d', 'open', null],
    ],
  )
  assert.equal(await claimNext(t, tenant.tenantId), batch.jobs.find((j) => j.ref === 'd')?.runId)
})
