import { useEffect, useMemo, useState } from 'react'
import type {
  EnvironmentsJson,
  PullRequestJson,
  QueueJson,
  RunRowJson,
  SystemMachineJson,
} from '../../data/contract.ts'
import { useLiveConnected } from '../../data/live.ts'
import {
  useEnvironments,
  usePullRequests,
  useQueues,
  useRunAction,
  useRuns,
  useStartRun,
  useSystem,
} from '../../data/resources.ts'
import { useV1Toast } from '../../ui/v1/kit.tsx'
import { htmlOf } from '../../ui/v2/html.tsx'
import {
  isActiveJob,
  type MemGroup,
  type MemKind,
  queueHtml,
  runNo,
  type SlotStatus,
  slotPanelHtml,
  slotsHtml,
  systemHtml,
  type V1Gauges,
  type V1Job,
  type V1Slot,
  type WtGroup,
  type WtItem,
  worktreesHtml,
} from './v1-machine-html.ts'

// Computador, Slots, Worktrees and Fila (P5-T57): DevRounds' reads shaped as cx-env's snapshot pieces for
// v1-machine-html.ts. Slots are the project's worktrees with a lane or a live run (the environments inventory); their
// memory is the executor's per-run reading (feature run-jobs). Machines and Browser live in Computador now.

const TICK_MS = 10_000
function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS)
    return () => clearInterval(timer)
  }, [])
  return now
}
const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : null)
const baseName = (path: string) =>
  path
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() ?? path
const cwdKey = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

/** The executor's memory categories (executor/crates/executor/src/memory.rs) in Portuguese, and their cx-env kind. */
const CATEGORY: Record<string, [string, MemKind]> = {
  executor: ['Executor do DevRounds', 'fixed'],
  system: ['Windows e serviços', 'fixed'],
  apps: ['Outros programas', 'fixed'],
  agents: ['Sessões de agente', 'fixed'],
  containers: ['Containers e VMs', 'fixed'],
  browsers: ['Navegadores', 'fixed'],
  editors: ['Editores e terminais', 'fixed'],
  runs: ['Runs', 'temporary'],
  lanes: ['Lanes de dev', 'temporary'],
  node: ['Node', 'temporary'],
}
const categoryLabel = (c: string) => CATEGORY[c]?.[0] ?? c
const proc = (n: number) => `${n} ${n === 1 ? 'processo' : 'processos'}`

/** The machine a screen shows: the one named in the hash, else the first connected, else the first. */
function pickMachine(machines: SystemMachineJson[], name: string): SystemMachineJson | null {
  return machines.find((m) => m.name === name) ?? machines.find((m) => m.connected) ?? machines[0] ?? null
}

function gaugesOf(m: SystemMachineJson | null, connected: boolean): V1Gauges {
  const f = m?.figures ?? null
  const containers = m?.memory?.categories.find((c) => c.category === 'containers')
  return {
    connected,
    usedBytes: f ? f.totalBytes - f.availableBytes : 0,
    totalBytes: f?.totalBytes ?? 0,
    cpuPct: f?.cpuPercent ?? null,
    dockerBytes: m?.memory ? (containers?.bytes ?? 0) : null,
  }
}

function memoryOf(m: SystemMachineJson) {
  const f = m.figures
  if (!m.memory || !f) return null
  const groups: MemGroup[] = (['fixed', 'temporary', 'residual', 'cache'] as MemKind[]).map((kind) => {
    const items = m.memory?.categories
      .filter((c) => (CATEGORY[c.category]?.[1] ?? 'fixed') === kind)
      .sort((a, b) => b.bytes - a.bytes)
      .map((c) => ({ label: categoryLabel(c.category), detail: proc(c.processes), bytes: c.bytes }))
    return { kind, bytes: (items ?? []).reduce((a, i) => a + i.bytes, 0), items: items ?? [] }
  })
  return { totalBytes: f.totalBytes, usedBytes: f.totalBytes - f.availableBytes, groups }
}

