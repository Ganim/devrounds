import { type Kysely, sql } from 'kysely'
import type { Database } from '../db/schema.ts'
import type { Sessions } from '../executor/gateway.ts'
import { closeRevoked } from '../machines/service.ts'
import { runEvents } from '../runs/dispatch.ts'
import type { SchedulerLog } from '../scheduler/scheduler.ts'
import { withTenant } from '../tenancy/scope.ts'
import type { Instance, Providers } from './providers.ts'
import {
  enabledPools,
  mintPoolCode,
  type PoolRow,
  poolMachineName,
  provisionBlock,
  recordComputeEvent,
  releaseMachineRow,
} from './service.ts'

// How often pools scale and release (§2.C 15: each scheduler tick); provisioning is slow, so it runs beside the
// scheduler and never inside its tick.
export const COMPUTE_TICK_MS = 15_000
// How often the reaper lists instances. §2.C 15 asks for every 5 min at most; one listing is a `podman ps` on the
// host, so once a minute ends a leaked instance well within that.
export const REAP_EVERY_MS = 60_000

export type ComputeOptions = {
  db: Kysely<Database>
  sessions: Sessions
  providers: Providers
  // Where a pool machine pairs and connects (server.json publicUrl); without one nothing is provisioned.
  url: string | null
  log: SchedulerLog
  tickMs?: number
  reapMs?: number
}

type Released = { id: string; name: string; provider: PoolRow['provider']; changedRuns: string[] }
type ToStart = { pool: PoolRow; name: string; code: string }

/**
 * The compute engine (P6 design §2.C 15): per tenant with a live session, each tick
 * - releases pool machines with nothing in flight that are idle past idle_release_s (down to min), past
 *   max_lifetime_s, done with their one run (per_job), draining, or of a disabled pool; a machine past its lifetime
 *   with runs in flight is set draining first, so claim_run gives it nothing new;
 * - provisions machines for the queued runs of pool queues (and up to min), at most max per pool, while the tenant's
 *   pool_machines limit and the daily machine minutes allow (provisionBlock);
 * and each reap
 * - ends every instance of this deployment and tenant with no live machine row and no pairing code still on its way,
 * - releases (reaped) every live machine row whose instance is gone.
 */
export class ComputeEngine {
  readonly #o: ComputeOptions
  readonly #deployment: string
  #tick: NodeJS.Timeout | undefined
  #reap: NodeJS.Timeout | undefined
  #running: Promise<void> | undefined

  constructor(o: ComputeOptions) {
    this.#o = o
    this.#deployment = o.url ? new URL(o.url).host : 'none'
  }

  /** The label value instances of `tenantId` carry: the reaper ends only its own deployment's and tenant's. */
  deployment(tenantId: string): string {
    return `${this.#deployment}/${tenantId}`
  }

  start(): void {
    this.#tick = setInterval(() => void this.#serial(() => this.tick()), this.#o.tickMs ?? COMPUTE_TICK_MS)
    this.#reap = setInterval(() => void this.#serial(() => this.reap()), this.#o.reapMs ?? REAP_EVERY_MS)
  }

