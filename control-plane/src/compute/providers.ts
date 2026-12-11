import { randomUUID } from 'node:crypto'
import type { PoolProvider } from '../db/schema.ts'
import { DevRoundsError, fail } from '../errors/error.ts'
import type { Sessions } from '../executor/gateway.ts'
import type { PoolRow } from './service.ts'

/** One machine a provider runs for a pool, as the provider sees it (P6 design §2.C 15: listed by its labels). */
export type Instance = { name: string; pool: string; deployment: string; running: boolean }

export type ProvisionRequest = {
  tenantId: string
  pool: PoolRow
  name: string
  // The single-use code bound to the pool (compute/service.ts mintPoolCode); the instance gets nothing else.
  code: string
  url: string
  deployment: string
}

/**
 * A provider the engine (compute/engine.ts) starts and ends machines with. Only providers that run machines
 * themselves are here: `local` and `vps` pools are paired by a person with a pool code (compute/service.ts
 * connectPoolMachine), and the engine only releases their machines.
 */
export interface ComputeProvider {
  /** Starts machine `name`; DR509 when the provider refused. */
  provision(request: ProvisionRequest): Promise<void>
  /** Every instance the provider runs for the tenant, of any pool or deployment; null when it cannot look now. */
  list(tenantId: string): Promise<Instance[] | null>
  /** Ends instance `name`; one already gone counts as ended. DR509 when the provider refused. */
  release(tenantId: string, name: string): Promise<void>
}

export type Providers = Partial<Record<PoolProvider, ComputeProvider>>

// podman run pulls nothing when the image is present, and starting the executor in it takes a few seconds; a slow
// host still answers well within this.
const PROVISION_TIMEOUT_MS = 90_000
const HOST_TIMEOUT_MS = 30_000

/**
 * compute/vps-container (§2R R8): a pool machine is a rootless Podman container a host executor of the same tenant
 * starts inside its own cgroup, so in devrounds.slice. The host is any live session of the tenant whose executor
 * speaks feature pool-host, which an operator enables on the host (DEVROUNDS_POOL_HOST=1 in its unit); a pool machine
 * never does. DevRounds holds no credential to the VPS: the host executor's own session is the only channel.
 */
export class VpsContainerProvider implements ComputeProvider {
  readonly #sessions: Sessions

  constructor(sessions: Sessions) {
    this.#sessions = sessions
  }

  #host(tenantId: string): { id: string; name: string } | undefined {
    const host = this.#sessions.list().find((s) => s.tenantId === tenantId && s.features.includes('pool-host'))
    return host && { id: host.machineId, name: host.machineId }
  }

  async provision(r: ProvisionRequest): Promise<void> {
    const host = this.#host(r.tenantId) ?? fail('DR509', provisionError('no pool host is connected'))
    await this.#send(
      host,
      {
        type: 'PoolProvision',
        id: randomUUID(),
        name: r.name,
        pool: r.pool.key,
        deployment: r.deployment,
        image: r.pool.spec.image ?? fail('DR509', provisionError('the pool has no image')),
        url: r.url,
        code: r.code,
        memory_mb: r.pool.spec.memoryMb,
        cpus: r.pool.spec.cpus,
      },
      'provision a machine',
      PROVISION_TIMEOUT_MS,
    )
  }

  async list(tenantId: string): Promise<Instance[] | null> {
    const host = this.#host(tenantId)
    if (!host) return null
    const done = await this.#send(host, { type: 'PoolList', id: randomUUID() }, 'list machines', HOST_TIMEOUT_MS)
    return done.pool ?? []
  }

  async release(tenantId: string, name: string): Promise<void> {
    const host =
      this.#host(tenantId) ??
      fail('DR509', { ...provisionError('no pool host is connected'), action: 'release a machine' })
    await this.#send(host, { type: 'PoolRelease', id: randomUUID(), name }, 'release a machine', HOST_TIMEOUT_MS)
  }

  async #send(
    host: { id: string; name: string },
    message: Parameters<Sessions['command']>[2],
    action: string,
    timeoutMs: number,
  ) {
    try {
      return await this.#sessions.command(host, 'pool-host', message, timeoutMs)
    } catch (err) {
      // DR360/DR361 name the host and the command; the engine records the provider's words.
      if (err instanceof DevRoundsError) {
        fail('DR509', { provider: 'vps-container', action, reason: String(err.data.reason ?? err.code) })
      }
      throw err
    }
  }
}

function provisionError(reason: string) {
  return { provider: 'vps-container', action: 'provision a machine', reason }
}
