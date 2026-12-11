import { createHash, randomBytes } from 'node:crypto'
import { type Static, Type } from '@sinclair/typebox'
import { sql } from 'kysely'
import type { ComputeEventKind, PoolProvider, ReleaseReason } from '../db/schema.ts'
import { fail } from '../errors/error.ts'
import { CODE_TTL_MS, MACHINE_NAME, requireHuman } from '../machines/pairing.ts'
import { type Ctx, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { failRevokedRuns } from '../runs/record.ts'
import { limitOf } from '../tenancy/limits.ts'
import { validate } from '../validate.ts'

// Compute pools (P6-T02, P6 design §2.C 13-17, §2R R8; tables in db/migrations/0089_compute_pools.ts). Only a human
// sets a pool (DR453): a pool spends machine time, and every pairing code minted for it carries the human who set it
// last, so an agent never mints the credential a machine pairs with.

const INT_MAX = 2147483647
// A container image a pool machine boots from must be pinned by digest: a tag can move under a pool between two
// machines, and the machines of one pool must be the same.
const PINNED_IMAGE = '^[a-z0-9][a-z0-9._/:-]{0,254}@sha256:[0-9a-f]{64}$'

export const PoolInput = Type.Object(
  {
    provider: Type.Union([Type.Literal('local'), Type.Literal('vps'), Type.Literal('vps-container')]),
    // vps-container only: the image a machine boots, its memory and its CPUs.
    image: Type.Optional(Type.String({ pattern: PINNED_IMAGE })),
    memoryMb: Type.Optional(Type.Integer({ minimum: 256, maximum: 65536 })),
    cpus: Type.Optional(Type.Integer({ minimum: 1, maximum: 64 })),
    min: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
    max: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
    idleReleaseS: Type.Optional(Type.Integer({ minimum: 60, maximum: INT_MAX })),
    maxLifetimeS: Type.Optional(Type.Integer({ minimum: 60, maximum: INT_MAX })),
    perJob: Type.Optional(Type.Boolean()),
    machineMinutesPerDay: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: INT_MAX }), Type.Null()])),
    enabled: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)
export type PoolInput = Static<typeof PoolInput>

export const POOL_KEY = '^[a-z0-9][a-z0-9-]{0,39}$'
// What a vps-container machine gets unless the pool says otherwise: inside devrounds.slice (4G max) two of them leave
// room for the host executor and its own runs.
export const DEFAULT_MEMORY_MB = 1536
export const DEFAULT_CPUS = 1

export type PoolSpec = { image?: string; memoryMb: number; cpus: number }

export type PoolRow = {
  id: string
  key: string
  provider: PoolProvider
  spec: PoolSpec
  min: number
  max: number
  idleReleaseS: number
  maxLifetimeS: number
  perJob: boolean
  machineMinutesPerDay: number | null
  enabled: boolean
  createdBy: string
}

export type PoolMachineView = {
  name: string
  provisionedAt: Date | null
  drainRequestedAt: Date | null
  releasedAt: Date | null
  releaseReason: ReleaseReason | null
  inFlight: number
}

export type PoolView = Omit<PoolRow, 'id' | 'createdBy'> & {
  createdBy: string
  updatedAt: Date
  // Machines not released, and codes minted and not yet redeemed (machines on their way).
  live: number
  provisioning: number
  minutesToday: number
}

type PoolDbRow = {
  id: string
  key: string
  provider: PoolProvider
  spec: unknown
  min: number
  max: number
  idle_release_s: number
  max_lifetime_s: number
  per_job: boolean
  machine_minutes_per_day: number | null
  enabled: boolean
  created_by: string
}

const POOL_COLUMNS = [
  'id',
  'key',
  'provider',
  'spec',
  'min',
  'max',
  'idle_release_s',
  'max_lifetime_s',
  'per_job',
  'machine_minutes_per_day',
  'enabled',
  'created_by',
] as const