/** How a lane unit reads as up: the states devlanes reports for a unit that is serving. */
const UP = /^(running|ready|up|healthy|started)$/i
const portOf = (url: string) => {
  try {
    const u = new URL(url)
    return u.port ? Number(u.port) : null
  } catch {
    return null
  }
}

type Worktree = EnvironmentsJson['worktrees'][number]

function jobOf(r: { id: string; jobType: string; state: string; at: string }, tag: string, slot: number | null): V1Job {
  return {
    id: r.id,
    tag,
    kind: r.jobType,
    state: r.state,
    urgent: false,
    slot,
    attempts: 1,
    updatedAt: ms(r.at) ?? 0,
    error: null,
  }
}

/** The project's slots: worktrees with a lane or a live run, by path, numbered from 1. */
export function slotsOf(env: EnvironmentsJson | null, machines: SystemMachineJson[]): V1Slot[] {
  if (!env) return []
  const usage = new Map(machines.flatMap((m) => (m.runs ?? []).map((r) => [r.runId, r] as const)))
  return env.worktrees
    .filter((w) => w.environment?.lane || w.live.length > 0)
    .sort((a, b) => a.cwd.localeCompare(b.cwd))
    .map((w: Worktree, i): V1Slot => {
      const slot = i + 1
      const lane = w.environment?.lane ?? null
      const units = lane?.units ?? []
      const laneUp = units.some((u) => UP.test(u.state))
      const running = w.live.some((r) => r.state === 'running')
      const status: SlotStatus = running
        ? 'running'
        : w.live.length > 0
          ? 'preparing'
          : laneUp
            ? 'claimed_idle'
            : 'free'
      const branch = lane?.branch ?? w.disk?.branch ?? null
      const used = w.live.map((r) => usage.get(r.id)).filter((u) => u !== undefined)
      const urls = units.flatMap((u) => u.urls)
      const ports = [...new Set(urls.map(portOf).filter((p): p is number => p !== null))]
      const label = branch ?? baseName(w.cwd)
      const last = w.lastRun
      return {
        slot,
        id: w.id,
        status,
        tag: status === 'free' ? null : label,
        ports,
        memoryBytes: used.reduce((a, u) => a + u.privateBytes, 0),
        processes: used.reduce((a, u) => a + u.members, 0),
        job: w.live[0] ? jobOf(w.live[0], label, slot) : null,
        lastJob:
          last && w.live.length === 0
            ? {
                id: last.id,
                tag: label,
                kind: last.jobType,
                state: last.state,
                at: ms(last.at) ?? 0,
                reason: last.failureSummary,
              }
            : null,
        appUrl: urls[0] ?? null,
        cwd: w.cwd,
        machine: w.machine,
        laneState: lane?.state ?? null,
        services: units.map((u) => ({
          name: u.name,
          state: u.state,
          up: UP.test(u.state),
          port: u.urls.map(portOf).find((p) => p !== null) ?? null,
        })),
        regenJobType: last?.jobType ?? w.live[0]?.jobType ?? null,
        live: w.live.length,
      }
    })
}

/** cx-env's `[data-go]`: a card or a button goes to its hash. */
function useGo() {
  useEffect(() => {
    const click = (e: MouseEvent) => {
      const el = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-go]') : null
      if (!el?.dataset.go || (e.target instanceof Element && e.target.closest('a'))) return
      e.preventDefault()
      location.hash = el.dataset.go
    }
    document.addEventListener('click', click)
    return () => document.removeEventListener('click', click)
  }, [])
}

const RECENT = new URLSearchParams({ limit: '20' })
const byState = (state: string) => new URLSearchParams({ state, limit: '100' })
const QUEUED = byState('queued')
const OFFERED = byState('offered')
const ADMITTED = byState('admitted')
const RUNNING = byState('running')

