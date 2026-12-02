import { sql } from 'kysely'
import type { GateState, RunState } from '../db/schema.ts'
import type { MachineReport } from '../executor/protocol.ts'
import { normalizeCwd } from '../gates/file.ts'
import { findProject, run, type TenantCtx } from '../planning/resolve.ts'
import type { RunEnvironment } from './index.ts'

// The Environments view (GET /environments): every worktree a project's runs and gates used, per machine, as
// DevRounds saw it. A worktree is a machine and a cwd, keyed by normalizeCwd (the gate lock's key), so `C:/x` and
// `c:\x\` are one. The control plane never reads a machine's disk: what it knows of a worktree is what its runs read
// there, the lane above all, which is the latest environment reading of a run in that cwd (environments/index.ts),
// and its size from the executor's own bounded, read-only disk scan (feature disk-scan, machines/system.ts). Reading
// a lane again, starting or stopping it and removing a worktree are runs of the tenant's own job types, started from
// the page (POST /runs pinned to the machine and cwd), so the engine names no tool.

// Runs holding a worktree right now: placed on its machine and not ended.
const LIVE: RunState[] = ['offered', 'admitted', 'running']
// The page lists the most recently used worktrees first; older ones still answer `devrounds run list`.
const MAX_WORKTREES = 200
const MAX_LIVE = 20

export type WorktreeRun = { id: string; jobType: string; state: RunState; at: Date; failureSummary: string | null }

export type WorktreeView = {
  // `<machine id>:<cwd key>`: the route of the worktree's panel.
  id: string
  machineId: string
  machine: string
  // The newest spelling a run or gate used, so a `run start --cwd` copied from it lands in the same worktree.
  cwd: string
  cwdKey: string
  runs: number
  live: WorktreeRun[]
  lastRun: WorktreeRun | null
  lastGate: {
    id: string
    key: string
    state: GateState
    headSha: string | null
    dirty: boolean | null
    at: Date
  } | null
  // The latest run in it that read its environment, and what it read; null: no run here had a job type environment.
  environment: (RunEnvironment & { runId: string; at: Date }) | null
  // What the machine's latest disk scan (feature disk-scan) measured at this cwd; null when it has no scan or the scan
  // did not find this worktree. Worktrees no run used are listed by the System page.
  disk: { bytes: number; complete: boolean; branch: string | null; scannedAt: string } | null
  lastActivity: Date
}

export type EnvironmentsView = {
  worktrees: WorktreeView[]
  // The project's job types, offered by the panel's "run here".
  jobTypes: string[]
}

// The time a run last changed: ended, else started, else queued.
const runAt = sql<Date>`coalesce(r.finished_at, r.started_at, r.queued_at)`