function toPool(row: PoolDbRow): PoolRow {
  const spec = (row.spec ?? {}) as Partial<PoolSpec>
  return {
    id: row.id,
    key: row.key,
    provider: row.provider,
    spec: {
      ...(spec.image === undefined ? {} : { image: spec.image }),
      memoryMb: spec.memoryMb ?? DEFAULT_MEMORY_MB,
      cpus: spec.cpus ?? DEFAULT_CPUS,
    },
    min: row.min,
    max: row.max,
    idleReleaseS: row.idle_release_s,
    maxLifetimeS: row.max_lifetime_s,
    perJob: row.per_job,
    machineMinutesPerDay: row.machine_minutes_per_day,
    enabled: row.enabled,
    createdBy: row.created_by,
  }
}

export async function enabledPools(trx: Trx): Promise<PoolRow[]> {
  const rows = await trx.selectFrom('compute_pools').select(POOL_COLUMNS).where('enabled', '=', true).execute()
  return rows.map(toPool)
}

export async function findPool(trx: Trx, key: string): Promise<PoolRow> {
  const row = await trx.selectFrom('compute_pools').select(POOL_COLUMNS).where('key', '=', key).executeTakeFirst()
  return row ? toPool(row) : fail('DR201', { kind: 'pool', key })
}

/**
 * Creates pool `key` or replaces every field the input gives; an omitted field keeps its value (its default on
 * create). A vps-container pool needs a pinned image. The caller becomes the pool's `created_by`.
 *
 * `mode` splits the routes: POST /api/pools creates (DR101 when the key exists) and PUT /api/pools/:pool changes an
 * existing pool (DR201 when none), so a key named in a path never creates anything, as on every other route.
 */
// Async so a refused actor or input rejects the promise like every other failure, never throws before it exists.
export async function setPool(
  ctx: Ctx,
  key: string,
  input: PoolInput,
  mode: 'create' | 'update' | 'upsert' = 'upsert',
): Promise<PoolView> {
  requireHuman(ctx, 'set a compute pool')
  validate(Type.String({ pattern: POOL_KEY }), key)
  validate(PoolInput, input)
  return run(ctx, async (trx) => {
    const existing = await trx
      .selectFrom('compute_pools')
      .select(POOL_COLUMNS)
      .where('key', '=', key)
      .forNoKeyUpdate()
      .executeTakeFirst()
    if (mode === 'update' && !existing) fail('DR201', { kind: 'pool', key })
    if (mode === 'create' && existing) {
      fail('DR101', { path: '/key', reason: `pool ${key} exists; PUT /api/pools/${key} changes it` })
    }
    const before = existing ? toPool(existing) : undefined
    const spec: PoolSpec = {
      ...((input.image ?? before?.spec.image) === undefined ? {} : { image: input.image ?? before?.spec.image }),
      memoryMb: input.memoryMb ?? before?.spec.memoryMb ?? DEFAULT_MEMORY_MB,
      cpus: input.cpus ?? before?.spec.cpus ?? DEFAULT_CPUS,
    }
    if (input.provider === 'vps-container' && spec.image === undefined) {
      fail('DR101', {
        path: '/image',
        reason: 'a vps-container pool needs an image pinned by digest (name@sha256:...)',
      })
    }
    const min = input.min ?? before?.min ?? 0
    const max = input.max ?? before?.max ?? 2
    if (max < min) fail('DR101', { path: '/max', reason: `must be at least min (${min})` })
    const values = {
      provider: input.provider,
      spec: JSON.stringify(spec),
      min,
      max,
      idle_release_s: input.idleReleaseS ?? before?.idleReleaseS ?? 600,
      max_lifetime_s: input.maxLifetimeS ?? before?.maxLifetimeS ?? 14400,
      per_job: input.perJob ?? before?.perJob ?? false,
      machine_minutes_per_day:
        input.machineMinutesPerDay === undefined ? (before?.machineMinutesPerDay ?? null) : input.machineMinutesPerDay,
      enabled: input.enabled ?? before?.enabled ?? true,
      created_by: ctx.actor.id,
      updated_at: sql<Date>`now()`,
    }
    if (before) await trx.updateTable('compute_pools').set(values).where('id', '=', before.id).execute()
    else
      await trx
        .insertInto('compute_pools')
        .values({ tenant_id: ctx.tenantId, key, ...values })
        .execute()
    return (await poolViews(trx, key))[0]
  })
}