/** Runs queued, active and recent; the queue badge on Slots counts the first two (cx-env `queueLoad`). */
function useQueueRuns() {
  const queued = useRuns(QUEUED).data?.runs
  const offered = useRuns(OFFERED).data?.runs
  const admitted = useRuns(ADMITTED).data?.runs
  const running = useRuns(RUNNING).data?.runs
  const recent = useRuns(RECENT).data?.runs
  return useMemo(() => {
    const active = [...(running ?? []), ...(admitted ?? []), ...(offered ?? [])]
    return {
      queued: queued ?? [],
      active,
      recent: (recent ?? []).filter((r) => !isActiveJob(r.state) && r.state !== 'queued'),
    }
  }, [queued, offered, admitted, running, recent])
}

/** The project's runs in flight and queued: cx-env's `queueLoad`, the badge on Slots and on its Fila button. */
export function useQueueLoad(): number {
  const q = useQueueRuns()
  return q.active.length + q.queued.length
}

/* ---------- Slots ---------- */

export function V1SlotsScreen({ selected }: { selected: number | null }) {
  useGo()
  const now = useNow()
  const connected = useLiveConnected()
  const system = useSystem().data
  const env = useEnvironments().data
  const queueLoad = useQueueLoad()
  const slots = useMemo(() => slotsOf(env, system?.machines ?? []), [env, system])
  const machine = pickMachine(system?.machines ?? [], slots[0]?.machine ?? '')
  const markup = slotsHtml({
    gauges: gaugesOf(machine, connected),
    slots,
    queueLoad,
    selected,
    now,
  })
  return useMemo(() => htmlOf(markup), [markup])
}

/** One slot's panel (cx-env `slotPanel` with its kill, regenerate and open handlers). */
export function useSlotPanel(n: number | null): { kicker: string; title: string; body: React.ReactNode } | null {
  const now = useNow()
  const toast = useV1Toast()
  const system = useSystem().data
  const env = useEnvironments().data
  const { run } = useRunAction()
  const { start } = useStartRun()
  const [armed, setArmed] = useState<{ kill: number; regen: number }>({ kill: 0, regen: 0 })
  const [busy, setBusy] = useState(false)
  const slots = useMemo(() => slotsOf(env, system?.machines ?? []), [env, system])
  const s = slots.find((x) => x.slot === n) ?? null
  useEffect(() => {
    if (!s) return
    const stopLive = async () => {
      const live = env?.worktrees.find((w) => w.id === s.id)?.live ?? []
      for (const r of live) await run({ id: r.id, verb: 'stop' })
    }
    const click = async (e: MouseEvent) => {
      if (!(e.target instanceof Element)) return
      const open = e.target.closest<HTMLElement>('[data-open-browser]')
      if (open) {
        location.hash = `#/browser?machine=${encodeURIComponent(s.machine)}`
        return
      }
      const kill = e.target.closest('[data-kill]')
      const regen = e.target.closest('[data-regen]')
      if (!kill && !regen) return
      // Armed as cx-env arms them: the first click asks, a second within 5 s does it.
      const key = kill ? 'kill' : 'regen'
      const killable = s.live > 0
      if ((kill || killable) && armed[key] < Date.now()) {
        setArmed({ ...armed, [key]: Date.now() + 5000 })
        return
      }
      setBusy(true)
      try {
        if (kill || killable) await stopLive()
        if (regen && s.regenJobType) await start({ jobType: s.regenJobType, cwd: s.cwd, machine: s.machine })
        toast(kill ? `wt${s.slot}: ambiente derrubado.` : `wt${s.slot}: ${s.regenJobType} na fila de novo.`, 'ok')
      } catch (err) {
        toast(`wt${s.slot}: ${err instanceof Error ? err.message : String(err)}`)
      } finally {
        setBusy(false)
        setArmed({ kill: 0, regen: 0 })
      }
    }
    document.addEventListener('click', click)
    return () => document.removeEventListener('click', click)
  }, [s, env, armed, run, start, toast])
  const machine = system?.machines.find((m) => m.name === s?.machine)
  const page = s
    ? slotPanelHtml(
        s,
        machine?.figures?.totalBytes ?? 0,
        { killArmed: armed.kill > now, regenArmed: armed.regen > now, busy },
        now,
      )
    : null
  const markup = page?.body ?? null
  const body = useMemo(() => (markup === null ? null : htmlOf(markup)), [markup])
  return page ? { kicker: page.kicker, title: page.title, body } : null
}

