import { sql } from 'kysely'
import { enabledPools, provisionBlock } from '../compute/service.ts'
import type { MachineMemory, Sessions } from '../executor/gateway.ts'
import { run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { storedNeed } from '../runs/learned-need.ts'
import { defaultReserve } from './claim.ts'

// A machine whose last MachineReport is older than this may be gone or wedged; its free memory is not trusted.
const REPORT_FRESH_MS = 30_000

export type Placeable = {
  machineId: string
  available: bigint
  reserve: bigint
  runningUsed: bigint
  room: bigint
  // Trava de RAM off (migrations/0065_ram_gate.ts): the machine takes any run and its Offers carry no memory need.
  ramGateBypassed: boolean
}

// What a bypassed machine reports as free: more than any run's need, far below 2^63.
const UNBOUNDED = 1n << 50n

/**
 * Memory the machine's running runs already hold, so already missing from its free memory: what it used since its
 * last report with no run, 0 before this session saw one. The report has no per-run figure; this one also counts any
 * other program's growth since (running runs then count less, as before F-0012) and nothing that started before the
 * idle report (they count whole). claim_run subtracts it from the running runs' needs, never below 0.
 */
export function runningUsed(report: MachineMemory): bigint {
  const used = report.idleAvailable === undefined ? 0n : report.idleAvailable - report.availableMemory
  return used > 0n ? used : 0n
}

/**
 * Machines of the tenant the scheduler offers to, most room first: a session with a recent report, room = free minus
 * reserve minus claim_run's in-flight sum: the needs offered or admitted there plus what its running runs may still
 * claim (their needs minus runningUsed, at least 0). An executor without job-env would drop the Offer's env_set and
 * run the job without its values, so it is not placeable.
 */
export async function placeable(trx: Trx, sessions: Sessions, tenantId: string, now: number): Promise<Placeable[]> {
  const live = sessions
    .list()
    .filter(
      (s) =>
        s.tenantId === tenantId &&
        s.features.includes('job-env') &&
        s.report !== undefined &&
        now - s.report.at <= REPORT_FRESH_MS,
    )
  if (live.length === 0) return []
  const inFlight = await trx
    .selectFrom('runs')
    .select([
      'machine_id',
      sql<string | null>`sum(memory_need) filter (where state <> 'running')`.as('need'),
      sql<string | null>`sum(memory_need) filter (where state = 'running')`.as('running_need'),
    ])
    .where(
      'machine_id',
      'in',
      live.map((s) => s.machineId),
    )
    .where('state', 'in', ['offered', 'admitted', 'running'])
    .groupBy('machine_id')
    .execute()
  const bypassedRows = await trx
    .selectFrom('machines')
    .select('id')
    .where(
      'id',
      'in',
      live.map((s) => s.machineId),
    )
    .where('ram_gate_bypassed', '=', true)
    .execute()
  const bypassed = new Set(bypassedRows.map((m) => m.id))
  const machines = live.map((s) => {
    const report = s.report as MachineMemory
    const reserve = defaultReserve(report.totalMemory)
    // Null for runs offered before claims stored their need; those count as nothing here, as in claim_run.
    const row = inFlight.find((r) => r.machine_id === s.machineId)
    const used = runningUsed(report)
    const ahead = BigInt(row?.running_need ?? 0) - used
    const need = BigInt(row?.need ?? 0) + (ahead > 0n ? ahead : 0n)
    if (bypassed.has(s.machineId))
      return {
        machineId: s.machineId,
        available: UNBOUNDED,
        reserve: 0n,
        runningUsed: used,
        room: UNBOUNDED,
        ramGateBypassed: true,
      }
    return {
      machineId: s.machineId,
      available: report.availableMemory,
      reserve,
      runningUsed: used,
      room: report.availableMemory - reserve - need,
      ramGateBypassed: false,
    }
  })
  return machines.sort((a, b) => (a.room > b.room ? -1 : a.room < b.room ? 1 : 0))
}

// Byte counts are numbers in the API: a machine's memory is far below 2^53.
export type Unplaced =
  | { reason: 'no_machine' }
  // A daily agent budget of the project is spent (engines/agent-runtime/budgets.ts); the run waits for the next day.
  | { reason: 'budget' }
  // A person paused the run's queue (queues/service.ts setQueuePaused); it waits until the queue is resumed.
  | { reason: 'queue_paused'; queue: string }
  // A person paused the project's despacho (flows/fluxo.ts setDispatchPaused); nothing queued is placed until resumed.
  | { reason: 'dispatch_paused' }
  | { reason: 'machine_offline'; machine: string }
  // No connected candidate lists the job type's isolation mode in its capabilities (claim_run, migrations/0084).
  | { reason: 'isolation'; mode: string }
  | { reason: 'memory'; machine: string; needBytes: number; freeBytes: number }
  // The run's queue runs on compute pool `pool` (compute/service.ts) and none of its machines is free: one is on its
  // way (the engine provisions for queued runs), or the pool may start none now (`cause`).
  | { reason: 'provisioning'; pool: string }
  | { reason: 'compute_budget'; pool: string; cause: 'compute_budget' | 'pool_limit' | 'disabled' }

/**
 * Why each queued run of `runIds` has no machine able to take it, from the same inputs as placement: the placeable
 * machines above, the pin, and the need claim_run would use (storedNeed). A run that fits a placeable machine, or is
 * not queued, has no entry; it may still wait for its dependencies, a queue cap or its backoff, which are not a
 * machine's fault. With memory short everywhere it names the roomiest machine, with free clamped at 0.
 */
export async function unplacedReasons(
  ctx: TenantCtx,
  sessions: Sessions,
  runIds: string[],
  now = Date.now(),
): Promise<Map<string, Unplaced>> {
  const reasons = new Map<string, Unplaced>()
  if (runIds.length === 0) return reasons
  return run(ctx, async (trx) => {
    const rows = await trx
      .selectFrom('runs as r')
      .innerJoin('jobs as j', 'j.id', 'r.job_id')
      .innerJoin('job_types as jt', 'jt.id', 'r.job_type_id')
      .innerJoin('queues as q', 'q.id', 'j.queue_id')
      .innerJoin('projects as p', 'p.id', 'r.project_id')
      // A resume of an agent session is pinned to the machine that holds it, like a job pin (engines/agent-runtime).
      .leftJoin('machines as m', (join) => join.on(sql<boolean>`m.id = coalesce(j.machine_id, r.pinned_machine_id)`))
      .select([
        'r.id',
        'r.project_id',
        'r.job_type_id',
        sql<string | null>`coalesce(j.machine_id, r.pinned_machine_id)`.as('pin'),
        'm.name as pin_name',
        'q.key as queue',
        'q.paused',
        'q.pool_id',
        sql<boolean>`p.dispatch_paused_reason is not null`.as('dispatch_paused'),
        sql<boolean>`jt.agent is not null and public.run_over_budget(r.id)`.as('over_budget'),
        sql<boolean>`coalesce(jt.agent ->> 'model_batch', 'false') = 'true'`.as('batched'),
        sql<string | null>`jt.isolation ->> 'mode'`.as('isolation_mode'),
      ])
      .where('r.id', 'in', runIds)
      .where('r.state', '=', 'queued')
      .execute()
    if (rows.length === 0) return reasons
    const machines = await placeable(trx, sessions, ctx.tenantId, now)
    const known =
      machines.length === 0
        ? []
        : await trx
            .selectFrom('machines')
            .select(['id', 'name', 'capabilities', 'pool_id'])
            .where(
              'id',
              'in',
              machines.map((m) => m.machineId),
            )
            .execute()
    const names = new Map(known.map((m) => [m.id, m.name]))
    const pools = new Map(known.map((m) => [m.id, m.pool_id]))
    const modes = new Map(
      known.map((m) => [m.id, (m.capabilities as { isolation?: string[] } | null)?.isolation ?? []]),
    )
    for (const row of rows) {
      if (row.dispatch_paused) {
        reasons.set(row.id, { reason: 'dispatch_paused' })
        continue
      }
      // A paused queue holds every run of it, a batch run too (claim_run and the batch tick, migrations/0057).
      if (row.paused) {
        reasons.set(row.id, { reason: 'queue_paused', queue: row.queue })
        continue
      }
      // A daily agent budget holds the run before any machine is looked at (run_over_budget, migrations/0033).
      if (row.over_budget) {
        reasons.set(row.id, { reason: 'budget' })
        continue
      }
      // No machine ever takes it: the next model batch tick sends it (engines/agent-runtime/batches.ts).
      if (row.batched) continue
      // A pool queue runs only on its pool's machines, any other queue never on a pool machine (claim_run, 0089).
      const pooled = machines.filter((m) => (pools.get(m.machineId) ?? null) === row.pool_id)
      const connected = row.pin === null ? pooled : pooled.filter((m) => m.machineId === row.pin)
      if (connected.length === 0 && row.pool_id !== null) {
        reasons.set(row.id, await poolReason(trx, row.pool_id))
        continue
      }
      if (connected.length === 0) {
        reasons.set(
          row.id,
          row.pin === null ? { reason: 'no_machine' } : { reason: 'machine_offline', machine: row.pin_name as string },
        )
        continue
      }
      const mode = row.isolation_mode
      const candidates =
        mode === null ? connected : connected.filter((m) => modes.get(m.machineId)?.includes(mode) === true)
      if (mode !== null && candidates.length === 0) {
        reasons.set(row.id, { reason: 'isolation', mode })
        continue
      }
      // The need is per machine (learned_needs is keyed by it); candidates come most room first.
      let fits = false
      let roomiest: { machineId: string; need: bigint; room: bigint } | undefined
      for (const m of candidates) {
        const need = await storedNeed(trx, row.project_id, row.job_type_id, m.machineId)
        if (need <= m.room) {
          fits = true
          break
        }
        roomiest ??= { machineId: m.machineId, need, room: m.room }
      }
      if (!fits && roomiest) {
        reasons.set(row.id, {
          reason: 'memory',
          machine: names.get(roomiest.machineId) as string,
          needBytes: Number(roomiest.need),
          freeBytes: Number(roomiest.room > 0n ? roomiest.room : 0n),
        })
      }
    }
    return reasons
  })
}

async function poolReason(trx: Trx, poolId: string): Promise<Unplaced> {
  const pool = (await enabledPools(trx)).find((p) => p.id === poolId)
  if (!pool) {
    const row = await trx.selectFrom('compute_pools').select('key').where('id', '=', poolId).executeTakeFirstOrThrow()
    return { reason: 'compute_budget', pool: row.key, cause: 'disabled' }
  }
  const waiting = await trx
    .selectFrom('pairing_codes')
    .select('id')
    .where('pool_id', '=', poolId)
    .where('used_at', 'is', null)
    .where('expires_at', '>', sql<Date>`now()`)
    .executeTakeFirst()
  if (waiting) return { reason: 'provisioning', pool: pool.key }
  const block = await provisionBlock(trx, pool)
  return block === null
    ? { reason: 'provisioning', pool: pool.key }
    : { reason: 'compute_budget', pool: pool.key, cause: block }
}
