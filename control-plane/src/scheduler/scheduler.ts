import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { fireDueTriggers } from '../engines/webhooks/triggers.ts'
import type { Sessions } from '../executor/gateway.ts'
import { pollExperiments } from '../experiments/driver.ts'
import { pollMaps, wakeDueFlowWaits } from '../flows/engine.ts'
import { stopCancelledFlowJobs } from '../flows/stops.ts'
import { claimedOffer, runEvents } from '../runs/dispatch.ts'
import { Vault } from '../secrets/vault.ts'
import { parkIdleSessions } from '../sessions/park.ts'
import type { Telemetry } from '../telemetry/otel.ts'
import { withTenant } from '../tenancy/scope.ts'
import { claimRun } from './claim.ts'
import { expireOffers } from './expiry.ts'
import { SCHEDULER_CHANNEL } from './notify.ts'
import { placeable } from './placeable.ts'
import { fireDueSchedules } from './schedules.ts'
import { startDueServices } from './services.ts'
import { type Listener, listen } from './wake.ts'

// Bounds one machine's share of a tick, so a deep queue cannot hold the tick (and the other tenants) for long; the
// next wake goes on where this one stopped.
const MAX_CLAIMS_PER_MACHINE = 64

export type SchedulerLog = {
  warn(data: object, message: string): void
  error(data: object, message: string): void
}

export type SchedulerOptions = {
  db: Kysely<Database>
  sessions: Sessions
  offerTimeoutS: number
  pollMs: number
  telemetry: Telemetry | null
  log: SchedulerLog
  // Resolves the secrets of the runs it offers; without one (tests that use none) the vault has no KEK.
  vault?: Vault
  // Tests move it to age the machines' reports.
  now?: () => number
}

/**
 * Places queued runs on connected machines. It wakes on a NOTIFY of `devrounds_scheduler` (enqueue, run end; the
 * payload is the tenant), on a poke from the gateway (HelloAck, MachineReport) and on the poll, which covers every
 * tenant with a live session and so also a LISTEN that is down. Ticks run one at a time; a wake during a tick runs
 * another right after it.
 */
export class Scheduler {
  readonly #o: SchedulerOptions
  readonly #now: () => number
  readonly #vault: Vault
  // Tenants woken since the last tick began; `#everyone` on the poll and on a direct tick().
  #woken = new Set<string>()
  #everyone = false
  #running: Promise<void> | undefined
  #poll: NodeJS.Timeout | undefined
  #listener: Listener | undefined
  #stopped = false

  constructor(o: SchedulerOptions) {
    this.#o = o
    this.#now = o.now ?? Date.now
    this.#vault = o.vault ?? new Vault(null)
  }