  async stop(): Promise<void> {
    clearInterval(this.#tick)
    clearInterval(this.#reap)
    while (this.#running) await this.#running
  }

  // One pass at a time: a slow provision must not overlap the next tick's count of codes on their way.
  async #serial(work: () => Promise<void>): Promise<void> {
    if (this.#running) return
    this.#running = work()
      .catch((err) => this.#o.log.error({ err }, 'compute pass failed'))
      .finally(() => {
        this.#running = undefined
      })
    await this.#running
  }

  #tenants(): string[] {
    return [...new Set(this.#o.sessions.list().map((s) => s.tenantId))]
  }

  async tick(): Promise<void> {
    for (const tenantId of this.#tenants()) {
      try {
        await this.#tickTenant(tenantId)
      } catch (err) {
        this.#o.log.error({ err, tenantId }, 'compute tick failed')
      }
    }
  }

  async reap(): Promise<void> {
    for (const tenantId of this.#tenants()) {
      try {
        await this.#reapTenant(tenantId)
      } catch (err) {
        this.#o.log.error({ err, tenantId }, 'compute reap failed')
      }
    }
  }

  async #tickTenant(tenantId: string): Promise<void> {
    const { db, providers } = this.#o
    const { released, toStart } = await withTenant(db, tenantId, async (trx) => {
      const released: Released[] = []
      const toStart: ToStart[] = []
      const pools = await trx.selectFrom('compute_pools').select(['id', 'enabled']).execute()
      const enabled = new Map((await enabledPools(trx)).map((p) => [p.id, p]))
      for (const { id: poolId } of pools) {
        const pool = enabled.get(poolId)
        const machines = await trx
          .selectFrom('machines as m')
          .select([
            'm.id',
            'm.name',
            sql<number>`extract(epoch from now() - coalesce(m.provisioned_at, m.paired_at))`.as('age_s'),
            sql<boolean>`m.drain_requested_at is not null`.as('draining'),
            sql<string>`(select count(*) from runs r where r.machine_id = m.id
              and r.state in ('offered', 'admitted', 'running'))`.as('in_flight'),
            sql<string>`(select count(*) from runs r where r.machine_id = m.id)`.as('runs'),
            sql<number>`extract(epoch from now() - greatest(coalesce(m.provisioned_at, m.paired_at),
              (select max(r.finished_at) from runs r where r.machine_id = m.id)))`.as('idle_s'),
          ])
          .where('m.pool_id', '=', poolId)
          .where('m.released_at', 'is', null)
          .where('m.revoked_at', 'is', null)
          .orderBy('m.provisioned_at')
          .execute()
        let live = machines.length
        let idle = 0
        for (const m of machines) {
          const inFlight = Number(m.in_flight)
          const pastLifetime = pool !== undefined && Number(m.age_s) > pool.maxLifetimeS
          if (inFlight > 0) {
            if (pastLifetime && !m.draining) {
              await trx
                .updateTable('machines')
                .set({ drain_requested_at: sql<Date>`now()` })
                .where('id', '=', m.id)
                .execute()
              await recordComputeEvent(trx, tenantId, {
                poolId,
                kind: 'drain',
                machineId: m.id,
                machineName: m.name,
                data: { reason: 'lifetime' },
              })
            }
            continue
          }
          const reason =
            pool === undefined
              ? 'manual'
              : m.draining
                ? pastLifetime
                  ? 'lifetime'
                  : 'manual'
                : pool.perJob && Number(m.runs) > 0
                  ? 'per_job'
                  : pastLifetime
                    ? 'lifetime'
                    : Number(m.idle_s) > pool.idleReleaseS && live > pool.min
                      ? 'idle'
                      : null
          if (reason === null) {
            idle++
            continue
          }
          const changedRuns = await releaseMachineRow(trx, tenantId, { id: m.id, name: m.name, poolId }, reason)
          released.push({ id: m.id, name: m.name, provider: pool?.provider ?? 'local', changedRuns })
          live--
        }
        if (!pool || providers[pool.provider] === undefined || !this.#o.url) continue
        const demand = await trx
          .selectFrom('runs as r')
          .innerJoin('jobs as j', 'j.id', 'r.job_id')
          .innerJoin('queues as q', 'q.id', 'j.queue_id')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('q.pool_id', '=', poolId)
          .where('q.paused', '=', false)
          .where('r.state', '=', 'queued')
          .where('r.not_before', '<=', sql<Date>`now()`)
          .executeTakeFirstOrThrow()
        const pending = await trx
          .selectFrom('pairing_codes')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('pool_id', '=', poolId)
          .where('used_at', 'is', null)
          .where('expires_at', '>', sql<Date>`now()`)
          .executeTakeFirstOrThrow()
        const coming = Number(pending.n)
        const want = Math.max(pool.min - (live + coming), Number(demand.n) - (idle + coming))
        const room = pool.max - (live + coming)
        for (let i = 0; i < Math.min(want, room); i++) {
          if ((await provisionBlock(trx, pool)) !== null) break
          const name = poolMachineName(pool)
          const code = await mintPoolCode(trx, tenantId, pool, name)
          await recordComputeEvent(trx, tenantId, { poolId, kind: 'provision', machineName: name })
          toStart.push({ pool, name, code })
        }
      }
      return { released, toStart }
    })
    for (const machine of released) {
      closeRevoked(this.#o.sessions, machine.id)
      for (const run of machine.changedRuns) runEvents.emit('changed', run)
      const provider = providers[machine.provider]
      if (!provider) continue
      // The row is released already; an instance the provider failed to end has no live row, so the reaper ends it.
      await provider
        .release(tenantId, machine.name)
        .catch((err) =>
          this.#o.log.warn({ err, tenantId, machine: machine.name }, 'pool machine not ended; the reaper will'),
        )
    }
    for (const start of toStart) {
      const provider = providers[start.pool.provider]
      if (!provider || !this.#o.url) continue
      try {
        await provider.provision({
          tenantId,
          pool: start.pool,
          name: start.name,
          code: start.code,
          url: this.#o.url,
          deployment: this.deployment(tenantId),
        })
      } catch (err) {
        // The code dies with the attempt, so a host that did start the container late cannot pair it; the reaper ends
        // such a container as leaked.
        await withTenant(db, tenantId, async (trx) => {
          await trx
            .updateTable('pairing_codes')
            .set({ expires_at: sql<Date>`now()` })
            .where('pool_id', '=', start.pool.id)
            .where('machine_name', '=', start.name)
            .where('used_at', 'is', null)
            .execute()
          await recordComputeEvent(trx, tenantId, {
            poolId: start.pool.id,
            kind: 'error',
            machineName: start.name,
            data: { action: 'provision', reason: errorReason(err) },
          })
        })
      }
    }
  }

  async #reapTenant(tenantId: string): Promise<void> {
    const { db, providers } = this.#o
    for (const [provider, impl] of Object.entries(providers)) {
      if (!impl) continue
      const listedAt = new Date()
      const listed = await impl.list(tenantId)
      if (listed === null) continue
      const deployment = this.deployment(tenantId)
      const mine = listed.filter((i) => i.deployment === deployment)
      const running = new Map(mine.filter((i) => i.running).map((i) => [i.name, i]))
      const { kill, gone } = await withTenant(db, tenantId, async (trx) => {
        const pools = await trx
          .selectFrom('compute_pools')
          .select(['id', 'key'])
          .where('provider', '=', provider as PoolRow['provider'])
          .execute()
        const poolIds = new Map(pools.map((p) => [p.key, p.id]))
        const machines =
          pools.length === 0
            ? []
            : await trx
                .selectFrom('machines')
                .select(['id', 'name', 'pool_id', 'provisioned_at'])
                .where(
                  'pool_id',
                  'in',
                  pools.map((p) => p.id),
                )
                .where('released_at', 'is', null)
                .execute()
        const liveNames = new Set(machines.map((m) => m.name))
        const coming = new Set(
          (
            await trx
              .selectFrom('pairing_codes')
              .select('machine_name')
              .where('pool_id', 'is not', null)
              .where('used_at', 'is', null)
              .where('expires_at', '>', sql<Date>`now()`)
              .execute()
          ).map((c) => c.machine_name),
        )
        const kill: Instance[] = []
        for (const instance of mine) {
          if (coming.has(instance.name)) continue
          if (liveNames.has(instance.name) && instance.running) continue
          kill.push(instance)
          const poolId = poolIds.get(instance.pool)
          if (poolId) {
            await recordComputeEvent(trx, tenantId, {
              poolId,
              kind: 'reap',
              machineName: instance.name,
              data: { instance: instance.running ? 'running' : 'stopped', row: liveNames.has(instance.name) },
            })
          }
        }
        const gone: { id: string; name: string; changedRuns: string[] }[] = []
        for (const m of machines) {
          // A machine that paired after the listing may have an instance the listing did not see yet.
          if (running.has(m.name) || m.provisioned_at === null || m.provisioned_at >= listedAt) continue
          const changedRuns = await releaseMachineRow(
            trx,
            tenantId,
            { id: m.id, name: m.name, poolId: m.pool_id as string },
            'reaped',
            { instance: 'gone' },
          )
          gone.push({ id: m.id, name: m.name, changedRuns })
        }
        return { kill, gone }
      })
      for (const machine of gone) {
        closeRevoked(this.#o.sessions, machine.id)
        for (const run of machine.changedRuns) runEvents.emit('changed', run)
      }
      for (const instance of kill) {
        await impl
          .release(tenantId, instance.name)
          .catch((err) =>
            this.#o.log.warn(
              { err, tenantId, machine: instance.name },
              'leaked pool instance not ended; next reap tries',
            ),
          )
      }
    }
  }
}

function errorReason(err: unknown): string {
  const e = err as { code?: string; data?: { reason?: unknown }; message?: string }
  return String(e.data?.reason ?? e.code ?? e.message ?? err)
}
