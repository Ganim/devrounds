import { sql } from 'kysely'
import type { DelayReason } from '../db/schema.ts'
import type { BinaryReading, DiskReading, DockerReading, MachineReport, MemoryReading } from '../executor/protocol.ts'
import { normalizeCwd } from '../gates/file.ts'
import { run, type TenantCtx } from '../planning/resolve.ts'
import { listMachines } from './service.ts'
import { type Health, machineHealth } from './system-health.ts'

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
  // Trava de RAM off (migrations/0065_ram_gate.ts).
  ramGateBypassed: boolean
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
    // Logical processors; null from an executor that predates it.
    cpuCount: number | null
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
  // The running runs of the report's jobs (feature run-jobs) summed per project, largest first; empty without them.
  projects: ProjectUse[]
  // Each running run of the tenant at the report's sample (feature run-jobs): what the Slots cards sum per worktree.
  runs: { runId: string; members: number; privateBytes: number }[]
  // The executor's latest disk scan (feature disk-scan); null from an executor that predates it or before its first.
  disk: SystemDisk | null
  // The container engine and broker (feature docker); null from an executor that predates it or before its first read.
  docker: DockerReading | null
  // The executor's binary against the scheduled task's copy (feature installed-binary): `same` false means the next
  // logon starts another build than the one running (F-0069). null from an executor that predates it.
  binary: BinaryReading | null
  health: Health
}

export type ProjectUse = { projectKey: string; runs: number; privateBytes: number; peakBytes: number }

export type DiskWorktree = DiskReading['worktrees'][number] & {
  // Runs of any project this tenant ran in that cwd on this machine (normalizeCwd), and the newest one's time. A
  // worktree with 0 is on disk but no run used it, so the Environments page cannot list it.
  runs: number
  lastRunAt: Date | null
}

export type SystemDisk = Omit<DiskReading, 'worktrees'> & { worktrees: DiskWorktree[] }

export type SystemView = {
  machines: SystemMachine[]
  // Runs of the tenant not placed on any machine yet; the scheduler places them as room frees up.
  queued: number
}

// A run id from the report is only looked up when it is a uuid; anything else would fail the cast in Postgres.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function systemView(ctx: TenantCtx, now = new Date()): Promise<SystemView> {
  const machines = await listMachines(ctx)
  const reports = new Map(machines.map((m) => [m.id, m.lastReport as MachineReport | null]))
  const jobRuns = [...reports.values()].flatMap((r) => (r?.jobs ?? []).map((j) => j.run)).filter((id) => UUID.test(id))
  const scanned = [...reports.entries()].filter(([, r]) => r?.disk).map(([id]) => id)
  const { waiting, queued, runProjects, cwdRuns } = await run(ctx, async (trx) => {
    const projectRows =
      jobRuns.length === 0
        ? []
        : await trx
            .selectFrom('runs as r')
            .innerJoin('projects as p', 'p.id', 'r.project_id')
            .select(['r.id', 'p.key'])
            .where('r.id', 'in', jobRuns)
            .execute()
    // Runs per (machine, cwd) on the machines with a scan, to tell the worktrees no run used.
    const cwdRows =
      scanned.length === 0
        ? []
        : await trx
            .selectFrom('runs as r')
            .innerJoin('jobs as j', 'j.id', 'r.job_id')
            .select(['r.machine_id', 'j.cwd'])
            .select((eb) => [
              eb.fn.countAll<string>().as('n'),
              eb.fn.max(sql<Date>`coalesce(r.finished_at, r.started_at, r.queued_at)`).as('at'),
            ])
            .where('r.machine_id', 'in', scanned)
            .groupBy(['r.machine_id', 'j.cwd'])
            .execute()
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
    return { waiting: rows, queued: Number(count.n), runProjects: projectRows, cwdRuns: cwdRows }
  })
  const projectOf = new Map(runProjects.map((r) => [r.id, r.key]))
  return {
    queued,
    machines: machines.map((m) => {
      const report = reports.get(m.id) ?? null
      const figures = report
        ? {
            totalBytes: report.total_memory,
            availableBytes: report.available_memory,
            commitBytes: report.commit_total,
            commitLimitBytes: report.commit_limit,
            cpuPercent: report.cpu_percent,
            pressure: report.memory_pressure,
            running: report.running,
            executorPrivateBytes: report.executor_private_bytes,
            cpuCount: report.cpu_count ?? null,
          }
        : null
      const disk = report?.disk
        ? systemDisk(
            report.disk,
            cwdRuns.filter((r) => r.machine_id === m.id),
          )
        : null
      const room =
        m.freeBytes === null || m.reserveBytes === null ? null : m.freeBytes - m.reserveBytes - m.reservedBytes
      return {
        id: m.id,
        name: m.name,
        executorVersion: m.executorVersion,
        ramGateBypassed: m.ramGateBypassed,
        reportAt: m.reportAt,
        figures,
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
        projects: projectUse(report?.jobs ?? [], projectOf),
        runs: (report?.jobs ?? [])
          .filter((j) => projectOf.has(j.run))
          .map((j) => ({ runId: j.run, members: j.members, privateBytes: j.private_bytes })),
        disk,
        docker: report?.docker ?? null,
        binary: report?.binary ?? null,
        health: machineHealth(
          { reportAt: m.reportAt, figures, disk: report?.disk ?? null, binary: report?.binary ?? null },
          now,
        ),
      }
    }),
  }
}

function projectUse(jobs: NonNullable<MachineReport['jobs']>, projectOf: Map<string, string>): ProjectUse[] {
  const byKey = new Map<string, ProjectUse>()
  for (const job of jobs) {
    const projectKey = projectOf.get(job.run)
    // A run of another tenant cannot be on this machine; one not found yet (just finished, or not stored) is left out.
    if (projectKey === undefined) continue
    const use = byKey.get(projectKey) ?? { projectKey, runs: 0, privateBytes: 0, peakBytes: 0 }
    use.runs += 1
    use.privateBytes += job.private_bytes
    use.peakBytes += job.peak_bytes
    byKey.set(projectKey, use)
  }
  return [...byKey.values()].sort((a, b) => b.privateBytes - a.privateBytes || a.projectKey.localeCompare(b.projectKey))
}

function systemDisk(disk: DiskReading, cwdRuns: { cwd: string; n: string; at: Date | null }[]): SystemDisk {
  const used = new Map<string, { runs: number; at: Date | null }>()
  for (const r of cwdRuns) {
    const key = normalizeCwd(r.cwd)
    const seen = used.get(key) ?? { runs: 0, at: null }
    seen.runs += Number(r.n)
    if (r.at && (seen.at === null || r.at > seen.at)) seen.at = r.at
    used.set(key, seen)
  }
  return {
    ...disk,
    // Largest first: the unused ones there are the space worth reclaiming.
    worktrees: disk.worktrees
      .map((w) => {
        const seen = used.get(normalizeCwd(w.path))
        return { ...w, runs: seen?.runs ?? 0, lastRunAt: seen?.at ?? null }
      })
      .sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path)),
  }
}
