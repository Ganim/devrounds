import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.ts'
import { fail } from '../../errors/error.ts'
import type { MachineReport } from '../../executor/protocol.ts'
import { run as inTenant, type TenantCtx } from '../../planning/resolve.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { type HubServer, LIVE_RUN_STATES } from '../hub/tokens.ts'
import type { PoolAnswer, PoolReport } from './contract.ts'

// The control plane's side of the machine's browser pool (P4 design §2.D 25, §3.D). The hub reports its pool with
// its own run's token (POST /api/hub/browser/pool, engine.ts `report`); the answer names the runs whose context it
// closes (a run that ended, or one that is not the hub's to serve), the need the scheduler admitted the hub run with,
// which is the pool's budget, and the hub run's Job as the executor last reported it (MachineReport.jobs), which is
// what the pool is measured by. The report itself lives in this process only, like a machine's connection
// (executor/gateway.ts Sessions): it is live state the hub sends again every REPORT_MS, and GET
// /api/machines/:name/browser reads it with the Job figures, which are in the database.

type Stored = { tenantId: string; hubRun: string; report: PoolReport; at: Date }

/** The latest pool report of each machine's hub. */
export class PoolReports {
  readonly #byMachine = new Map<string, Stored>()

  set(machineId: string, stored: Stored): void {
    this.#byMachine.set(machineId, stored)
  }

  /** The machine's latest report, only to a reader of the hub's own tenant. */
  get(tenantId: string, machineId: string): Stored | undefined {
    const stored = this.#byMachine.get(machineId)
    return stored?.tenantId === tenantId ? stored : undefined
  }
}

const jobOf = (lastReport: unknown, run: string): PoolAnswer['job'] => {
  const job = (lastReport as Pick<MachineReport, 'jobs'> | null)?.jobs?.find((entry) => entry.run === run)
  return job ? { members: job.members, privateBytes: job.private_bytes, peakBytes: job.peak_bytes } : null
}

/**
 * Records `report` from the hub run `server` and answers what the hub acts on. A context is ended when its run is no
 * longer admitted or running on the hub's machine, and every context of another tenant is ended outright: a hub
 * serves only runs of its own tenant (tokens.ts resolveHubCaller), so such a context should not exist.
 */
export async function recordPoolReport(
  db: Kysely<Database>,
  reports: PoolReports,
  server: HubServer,
  report: PoolReport,
): Promise<PoolAnswer> {
  const own = report.browsers.filter((browser) => browser.tenant === server.tenantId)
  const foreign = report.browsers.filter((browser) => browser.tenant !== server.tenantId)
  const runs = own.flatMap((browser) => browser.contexts.map((context) => context.run.toLowerCase()))
  return withTenant(db, server.tenantId, async (trx) => {
    const live =
      runs.length === 0
        ? []
        : await trx
            .selectFrom('runs')
            .select('id')
            .where('id', 'in', runs)
            .where('state', 'in', [...LIVE_RUN_STATES])
            .where('machine_id', '=', server.machineId)
            .execute()
    const liveIds = new Set(live.map((row) => row.id))
    const hub = await trx.selectFrom('runs').select('memory_need').where('id', '=', server.runId).executeTakeFirst()
    const machine = await trx
      .selectFrom('machines')
      .select('last_report')
      .where('id', '=', server.machineId)
      .executeTakeFirst()
    reports.set(server.machineId, { tenantId: server.tenantId, hubRun: server.runId, report, at: new Date() })
    return {
      ended: [
        ...runs.filter((run) => !liveIds.has(run)),
        ...foreign.flatMap((browser) => browser.contexts.map((context) => context.run)),
      ],
      // Byte counts fit a JS number (executor/protocol.ts refuses any past 2^53).
      needBytes: hub?.memory_need == null ? null : Number(hub.memory_need),
      job: jobOf(machine?.last_report ?? null, server.runId),
    }
  })
}

export type BrowserPoolView = {
  machine: string
  // The live hub run and the need it was admitted with: the pool's budget.
  hub: { run: string; needBytes: number | null } | null
  // When the hub last reported its pool; null when it never did since this control plane started.
  reportedAt: Date | null
  browsers: { tenant: string; kind: string; startedAt: string; contexts: { run: string; tabs: number }[] }[]
  estimatedBytes: number | null
  // The hub run's Job at the executor's latest report: every member, the hub and its browsers included.
  job: PoolAnswer['job']
}

/** GET /api/machines/:name/browser: the machine's browser pool as its hub last reported it, with the Job figures. */
export function browserPoolView(ctx: TenantCtx, reports: PoolReports, name: string): Promise<BrowserPoolView> {
  return inTenant(ctx, async (trx) => {
    const machine =
      (await trx
        .selectFrom('machines')
        .select(['id', 'name', 'last_report'])
        .where('name', '=', name)
        .where('revoked_at', 'is', null)
        .executeTakeFirst()) ?? fail('DR201', { kind: 'machine', key: name })
    const hubRun = await trx
      .selectFrom('runs as r')
      .innerJoin('hub_tokens as t', 't.run_id', 'r.id')
      .select(['r.id', 'r.memory_need'])
      .where('r.machine_id', '=', machine.id)
      .where('r.state', 'in', [...LIVE_RUN_STATES])
      .where('t.role', '=', 'server')
      .orderBy('r.started_at', 'desc')
      .executeTakeFirst()
    // A report from an earlier hub run is stale: its browsers died with it.
    const stored = reports.get(ctx.tenantId, machine.id)
    const current = stored !== undefined && stored.hubRun === hubRun?.id ? stored : undefined
    return {
      machine: machine.name,
      hub: hubRun
        ? { run: hubRun.id, needBytes: hubRun.memory_need == null ? null : Number(hubRun.memory_need) }
        : null,
      reportedAt: current?.at ?? null,
      browsers: current?.report.browsers ?? [],
      estimatedBytes: current?.report.estimatedBytes ?? null,
      job: hubRun ? jobOf(machine.last_report, hubRun.id) : null,
    }
  })
}