/* ---------- Fila ---------- */

/** Queue order as claim_run (0057) offers: the latest "Furar fila" first, then the oldest queued. */
const queueOrder = (a: RunRowJson, b: RunRowJson) =>
  (ms(b.prioritizedAt) ?? 0) - (ms(a.prioritizedAt) ?? 0) || (ms(a.queuedAt) ?? 0) - (ms(b.queuedAt) ?? 0)

function capacityOf(queues: QueueJson[] | null): number | null {
  if (!queues || queues.length === 0 || queues.some((q) => q.concurrency === null)) return null
  return queues.reduce((a, q) => a + (q.concurrency ?? 0), 0)
}

export function V1QueueScreen() {
  useGo()
  const now = useNow()
  const connected = useLiveConnected()
  const toast = useV1Toast()
  const q = useQueueRuns()
  const queues = useQueues().data
  const env = useEnvironments().data
  const system = useSystem().data
  const { run } = useRunAction()
  const [pending, setPending] = useState<Set<string>>(new Set())
  const slotOf = useMemo(() => {
    const map = new Map<string, number>()
    for (const s of slotsOf(env, system?.machines ?? []))
      for (const w of env?.worktrees.find((x) => x.id === s.id)?.live ?? []) map.set(w.id, s.slot)
    return map
  }, [env, system])
  useEffect(() => {
    const click = async (e: MouseEvent) => {
      const btn = e.target instanceof Element ? e.target.closest<HTMLButtonElement>('[data-prioritize]') : null
      if (!btn || btn.disabled) return
      const id = btn.dataset.prioritize ?? ''
      const on = btn.dataset.on === '1'
      setPending((p) => new Set(p).add(id))
      try {
        await run({ id, verb: on ? 'prioritize' : 'deprioritize' })
        toast(on ? `${runNo(id)} furou a fila.` : `${runNo(id)} voltou à ordem normal da fila.`, 'ok')
      } catch (err) {
        toast(`${runNo(id)}: ${err instanceof Error ? err.message : String(err)}`)
      } finally {
        setPending((p) => {
          const next = new Set(p)
          next.delete(id)
          return next
        })
      }
    }
    document.addEventListener('click', click)
    return () => document.removeEventListener('click', click)
  }, [run, toast])
  const job = (r: RunRowJson, position?: number): V1Job => ({
    id: r.id,
    tag: r.task ?? r.jobType,
    kind: r.jobType,
    state: r.state,
    urgent: r.prioritizedAt !== null && r.state === 'queued',
    slot: slotOf.get(r.id) ?? null,
    attempts: r.attempt,
    updatedAt: ms(r.finishedAt) ?? ms(r.queuedAt) ?? now,
    error: r.failureSummary,
    position,
  })
  const queued = [...q.queued].sort(queueOrder).map((r, i) => job(r, i + 1))
  const day = now - 86_400_000
  const markup = queueHtml({
    connected,
    active: q.active.map((r) => job(r)),
    queued,
    recent: q.recent.slice(0, 10).map((r) => job(r)),
    capacity: capacityOf(queues),
    deadLetter: q.recent.filter((r) => r.state === 'orphaned').length,
    stalls24h: q.recent.filter((r) => r.failureClass === 'stalled' && (ms(r.finishedAt) ?? 0) > day).length,
    pending,
    now,
  })
  return useMemo(() => htmlOf(markup), [markup])
}

/* ---------- Computador ---------- */

