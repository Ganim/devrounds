import { type Kysely, sql, type Transaction } from 'kysely'
import type { Database } from '../db/schema.ts'
import { fail } from '../errors/error.ts'
import { type LimitKey, limitsOf, storageBytesUsed } from './limits.ts'
import { withTenant } from './scope.ts'

// What one tenant used on its local day (the tenant's time zone, as the balance and the indicators read a day), next
// to each limit. runs, run_seconds, tokens and cost come from the runs that started that day; storage_bytes from the
// artifacts that have not expired; log_bytes is kept in tenant_usage_daily as segments arrive (runs/log-store.ts),
// because the log limit is checked on each one. machine_minutes is run time rounded up to whole minutes: runs end on
// a machine of the tenant, so run time is machine time until a run can hold more than one machine.
export type Usage = {
  day: string
  runs: number
  run_seconds: number
  machine_minutes: number
  log_bytes: string
  storage_bytes: string
  tokens_in: string
  tokens_out: string
  cost_usd: string
  limits: Record<LimitKey, string>
}

type Reader = Transaction<Database>

/** Today's usage for the tenant of `trx`, computed from the tables; writes nothing. */
export async function usageOf(trx: Reader): Promise<Usage> {
  const { rows } = await sql<{
    day: string
    start_at: Date
    log_bytes: string | null
  }>`
    select to_char((now() at time zone t.timezone)::date, 'YYYY-MM-DD') as day,
           ((now() at time zone t.timezone)::date::timestamp at time zone t.timezone) as start_at,
           (select u.log_bytes::text from tenant_usage_daily u
             where u.day = (now() at time zone t.timezone)::date) as log_bytes
    from tenants t`.execute(trx)
  const today = rows[0]
  if (today === undefined) return fail('DR502', { reason: 'usage was read outside a tenant' })
  const totals = await trx
    .selectFrom('runs')
    .select([
      sql<string>`count(*)`.as('runs'),
      sql<string>`coalesce(sum(extract(epoch from (coalesce(finished_at, now()) - started_at))), 0)`.as('seconds'),
      sql<string>`coalesce(sum(tokens_in), 0)`.as('tokens_in'),
      sql<string>`coalesce(sum(tokens_out), 0)`.as('tokens_out'),
      sql<string>`coalesce(sum(cost_usd), 0)`.as('cost_usd'),
    ])
    .where('started_at', '>=', today.start_at)
    .executeTakeFirstOrThrow()
  const seconds = Math.floor(Number(totals.seconds))
  const limits = await limitsOf(trx)
  return {
    day: today.day,
    runs: Number(totals.runs),
    run_seconds: seconds,
    machine_minutes: Math.ceil(seconds / 60),
    log_bytes: today.log_bytes ?? '0',
    storage_bytes: String(await storageBytesUsed(trx)),
    tokens_in: totals.tokens_in,
    tokens_out: totals.tokens_out,
    cost_usd: totals.cost_usd,
    limits: Object.fromEntries(Object.entries(limits).map(([key, max]) => [key, String(max)])) as Usage['limits'],
  }
}

/**
 * Writes today's usage of every tenant into tenant_usage_daily, hourly from main.ts. Tenants come from usage_tenants()
 * (ids only, as alert_tenants); each is computed and written inside its own tenant. log_bytes is left as the segment
 * writes made it. A tenant that fails is skipped and reported, so one bad tenant does not stop the others.
 */
export async function rollupUsage(
  db: Kysely<Database>,
  onError: (tenantId: string, err: unknown) => void,
): Promise<number> {
  const { rows } = await sql<{ tenant_id: string }>`select tenant_id from usage_tenants()`.execute(db)
  let written = 0
  for (const { tenant_id: tenantId } of rows) {
    try {
      await withTenant(db, tenantId, async (trx) => {
        const usage = await usageOf(trx)
        await trx
          .insertInto('tenant_usage_daily')
          .values({
            tenant_id: tenantId,
            day: usage.day,
            runs: usage.runs,
            run_seconds: String(usage.run_seconds),
            machine_minutes: String(usage.machine_minutes),
            storage_bytes: usage.storage_bytes,
            tokens_in: usage.tokens_in,
            tokens_out: usage.tokens_out,
            cost_usd: usage.cost_usd,
          })
          .onConflict((conflict) =>
            conflict.columns(['tenant_id', 'day']).doUpdateSet((eb) => ({
              runs: eb.ref('excluded.runs'),
              run_seconds: eb.ref('excluded.run_seconds'),
              machine_minutes: eb.ref('excluded.machine_minutes'),
              storage_bytes: eb.ref('excluded.storage_bytes'),
              tokens_in: eb.ref('excluded.tokens_in'),
              tokens_out: eb.ref('excluded.tokens_out'),
              cost_usd: eb.ref('excluded.cost_usd'),
            })),
          )
          .execute()
      })
      written += 1
    } catch (err) {
      onError(tenantId, err)
    }
  }
  return written
}
