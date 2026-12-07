import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'
import type { DevRoundsError } from '../errors/error.ts'
import { putJobType } from '../job-types/service.ts'
import { createPairingCode } from '../machines/pairing.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { type LogCtx, readRunLog, type SegmentInput, segmentFile, storeSegment } from '../runs/log-store.ts'
import { createRun } from '../runs/record.ts'
import { type TestDb, testDb } from '../test-support/db.ts'
import { RequestRateLimiter } from './limits.ts'
import { withTenant } from './scope.ts'

// Why this test: a limit that stops holding is silent (nothing fails, a tenant just uses more than it was given), and
// log trimming deletes files, so a slip there loses output or keeps it past the budget.

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

let t: TestDb
let scratch: string

before(async () => {
  t = await testDb()
  await mkdir(join(REPO_ROOT, '.superpowers', 'tmp'), { recursive: true })
  scratch = await mkdtemp(join(REPO_ROOT, '.superpowers', 'tmp', 'limits-'))
})

after(() => rm(scratch, { recursive: true, force: true }))

async function setLimit(tenantId: string, key: string, max: number) {
  await t.admin.insertInto('tenant_limits').values({ tenant_id: tenantId, key, max }).execute()
}

test('only the owner side sets a limit, and over it the answer is DR367 with limit, used and max', async () => {
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: tenant.human }
  await assert.rejects(
    withTenant(t.db, tenant.tenantId, (trx) =>
      trx.insertInto('tenant_limits').values({ tenant_id: tenant.tenantId, key: 'machines', max: 1000 }).execute(),
    ),
    /permission denied/,
  )

  await createPairingCode(ctx, 'build-01')
  await setLimit(tenant.tenantId, 'machines', 1)
  await assert.rejects(createPairingCode(ctx, 'build-02'), (err: DevRoundsError) => {
    assert.equal(err.code, 'DR367')
    assert.deepEqual(err.data, { limit: 'machines', used: '1', max: '1' })
    return true
  })
})

test('requests over api_requests_per_min are DR367 until the minute turns', async () => {
  const tenant = await t.newTenant()
  await setLimit(tenant.tenantId, 'api_requests_per_min', 2)
  let now = 1_000_000
  const limiter = new RequestRateLimiter(t.db, () => now)
  await limiter.hit(tenant.tenantId)
  await limiter.hit(tenant.tenantId)
  await assert.rejects(limiter.hit(tenant.tenantId), (err: DevRoundsError) => err.code === 'DR367')
  now += 60_000
  await limiter.hit(tenant.tenantId)
})

function segment(from: number, to: number): SegmentInput {
  const lines = []
  for (let seq = from; seq <= to; seq++) {
    const text = `line ${seq} ${randomBytes(16).toString('hex')}`
    lines.push(JSON.stringify({ run: 'r', seq, timestamp_ms: 1_700_000_000_000 + seq, text, level: null }))
  }
  const compressed = zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`))
  return { first_seq: from, last_seq: to, records: to - from + 1, zstd_base64: compressed.toString('base64') }
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

test('past the daily log budget a run keeps its start and its last segment, and is not stopped', async () => {
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: tenant.human }
  await createProject(ctx, { key: 'devrounds', name: 'DevRounds' })
  await putJobType(ctx, 'devrounds', {
    key: 'check',
    command: { program: 'pnpm', args: ['check'] },
    env: ['PATH'],
    timeout_s: 600,
  })
  const machineId = await withTenant(t.db, tenant.tenantId, async (trx) => {
    const row = await trx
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
    return row.id
  })
  const run = await createRun(ctx, {
    projectKey: 'devrounds',
    jobTypeKey: 'check',
    machineName: 'build-01',
    cwd: 'C:\\work',
  })
  const logCtx: LogCtx = { db: t.db, tenantId: tenant.tenantId, logsRoot: join(scratch, 'logs') }
  const first = segment(1, 3)
  // Room for the first segment only.
  await setLimit(tenant.tenantId, 'log_bytes_per_day', Buffer.from(first.zstd_base64, 'base64').length + 8)

  await storeSegment(logCtx, run.id, first, { machineId })
  await storeSegment(logCtx, run.id, segment(4, 6), { machineId })
  await storeSegment(logCtx, run.id, segment(7, 9), { machineId })
  await storeSegment(logCtx, run.id, segment(10, 12), { machineId })

  const rows = await t.admin
    .selectFrom('log_segments')
    .select(['first_seq', 'tail'])
    .where('run_id', '=', run.id)
    .orderBy('first_seq')
    .execute()
  assert.deepEqual(
    rows.map((row) => [row.first_seq, row.tail]),
    [
      ['1', false],
      ['10', true],
    ],
  )
  assert.equal(await exists(segmentFile(logCtx.logsRoot, tenant.tenantId, run.id, 4)), false)
  assert.equal(await exists(segmentFile(logCtx.logsRoot, tenant.tenantId, run.id, 10)), true)
  const read = await readRunLog(logCtx, run.id, { maxBytes: 16384 })
  assert.deepEqual(
    read.lines.map((line) => line.seq),
    [1, 2, 3, 10, 11, 12],
  )
  const after = await t.admin
    .selectFrom('runs')
    .select(['state', 'log_truncated', 'log_cursor'])
    .where('id', '=', run.id)
    .executeTakeFirstOrThrow()
  assert.equal(after.state, 'queued')
  assert.equal(after.log_truncated, true)
  assert.equal(after.log_cursor, '12')
  const usage = await t.admin
    .selectFrom('tenant_usage_daily')
    .select('log_bytes')
    .where('tenant_id', '=', tenant.tenantId)
    .executeTakeFirstOrThrow()
  const stored = await t.admin.selectFrom('log_segments').select('bytes').where('run_id', '=', run.id).execute()
  assert.equal(
    Number(usage.log_bytes),
    stored.reduce((sum, row) => sum + Number(row.bytes), 0),
  )
})