export function V1SystemScreen({ machine: wanted }: { machine: string }) {
  useGo()
  const now = useNow()
  const connected = useLiveConnected()
  const system = useSystem().data
  const machines = system?.machines ?? []
  const m = pickMachine(machines, wanted)
  const markup = m
    ? systemHtml({
        connected,
        machines: machines.map((x) => ({ id: x.id, name: x.name })),
        machine: m.name,
        executor: m.executorVersion,
        reportAt: ms(m.reportAt),
        gauges: gaugesOf(m, connected),
        cpuCount: null,
        tiles: {
          nodeProcesses: m.memory?.categories.find((c) => c.category === 'node')?.processes ?? 0,
          nodeBytes: m.memory?.categories.find((c) => c.category === 'node')?.bytes ?? 0,
          slotsBytes: (m.memory?.categories ?? [])
            .filter((c) => c.category === 'lanes' || c.category === 'runs')
            .reduce((a, c) => a + c.bytes, 0),
          slotsBusy: (m.runs ?? []).length,
          dockerBytes: gaugesOf(m, connected).dockerBytes,
        },
        memory: memoryOf(m),
        consumers: (m.memory?.top ?? []).map((t) => ({
          label: t.name,
          detail: `${categoryLabel(t.category)} · ${proc(t.processes)}`,
          bytes: t.bytes,
        })),
        projects: m.projects.map((p) => ({
          label: p.projectKey,
          detail: `${p.runs} ${p.runs === 1 ? 'run' : 'runs'} · pico ${Math.round(p.peakBytes / 1024 ** 2)} MB`,
          bytes: p.privateBytes,
        })),
        docker: (() => {
          const c = m.memory?.categories.find((x) => x.category === 'containers')
          return m.memory ? { processes: c?.processes ?? 0, bytes: c?.bytes ?? 0 } : null
        })(),
        health: {
          verdict: m.health.verdict,
          checks: m.health.checks.map((c) => ({ name: c.key, verdict: c.verdict, detail: c.detail })),
        },
        now,
      })
    : '<div class="head" data-key="head"><div><h1>Computador</h1><div class="sub">nenhuma máquina pareada</div></div></div><div class="empty">Pareie uma máquina com `devrounds-executor pair` para ver memória, CPU e worktrees dela aqui.</div>'
  return useMemo(() => htmlOf(markup), [markup])
}

/* ---------- Worktrees ---------- */

function groupOf(branch: string | null, inUse: boolean, pr: PullRequestJson | undefined): WtGroup {
  if (inUse) return 'in-use'
  if (pr) return pr.state === 'open' ? 'open' : pr.state === 'merged' ? 'merged' : 'closed'
  return branch === null ? 'detached' : 'no-pr'
}
const PULLS = new URLSearchParams({ state: 'all', limit: '200' })
// An open pull request names the branch before a merged one, and a merged before a closed one.
const PR_RANK: Record<string, number> = { open: 0, merged: 1, closed: 2 }

export function V1WorktreesScreen({ machine: wanted }: { machine: string }) {
  useGo()
  const now = useNow()
  const connected = useLiveConnected()
  const system = useSystem().data
  const env = useEnvironments().data
  const pulls = usePullRequests(PULLS).data
  const machines = system?.machines ?? []
  const m = pickMachine(machines, wanted)
  const items = useMemo((): WtItem[] | null => {
    const disk = m?.disk
    if (!disk) return null
    const live = new Set(
      (env?.worktrees ?? [])
        .filter((w) => w.machine === m.name && (w.live.length > 0 || w.environment?.lane))
        .map((w) => cwdKey(w.cwd)),
    )
    const byBranch = new Map<string, PullRequestJson>()
    for (const p of [...(pulls?.pullRequests ?? [])].sort((a, b) => PR_RANK[a.state] - PR_RANK[b.state]))
      if (p.headRef && !byBranch.has(p.headRef)) byBranch.set(p.headRef, p)
    return disk.worktrees.map((w) => {
      const pr = w.branch ? byBranch.get(w.branch) : undefined
      return {
        path: w.path,
        name: baseName(w.path),
        branch: w.branch,
        group: groupOf(w.branch, live.has(cwdKey(w.path)), pr),
        pr: pr ? { number: pr.number, id: pr.id } : null,
        bytes: w.bytes,
        lastActivity: ms(w.lastRunAt),
      }
    })
  }, [m, env, pulls])
  const markup = worktreesHtml({
    connected,
    items,
    scannedAt: ms(m?.disk?.scanned_at),
    machine: m?.name ?? '',
    multi: machines.length > 1,
    now,
  })
  return useMemo(() => htmlOf(markup), [markup])
}