export function listPools(ctx: TenantCtx): Promise<PoolView[]> {
  return run(ctx, (trx) => poolViews(trx))
}

/** One pool with its machines not released (and the last day's released ones) and its latest events. */
export function showPool(
  ctx: TenantCtx,
  key: string,
): Promise<{
  pool: PoolView
  machines: PoolMachineView[]
  events: { kind: ComputeEventKind; machine: string | null; data: unknown; at: Date }[]
}> {
  return run(ctx, async (trx) => {
    const [pool] = await poolViews(trx, key)
    if (!pool) fail('DR201', { kind: 'pool', key })
    const { id } = await findPool(trx, key)
    const machines = await trx
      .selectFrom('machines as m')
      .select([
        'm.name',
        'm.provisioned_at',
        'm.drain_requested_at',
        'm.released_at',
        'm.release_reason',
        sql<string>`(select count(*) from runs r where r.machine_id = m.id
          and r.state in ('offered', 'admitted', 'running'))`.as('in_flight'),
      ])
      .where('m.pool_id', '=', id)
      .where((eb) =>
        eb.or([eb('m.released_at', 'is', null), eb('m.released_at', '>', sql<Date>`now() - interval '1 day'`)]),
      )
      .orderBy('m.provisioned_at', 'desc')
      .execute()
    const events = await trx
      .selectFrom('compute_events')
      .select(['kind', 'machine_name', 'data', 'at'])
      .where('pool_id', '=', id)
      .orderBy('at', 'desc')
      .limit(30)
      .execute()
    return {
      pool,
      machines: machines.map((m) => ({
        name: m.name,
        provisionedAt: m.provisioned_at,
        drainRequestedAt: m.drain_requested_at,
        releasedAt: m.released_at,
        releaseReason: m.release_reason,
        inFlight: Number(m.in_flight),
      })),
      events: events.map((e) => ({ kind: e.kind, machine: e.machine_name, data: e.data, at: e.at })),
    }
  })
}

async function poolViews(trx: Trx, key?: string): Promise<PoolView[]> {
  let query = trx
    .selectFrom('compute_pools as p')
    .innerJoin('members as mb', 'mb.id', 'p.created_by')
    .select([
      ...POOL_COLUMNS.map((c) => `p.${c}` as const),
      'mb.name as created_by_name',
      'p.updated_at',
      sql<string>`(select count(*) from machines m where m.pool_id = p.id and m.released_at is null
        and m.revoked_at is null)`.as('live'),
      sql<string>`(select count(*) from pairing_codes c where c.pool_id = p.id and c.used_at is null
        and c.expires_at > now())`.as('provisioning'),
    ])
    .orderBy('p.key')
  if (key !== undefined) query = query.where('p.key', '=', key)
  const rows = await query.execute()
  const views: PoolView[] = []
  for (const row of rows) {
    const { id: _id, createdBy: _by, ...pool } = toPool(row)
    views.push({
      ...pool,
      createdBy: row.created_by_name,
      updatedAt: row.updated_at,
      live: Number(row.live),
      provisioning: Number(row.provisioning),
      minutesToday: await minutesToday(trx, row.id),
    })
  }
  return views
}

/**
 * Machine minutes pool machines ran today (UTC day), from machine_usage: a machine still up counts until now. With
 * `poolId` only that pool's machines; without it every pool machine of the tenant (the machine_minutes_per_day limit).
 */
export async function minutesToday(trx: Trx, poolId?: string): Promise<number> {
  let query = trx
    .selectFrom('machine_usage')
    .select(
      sql<string>`coalesce(sum(extract(epoch from (coalesce(ended_at, now())
        - greatest(started_at, date_trunc('day', now() at time zone 'utc') at time zone 'utc'))) / 60), 0)`.as('m'),
    )
    .where((eb) =>
      eb.or([
        eb('ended_at', 'is', null),
        eb('ended_at', '>', sql<Date>`date_trunc('day', now() at time zone 'utc') at time zone 'utc'`),
      ]),
    )
  if (poolId !== undefined) query = query.where('pool_id', '=', poolId)
  else query = query.where('pool_id', 'is not', null)
  const row = await query.executeTakeFirstOrThrow()
  return Math.floor(Number(row.m))
}