  /** LISTENs on `listenUrl` (one dedicated connection) and starts the poll. A LISTEN that cannot connect is logged
   * and retried; the poll covers it meanwhile. */
  async start(listenUrl: string): Promise<void> {
    // A shutdown that came first (a signal while serve was starting) wins.
    if (this.#stopped) return
    this.#poll = setInterval(() => {
      this.#everyone = true
      this.#wake()
    }, this.#o.pollMs)
    this.#listener = listen(
      listenUrl,
      SCHEDULER_CHANNEL,
      (tenantId) => this.poke(tenantId),
      this.#o.log,
      () => {
        // NOTIFYs sent while the connection was down are lost; look at everyone once it is back.
        this.#everyone = true
        this.#wake()
      },
    )
    await this.#listener.ready
  }

  poke(tenantId: string): void {
    this.#woken.add(tenantId)
    this.#wake()
  }

  /** One pass over every tenant with a live session; resolves once no tick is running. */
  tick(): Promise<void> {
    this.#everyone = true
    this.#wake()
    return this.#idle()
  }

  async stop(): Promise<void> {
    this.#stopped = true
    clearInterval(this.#poll)
    await this.#listener?.close()
    await this.#idle()
  }

  // Resolves once no loop runs, including one restarted for a wake that came as the previous one ended.
  async #idle(): Promise<void> {
    while (this.#running) await this.#running
  }

  #wake(): void {
    if (this.#stopped) return
    // A running loop picks this wake up at its next check.
    this.#running ??= this.#loop().finally(() => {
      this.#running = undefined
      // A wake after the loop's last check, before this ran, found #running still set and started nothing; it is
      // still pending, so start the loop for it here.
      if (!this.#stopped && (this.#everyone || this.#woken.size > 0)) this.#wake()
    })
  }

  async #loop(): Promise<void> {
    while (!this.#stopped && (this.#everyone || this.#woken.size > 0)) {
      const tenants = this.#everyone
        ? new Set([...this.#woken, ...this.#o.sessions.list().map((s) => s.tenantId)])
        : new Set(this.#woken)
      this.#everyone = false
      this.#woken.clear()
      // First, so the machine of a withdrawn offer gets no new offer from this pass; each requeue's NOTIFY wakes its
      // tenant for the next one.
      try {
        await expireOffers(this.#o.db, this.#o.sessions, this.#o.offerTimeoutS, this.#o.log)
      } catch (err) {
        this.#o.log.error({ err }, 'offer expiry failed')
      }
      // Before placing, so a job made now is placed in this pass when its tenant has a session; its NOTIFY wakes the
      // tenant otherwise.
      try {
        await fireDueSchedules(this.#o.db, new Date(this.#now()), this.#o.log)
      } catch (err) {
        this.#o.log.error({ err }, 'schedule fire failed')
      }
      // Same place for the same reason: a service whose run ended (or whose machine said Hello after a reboot, which
      // ends its runs as unsupervised) gets its next job before this pass places runs.
      try {
        await startDueServices(this.#o.db, new Date(this.#now()), this.#o.log)
      } catch (err) {
        this.#o.log.error({ err }, 'service start failed')
      }
      // Same place for the same reason: a wait that leads to a job queues it before this pass places runs.
      try {
        await wakeDueFlowWaits(this.#o.db, new Date(this.#now()), this.#o.log, this.#vault)
        // After the waits: a map past its deadline left there; the others start children as earlier ones ended.
        await pollMaps(this.#o.db, this.#o.log)
      } catch (err) {
        this.#o.log.error({ err }, 'flow wait wake failed')
      }
      // Same place for the same reason: an experiment step that ended queues the next one's job before placing.
      try {
        await pollExperiments(this.#o.db, this.#o.log)
      } catch (err) {
        this.#o.log.error({ err }, 'experiment poll failed')
      }
      // After the waits: a wait a fire woke ends its run, which frees the fire's flow and subject in this pass.
      try {
        await fireDueTriggers(this.#o.db, new Date(this.#now()), this.#o.log)
      } catch (err) {
        this.#o.log.error({ err }, 'trigger fire failed')
      }
      // After the wake, so the job of a race branch a wait just beat is stopped (a queued one before this pass places it).
      try {
        await stopCancelledFlowJobs(this.#o.db, this.#o.sessions, this.#o.log)
      } catch (err) {
        this.#o.log.error({ err }, 'cancelled flow job stop failed')
      }
      // A parked session's run stops, which frees memory this pass may place a run in.
      try {
        await parkIdleSessions(this.#o.db, this.#o.sessions, this.#o.log)
      } catch (err) {
        this.#o.log.error({ err }, 'session parking failed')
      }
      for (const tenantId of tenants) {
        try {
          await this.#placeTenant(tenantId)
        } catch (err) {
          // The database, usually; the next wake or poll tries again.
          this.#o.log.error({ err, tenantId }, 'scheduler tick failed')
        }
      }
    }
  }

  async #placeTenant(tenantId: string): Promise<void> {
    const { db, sessions, offerTimeoutS, telemetry } = this.#o
    const machines = await withTenant(db, tenantId, (trx) => placeable(trx, sessions, tenantId, this.#now()))
    for (const machine of machines) {
      for (let i = 0; i < MAX_CLAIMS_PER_MACHINE && !this.#stopped; i++) {
        const session = sessions.get(machine.machineId)
        const features = session?.features ?? []
        const secure = session?.secure ?? false
        const claimed = await withTenant(db, tenantId, async (trx) => {
          const claim = await claimRun(trx, machine.machineId, {
            freeBytes: machine.available,
            reserveBytes: machine.reserve,
            runningUsedBytes: machine.runningUsed,
            offerTimeoutS,
          })
          if (!claim) return null
          // A bypassed machine's executor would still delay the run by its need; a zero need admits it at once.
          const need = machine.ramGateBypassed ? 0n : claim.memoryNeed
          return claimedOffer(trx, tenantId, claim.runId, need, telemetry, { vault: this.#vault, features, secure })
        })
        if (!claimed) break
        // A run refused its secrets ended at the claim; the next one may fit this machine all the same.
        for (const run of claimed.changed) runEvents.emit('changed', run)
        const { offer } = claimed
        if (!offer) continue
        // After the commit: the executor answers at once, and its events find no run until the claim commits. A
        // send that fails (the session dropped) leaves the run offered; the next HelloAck sends it again
        // (pendingOffers), and claiming more for a gone session would only pile up offers.
        if (!sessions.send(machine.machineId, offer)) break
      }
    }
  }
}
