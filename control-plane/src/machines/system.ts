import type { DelayReason } from '../db/schema.ts'
import type { MachineReport, MemoryReading } from '../executor/protocol.ts'
import { run, type TenantCtx } from '../planning/resolve.ts'
import { listMachines } from './service.ts'

// The System view (GET /api/system): each machine's latest report read as figures, its memory by category (feature
// memory-categories), and its admission state: the room the scheduler sees and the runs it holds that have not
// started, with their latest delay. Byte counts fit a JS number: the protocol refuses any past 2^53.

export type WaitingRun = {
  runId: string
  projectKey: string
  jobType: string
  // offered: waiting for the executor's start gate (each Delayed says why); admitted: let in, not spawned yet.
  state: 'offered' | 'admitted'
  needBytes: number
  offeredAt: Date | null
  delay: {
    at: Date
    reason: DelayReason
    position: number
    needBytes: number
    availableBytes: number | null
  } | null
}

export type SystemMachine = {
  id: string
  name: string
  executorVersion: string
  reportAt: Date | null
  // null until the machine sent a report.
  figures: {
    totalBytes: number
    availableBytes: number
    commitBytes: number
    commitLimitBytes: number
    cpuPercent: number
    pressure: MachineReport['memory_pressure']
    running: number
    executorPrivateBytes: number
  } | null
  // null when the report has none: an executor that predates the feature, or a process table it could not read.
  memory: MemoryReading | null
  admission: {
    freeBytes: number | null
    reservedBytes: number
    reserveBytes: number | null
    // What the scheduler can still place: free − reserve − reserved (scheduler/claim.ts); null without a report.
    roomBytes: number | null
    waiting: WaitingRun[]
  }
}

export type SystemView = {
  machines: SystemMachine[]
  // Runs of the tenant not placed on any machine yet; the scheduler places them as room frees up.
  queued: number
}

export async function systemView(ctx: TenantCtx): Promise<SystemView> {
  const machines = await listMachines(ctx)
  const { waiting, queued } = await run(ctx, async (trx) => {
    const rows = await trx
      .selectFrom('runs as r')
      .innerJoin('projects as p', 'p.id', 'r.project_id')
      .innerJoin('job_types as jt', 'jt.id', 'r.job_type_id')
      .leftJoinLateral(
        (eb) =>
          eb
            .selectFrom('run_delays as d')
            .select(['d.at', 'd.reason', 'd.position', 'd.need_bytes', 'd.available_bytes'])
            .whereRef('d.run_id', '=', 'r.id')
            .orderBy('d.at', 'desc')
            .limit(1)
            .as('d'),
        (join) => join.onTrue(),
      )
      .select([
        'r.id',
        'r.machine_id',
        'r.state',
        'r.memory_need',
        'r.offered_at',
        'p.key as project_key',
        'jt.key as job_type',
        'd.at as delay_at',
        'd.reason as delay_reason',
        'd.position as delay_position',
        'd.need_bytes as delay_need',
        'd.available_bytes as delay_available',
      ])
      .where('r.state', 'in', ['offered', 'admitted'])
      .where('r.machine_id', 'is not', null)
      .orderBy('r.offered_at')
      .orderBy('r.id')
      .execute()
    const count = await trx
      .selectFrom('runs')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('state', '=', 'queued')
      .executeTakeFirstOrThrow()
    return { waiting: rows, queued: Number(count.n) }
  })
  return {
    queued,
    machines: machines.map((m) => {
      const report = m.lastReport as MachineReport | null
      const room =
        m.freeBytes === null || m.reserveBytes === null ? null : m.freeBytes - m.reserveBytes - m.reservedBytes
      return {
        id: m.id,
        name: m.name,
        executorVersion: m.executorVersion,
        reportAt: m.reportAt,
        figures: report
          ? {
              totalBytes: report.total_memory,
              availableBytes: report.available_memory,
              commitBytes: report.commit_total,
              commitLimitBytes: report.commit_limit,
              cpuPercent: report.cpu_percent,
              pressure: report.memory_pressure,
              running: report.running,
              executorPrivateBytes: report.executor_private_bytes,
            }
          : null,
        memory: report?.memory ?? null,
        admission: {
          freeBytes: m.freeBytes,
          reservedBytes: m.reservedBytes,
          reserveBytes: m.reserveBytes,
          roomBytes: room,
          waiting: waiting
            .filter((r) => r.machine_id === m.id)
            .map((r) => ({
              runId: r.id,
              projectKey: r.project_key,
              jobType: r.job_type,
              state: r.state as WaitingRun['state'],
              needBytes: Number(r.memory_need ?? 0),
              offeredAt: r.offered_at,
              delay:
                r.delay_at && r.delay_reason
                  ? {
                      at: r.delay_at,
                      reason: r.delay_reason,
                      position: r.delay_position ?? 0,
                      needBytes: Number(r.delay_need ?? 0),
                      availableBytes: r.delay_available === null ? null : Number(r.delay_available),
                    }
                  : null,
            })),
        },
      }
    }),
  }
}