/**
 * Why pool `pool` may not start one more machine now: `compute_budget` when its own daily minutes or the tenant's
 * machine_minutes_per_day are spent, `pool_limit` when the tenant's pool_machines limit (0 unless the operator raised
 * it) is reached; null when it may.
 */
export async function provisionBlock(trx: Trx, pool: PoolRow): Promise<'compute_budget' | 'pool_limit' | null> {
  const allowed = await limitOf(trx, 'pool_machines')
  const used = await trx
    .selectFrom('machines')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('pool_id', 'is not', null)
    .where('released_at', 'is', null)
    .where('revoked_at', 'is', null)
    .executeTakeFirstOrThrow()
  const waiting = await trx
    .selectFrom('pairing_codes')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('pool_id', 'is not', null)
    .where('used_at', 'is', null)
    .where('expires_at', '>', sql<Date>`now()`)
    .executeTakeFirstOrThrow()
  if (BigInt(used.n) + BigInt(waiting.n) >= allowed) return 'pool_limit'
  if (pool.machineMinutesPerDay !== null && (await minutesToday(trx, pool.id)) >= pool.machineMinutesPerDay) {
    return 'compute_budget'
  }
  if (BigInt(await minutesToday(trx)) >= (await limitOf(trx, 'machine_minutes_per_day'))) return 'compute_budget'
  return null
}

function sha256(text: string): Buffer {
  return createHash('sha256').update(text).digest()
}

// The same alphabet and length as machines/pairing.ts, so `devrounds-executor pair` takes either.
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/**
 * Mints a single-use code bound to `pool` for machine `name`, valid CODE_TTL_MS: the machine it pairs joins the pool
 * (redeem_pairing_code, 0089). The code's creator is the human who last set the pool, never the caller: the engine
 * mints codes with no member of its own.
 */
export async function mintPoolCode(trx: Trx, tenantId: string, pool: PoolRow, name: string): Promise<string> {
  validate(Type.String({ pattern: MACHINE_NAME }), name)
  const code = Array.from(randomBytes(8), (byte) => CODE_ALPHABET[byte & 31]).join('')
  await trx
    .insertInto('pairing_codes')
    .values({
      tenant_id: tenantId,
      code_hash: sha256(code),
      machine_name: name,
      created_by: pool.createdBy,
      pool_id: pool.id,
      expires_at: new Date(Date.now() + CODE_TTL_MS),
    })
    .execute()
  return code
}

/** A fresh machine name for `pool`: its key and six random hex digits. */
export function poolMachineName(pool: { key: string }): string {
  return `${pool.key}-${randomBytes(3).toString('hex')}`
}

export async function recordComputeEvent(
  trx: Trx,
  tenantId: string,
  e: { poolId: string; kind: ComputeEventKind; machineId?: string | null; machineName?: string | null; data?: object },
): Promise<void> {
  await trx
    .insertInto('compute_events')
    .values({
      tenant_id: tenantId,
      pool_id: e.poolId,
      machine_id: e.machineId ?? null,
      machine_name: e.machineName ?? null,
      kind: e.kind,
      data: JSON.stringify(e.data ?? {}),
    })
    .execute()
}

/**
 * For a pool whose provider a person runs (local, vps): a code bound to the pool for machine `name`, and what to run
 * where the machine is. Human only. vps prints the commands for a Linux host; DevRounds holds no SSH key and runs
 * nothing there itself (§2.C 14).
 */
