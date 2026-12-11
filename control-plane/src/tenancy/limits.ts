import { type Kysely, sql, type Transaction } from 'kysely'
import type { Database } from '../db/schema.ts'
import { fail } from '../errors/error.ts'
import { withTenant } from './scope.ts'

// What the operator allows one tenant (0076_tenant_limits.ts). A tenant with no row for a key gets the default, so a
// new tenant is bounded before anyone sets anything. Only `devrounds-admin tenant limit set` writes the table (the app
// role has SELECT only), so no request can raise its own tenant's limit.
export const LIMIT_KEYS = [
  'api_requests_per_min',
  'queued_jobs',
  'machines',
  'log_bytes_per_day',
  'storage_bytes',
  'machine_minutes_per_day',
  'pool_machines',
] as const
export type LimitKey = (typeof LIMIT_KEYS)[number]

const MIB = 1024n * 1024n
const GIB = 1024n * MIB

export const DEFAULT_LIMITS: Record<LimitKey, bigint> = {
  api_requests_per_min: 600n,
  queued_jobs: 500n,
  machines: 10n,
  log_bytes_per_day: 512n * MIB,
  storage_bytes: 5n * GIB,
  // Enforced for compute pools only (compute/service.ts provisionBlock): pool machines' minutes from machine_usage.
  machine_minutes_per_day: 5760n,
  // Pool machines alive or on their way at once. 0 by default, so only a tenant the operator allowed gets any (the
  // vps-container pool shares the VPS with everything else on it, P6 design §2R R8).
  pool_machines: 0n,
}

export function isLimitKey(key: string): key is LimitKey {
  return (LIMIT_KEYS as readonly string[]).includes(key)
}

type Reader = Kysely<Database> | Transaction<Database>

/** The tenant's limit for `key`: its row, else the default. Runs inside the caller's tenant transaction. */
export async function limitOf(trx: Reader, key: LimitKey): Promise<bigint> {
  const row = await trx.selectFrom('tenant_limits').select('max').where('key', '=', key).executeTakeFirst()
  return row === undefined ? DEFAULT_LIMITS[key] : BigInt(row.max)
}

/** Every key with its effective limit, in LIMIT_KEYS order. */
export async function limitsOf(trx: Reader): Promise<Record<LimitKey, bigint>> {
  const rows = await trx.selectFrom('tenant_limits').select(['key', 'max']).execute()
  const limits = { ...DEFAULT_LIMITS }
  for (const row of rows) if (isLimitKey(row.key)) limits[row.key] = BigInt(row.max)
  return limits
}

/**
 * DR367 when `used + adding` would pass the tenant's limit for `key`. The caller counts `used` in the same
 * transaction that then writes, so two requests cannot both see room for the last slot unless they race on the count:
 * a limit is a guard against runaway use, not a quota to the unit.
 */
export async function assertUnder(
  trx: Reader,
  key: LimitKey,
  used: bigint | number | string,
  adding: bigint | number = 1,
): Promise<void> {
  const max = await limitOf(trx, key)
  const total = BigInt(used)
  if (total + BigInt(adding) > max) fail('DR367', { limit: key, used: String(total), max: String(max) })
}

/** DR367 when `adding` more queued runs would pass queued_jobs. Cache hits end at insert, so callers do not count them. */
export async function assertQueueRoom(trx: Reader, adding: number): Promise<void> {
  if (adding === 0) return
  const row = await trx
    .selectFrom('runs')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('state', '=', 'queued')
    .executeTakeFirstOrThrow()
  await assertUnder(trx, 'queued_jobs', row.n, adding)
}

/** DR367 when one more machine (paired, or waiting on a live pairing code) would pass `machines`. */
export async function assertMachineRoom(trx: Reader): Promise<void> {
  const paired = await trx
    .selectFrom('machines')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('revoked_at', 'is', null)
    .executeTakeFirstOrThrow()
  const waiting = await trx
    .selectFrom('pairing_codes')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('used_at', 'is', null)
    .where('expires_at', '>', sql<Date>`now()`)
    .executeTakeFirstOrThrow()
  await assertUnder(trx, 'machines', BigInt(paired.n) + BigInt(waiting.n))
}

/** Bytes of artifacts the tenant holds that have not expired. */
export async function storageBytesUsed(trx: Reader): Promise<bigint> {
  const row = await trx
    .selectFrom('artifacts')
    .select(sql<string>`coalesce(sum(bytes), 0)`.as('n'))
    .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', sql<Date>`now()`)]))
    .executeTakeFirstOrThrow()
  return BigInt(row.n)
}

const LIMIT_CACHE_MS = 30_000
const WINDOW_MS = 60_000

/**
 * Requests per tenant per minute (api_requests_per_min), counted in memory on a fixed window. One control plane
 * process serves a tenant, so no shared store is needed; a restart resets the count, which only loosens a limit for a
 * minute. The limit is read from the database at most every 30 s per tenant, so the hot path does not query.
 */
export class RequestRateLimiter {
  private readonly windows = new Map<string, { startedAt: number; count: number }>()
  private readonly limits = new Map<string, { max: bigint; readAt: number }>()

  private readonly db: Kysely<Database>
  private readonly now: () => number

  constructor(db: Kysely<Database>, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  async hit(tenantId: string): Promise<void> {
    const now = this.now()
    const max = await this.limitFor(tenantId, now)
    let window = this.windows.get(tenantId)
    if (window === undefined || now - window.startedAt >= WINDOW_MS) {
      window = { startedAt: now, count: 0 }
      this.windows.set(tenantId, window)
    }
    window.count += 1
    if (BigInt(window.count) > max) {
      fail('DR367', { limit: 'api_requests_per_min', used: String(window.count - 1), max: String(max) })
    }
  }

  private async limitFor(tenantId: string, now: number): Promise<bigint> {
    const cached = this.limits.get(tenantId)
    if (cached !== undefined && now - cached.readAt < LIMIT_CACHE_MS) return cached.max
    const max = await withTenant(this.db, tenantId, (trx) => limitOf(trx, 'api_requests_per_min'))
    this.limits.set(tenantId, { max, readAt: now })
    return max
  }
}