export function environmentsView(ctx: TenantCtx, projectKey: string): Promise<EnvironmentsView> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const runs = () =>
      trx
        .selectFrom('runs as r')
        .innerJoin('jobs as j', 'j.id', 'r.job_id')
        .innerJoin('job_types as jt', 'jt.id', 'r.job_type_id')
        .where('r.project_id', '=', project.id)
        .where('r.machine_id', 'is not', null)

    const [totals, latest, live, read, gates, jobTypes, machines] = await Promise.all([
      runs()
        .select(['r.machine_id', 'j.cwd'])
        .select((eb) => [eb.fn.countAll<string>().as('n'), eb.fn.max(runAt).as('at')])
        .groupBy(['r.machine_id', 'j.cwd'])
        .execute(),
      runs()
        .distinctOn(['r.machine_id', 'j.cwd'])
        .select(['r.machine_id', 'j.cwd', 'r.id', 'jt.key as job_type', 'r.state', 'r.failure_summary'])
        .select(runAt.as('at'))
        .orderBy('r.machine_id')
        .orderBy('j.cwd')
        .orderBy('r.queued_at', 'desc')
        .orderBy('r.id', 'desc')
        .execute(),
      runs()
        .select(['r.machine_id', 'j.cwd', 'r.id', 'jt.key as job_type', 'r.state', 'r.failure_summary'])
        .select(runAt.as('at'))
        .where('r.state', 'in', LIVE)
        .orderBy('r.queued_at')
        .execute(),
      runs()
        .distinctOn(['r.machine_id', 'j.cwd'])
        .select(['r.machine_id', 'j.cwd', 'r.id', 'r.environment', 'r.started_at'])
        .where('r.environment', 'is not', null)
        .where('r.started_at', 'is not', null)
        .orderBy('r.machine_id')
        .orderBy('j.cwd')
        .orderBy('r.started_at', 'desc')
        .execute(),
      trx
        .selectFrom('gates as g')
        .distinctOn(['g.machine_id', 'g.cwd'])
        .select(['g.machine_id', 'g.cwd', 'g.id', 'g.key', 'g.state', 'g.head_sha', 'g.dirty', 'g.created_at'])
        .select(sql<Date>`coalesce(g.finished_at, g.created_at)`.as('at'))
        .where('g.project_id', '=', project.id)
        .orderBy('g.machine_id')
        .orderBy('g.cwd')
        .orderBy('g.created_at', 'desc')
        .execute(),
      trx.selectFrom('job_types').select('key').where('project_id', '=', project.id).orderBy('key').execute(),
      trx.selectFrom('machines').select(['id', 'name', 'last_report']).execute(),
    ])

    const names = new Map(machines.map((m) => [m.id, m.name]))
    // (machine id, cwd key) → what the machine's latest disk scan measured there.
    const scanned = new Map<string, NonNullable<WorktreeView['disk']>>()
    for (const m of machines) {
      const disk = (m.last_report as MachineReport | null)?.disk
      if (!disk) continue
      for (const w of disk.worktrees) {
        scanned.set(`${m.id}:${normalizeCwd(w.path)}`, {
          bytes: w.bytes,
          complete: w.complete,
          branch: w.branch,
          scannedAt: disk.scanned_at,
        })
      }
    }
    const byKey = new Map<string, WorktreeView & { spelledAt: number }>()
    // The worktree of (machine, cwd), created at its first sighting; `at` keeps the newest spelling of its cwd.
    const worktree = (machineId: string, cwd: string, at: Date) => {
      const cwdKey = normalizeCwd(cwd)
      const id = `${machineId}:${cwdKey}`
      let w = byKey.get(id)
      if (!w) {
        w = {
          id,
          machineId,
          machine: names.get(machineId) ?? machineId,
          cwd,
          cwdKey,
          runs: 0,
          live: [],
          lastRun: null,
          lastGate: null,
          environment: null,
          disk: null,
          lastActivity: at,
          spelledAt: at.getTime(),
        }
        byKey.set(id, w)
      }
      if (at.getTime() > w.spelledAt) {
        w.cwd = cwd
        w.spelledAt = at.getTime()
      }
      if (at > w.lastActivity) w.lastActivity = at
      return w
    }
    const runOf = (r: { id: string; job_type: string; state: RunState; at: Date; failure_summary: string | null }) => ({
      id: r.id,
      jobType: r.job_type,
      state: r.state,
      at: r.at,
      failureSummary: r.failure_summary,
    })

    for (const t of totals) worktree(t.machine_id as string, t.cwd, t.at).runs += Number(t.n)
    for (const r of latest) {
      const w = worktree(r.machine_id as string, r.cwd, r.at)
      if (!w.lastRun || r.at > w.lastRun.at) w.lastRun = runOf(r)
    }
    for (const r of live) {
      const w = worktree(r.machine_id as string, r.cwd, r.at)
      if (w.live.length < MAX_LIVE) w.live.push(runOf(r))
    }
    for (const r of read) {
      const at = r.started_at as Date
      const w = worktree(r.machine_id as string, r.cwd, at)
      if (!w.environment || at > w.environment.at) {
        w.environment = { ...(r.environment as RunEnvironment), runId: r.id, at }
      }
    }
    for (const g of gates) {
      const w = worktree(g.machine_id, g.cwd, g.at)
      if (!w.lastGate || g.at > w.lastGate.at) {
        w.lastGate = { id: g.id, key: g.key, state: g.state, headSha: g.head_sha, dirty: g.dirty, at: g.at }
      }
    }

    const worktrees = [...byKey.values()]
      .sort(
        (a, b) =>
          Number(b.live.length > 0) - Number(a.live.length > 0) ||
          b.lastActivity.getTime() - a.lastActivity.getTime() ||
          a.id.localeCompare(b.id),
      )
      .slice(0, MAX_WORKTREES)
      .map(({ spelledAt: _, ...w }) => ({ ...w, disk: scanned.get(w.id) ?? null }))
    return { worktrees, jobTypes: jobTypes.map((j) => j.key) }
  })
}