export async function connectPoolMachine(
  ctx: Ctx,
  key: string,
  name: string,
  url: string,
): Promise<{ code: string; expiresAt: Date; machineName: string; commands: string[] }> {
  requireHuman(ctx, 'connect a pool machine')
  return run(ctx, async (trx) => {
    const pool = await findPool(trx, key)
    if (pool.provider === 'vps-container') {
      fail('DR101', { path: '/pool', reason: 'a vps-container pool starts its machines itself' })
    }
    const block = await provisionBlock(trx, pool)
    if (block === 'pool_limit') fail('DR367', { limit: 'pool_machines', used: 'all', max: 'reached' })
    const code = await mintPoolCode(trx, ctx.tenantId, { ...pool, createdBy: ctx.actor.id }, name)
    await recordComputeEvent(trx, ctx.tenantId, { poolId: pool.id, kind: 'provision', machineName: name })
    const pair = `devrounds-executor pair --url ${url} --code ${code}`
    const commands =
      pool.provider === 'vps'
        ? [pair, 'sudo devrounds-executor service install', 'sudo systemctl start devrounds-executor']
        : [pair, 'devrounds-executor run']
    return { code, expiresAt: new Date(Date.now() + CODE_TTL_MS), machineName: name, commands }
  })
}

/**
 * Releases pool machine `machineId` now: released, revoked (its token stops working, its name is free again) and its
 * usage closed. Runs still in flight there fail as on a revoked machine. Returns the runs changed.
 */
export async function releaseMachineRow(
  trx: Trx,
  tenantId: string,
  machine: { id: string; name: string; poolId: string },
  reason: ReleaseReason,
  data: object = {},
): Promise<string[]> {
  const row = await trx
    .updateTable('machines')
    .set({ released_at: sql<Date>`now()`, release_reason: reason, revoked_at: sql<Date>`coalesce(revoked_at, now())` })
    .where('id', '=', machine.id)
    .where('released_at', 'is', null)
    .returning('id')
    .executeTakeFirst()
  if (!row) return []
  await trx
    .updateTable('machine_usage')
    .set({ ended_at: sql<Date>`now()` })
    .where('machine_id', '=', machine.id)
    .where('ended_at', 'is', null)
    .execute()
  await recordComputeEvent(trx, tenantId, {
    poolId: machine.poolId,
    kind: reason === 'reaped' ? 'reap' : 'release',
    machineId: machine.id,
    machineName: machine.name,
    data: { reason, ...data },
  })
  return failRevokedRuns(trx, machine)
}

export type ReleaseOutcome = { machineId: string; name: string; released: boolean; changedRuns: string[] }

/**
 * `pool release <pool> <machine>`: human only. With runs in flight it answers DR344 unless `drain`, which stops new
 * claims (claim_run skips a draining machine) and leaves the release to the engine once they end.
 */
export async function releasePoolMachine(ctx: Ctx, key: string, name: string, drain: boolean): Promise<ReleaseOutcome> {
  requireHuman(ctx, 'release a pool machine')
  return run(ctx, async (trx) => {
    const pool = await findPool(trx, key)
    const machine =
      (await trx
        .selectFrom('machines')
        .select(['id', 'name'])
        .where('pool_id', '=', pool.id)
        .where('name', '=', name)
        .where('released_at', 'is', null)
        .forNoKeyUpdate()
        .executeTakeFirst()) ?? fail('DR201', { kind: 'machine', key: name })
    const inFlight = await trx
      .selectFrom('runs')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('machine_id', '=', machine.id)
      .where('state', 'in', ['offered', 'admitted', 'running'])
      .executeTakeFirstOrThrow()
    if (Number(inFlight.n) > 0) {
      if (!drain) fail('DR344', { machine: name, pool: key, count: Number(inFlight.n) })
      await trx
        .updateTable('machines')
        .set({ drain_requested_at: sql<Date>`coalesce(drain_requested_at, now())` })
        .where('id', '=', machine.id)
        .execute()
      await recordComputeEvent(trx, ctx.tenantId, {
        poolId: pool.id,
        kind: 'drain',
        machineId: machine.id,
        machineName: name,
        data: { by: ctx.actor.id },
      })
      return { machineId: machine.id, name, released: false, changedRuns: [] }
    }
    const changedRuns = await releaseMachineRow(
      trx,
      ctx.tenantId,
      { id: machine.id, name, poolId: pool.id },
      'manual',
      { by: ctx.actor.id },
    )
    return { machineId: machine.id, name, released: true, changedRuns }
  })
}
