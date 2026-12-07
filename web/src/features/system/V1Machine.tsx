import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  BatchInputJson,
  EnvironmentsJson,
  PullRequestJson,
  QueueJson,
  RunRowJson,
  SystemMachineJson,
} from '../../data/contract.ts'
import { useLiveConnected } from '../../data/live.ts'
import {
  useCleanupBatches,
  useEnvironments,
  useMachineCommands,
  useMemberPref,
  usePullRequests,
  useQueueAction,
  useQueueSettings,
  useQueues,
  useRamGate,
  useRunAction,
  useRuns,
  useStartRun,
  useSubmitBatch,
  useSystem,
} from '../../data/resources.ts'
import { useV1Toast } from '../../ui/v1/kit.tsx'
import { htmlOf } from '../../ui/v2/html.tsx'
import {
  adminUnitsOf,
  cleanupBarHtml,
  cleanupReportHtml,
  isActiveJob,
  type MemGroup,
  type MemKind,
  optimizeDialogHtml,
  queueHtml,
  runNo,
  type SlotStatus,
  slotPanelHtml,
  slotsHtml,
  systemHtml,
  type V1Gauges,
  type V1Job,
  type V1Slot,
  WT_BULK,
  WT_TITLE,
  type WtCleanup,
  type WtGroup,
  type WtItem,
  worktreeDeleteHtml,
  worktreesHtml,
  wtSingle,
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
  // Orphan trees «Otimizar memória» may end (executor/crates/executor/src/reclaim.rs).
  residual: ['Processos órfãos', 'residual'],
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

/** How a lane unit reads as up: the states devlanes reports for a unit that is serving, answering its check or not. */
const UP = /^(running|ready|up|healthy|unhealthy|started)$/i
/** A unit that is up but fails its health check: cx-env's `health: 'unhealthy'` (bound, not answering). */
const UNHEALTHY = /^unhealthy$/i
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
          url: u.urls[0] ?? null,
          // devlanes measures one process per unit (its pid); a reading from before these fields shows none.
          procs: u.pid === undefined ? null : u.pid === null ? 0 : 1,
          memoryBytes: u.memoryBytes ?? null,
          cpuPct: u.cpuPct ?? null,
          health: UNHEALTHY.test(u.state) ? 'unhealthy' : null,
          healthDetail: u.reason ?? null,
        })),
        regenJobType: last?.jobType ?? w.live[0]?.jobType ?? null,
        live: w.live.length,
      }
    })
}

const ENDED_RUN = new Set(['finished', 'failed', 'stopped', 'orphaned', 'skipped'])
// Runs a lane-read was already queued for, across screens: the grid and the panel both mount the hook.
const LANE_READ_QUEUED = new Set<string>()

/**
 * A devlanes-unit run reads its lane only when it starts, so the units it started or stopped would show as before. When
 * the newest run of a worktree is one that ended after its last reading, a lane-read run (an `environment` job type
 * with a no-op command) reads the lane again. A project without the lane-read job type just keeps the older reading.
 */
function useLaneRefresh(env: EnvironmentsJson | null | undefined) {
  const { start } = useStartRun()
  useEffect(() => {
    for (const w of env?.worktrees ?? []) {
      const last = w.lastRun
      if (last?.jobType !== 'devlanes-unit' || !ENDED_RUN.has(last.state) || LANE_READ_QUEUED.has(last.id)) continue
      if (w.environment && (ms(w.environment.at) ?? 0) >= (ms(last.at) ?? 0)) continue
      LANE_READ_QUEUED.add(last.id)
      void start({ jobType: 'lane-read', cwd: w.cwd, machine: w.machine }).catch(() => undefined)
    }
  }, [env, start])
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
  useLaneRefresh(env)
  const slots = useMemo(() => slotsOf(env, system?.machines ?? []), [env, system])
  const machine = pickMachine(system?.machines ?? [], slots[0]?.machine ?? '')
  const ram = useRamGate()
  const toast = useV1Toast()
  const machineName = machine?.name ?? null
  useEffect(() => {
    const click = async (e: MouseEvent) => {
      const toggle = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-ram-gate]') : null
      if (!toggle || toggle.classList.contains('busy') || !machineName) return
      const bypass = toggle.dataset.ramGate === 'on'
      try {
        await ram.set({ machine: machineName, bypass })
        toast(
          bypass ? 'Trava de memória desligada: os jobs na fila tentam de novo sem ela.' : 'Trava de memória religada.',
          'ok',
        )
      } catch (err) {
        toast(`Trava de memória: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    document.addEventListener('click', click)
    return () => document.removeEventListener('click', click)
  }, [machineName, ram.set, toast])
  const markup = slotsHtml({
    gauges: gaugesOf(machine, connected),
    slots,
    queueLoad,
    selected,
    now,
    ramMachine: machineName,
    ramGateBypassed: machine?.ramGateBypassed ?? false,
    ramBusy: ram.pending,
  })
  return useMemo(() => htmlOf(markup), [markup])
}

const UNIT_PENDING_MS = 120_000
const RESTART_PENDING_MS = 30_000

/** One slot's panel (cx-env `slotPanel` with its kill, regenerate, open and service switch handlers). */
export function useSlotPanel(n: number | null): { kicker: string; title: string; body: React.ReactNode } | null {
  const now = useNow()
  const toast = useV1Toast()
  const system = useSystem().data
  const env = useEnvironments().data
  const { run } = useRunAction()
  const { start } = useStartRun()
  const [armed, setArmed] = useState<{ kill: number; regen: number }>({ kill: 0, regen: 0 })
  const [busy, setBusy] = useState(false)
  // `<slot>/<unit>` → whether the unit was up when its switch was clicked: pending until the lane reports the other
  // state (cx-env's `mark`), or the run that turns it failed.
  const [pending, setPending] = useState<Map<string, boolean>>(new Map())
  useLaneRefresh(env)
  const slots = useMemo(() => slotsOf(env, system?.machines ?? []), [env, system])
  const s = slots.find((x) => x.slot === n) ?? null
  useEffect(() => {
    if (!s || pending.size === 0) return
    const settled = [...pending].filter(([key, wasUp]) => {
      const unit = s.services.find((x) => `${s.slot}/${x.name}` === key)
      return !unit || unit.up !== wasUp
    })
    if (settled.length === 0) return
    setPending((p) => {
      const next = new Map(p)
      for (const [key] of settled) next.delete(key)
      return next
    })
  }, [s, pending])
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
      const sw = e.target.closest<HTMLButtonElement>('button.sw[data-service]')
      if (sw) {
        if (sw.disabled) return
        const name = sw.dataset.service ?? ''
        const up = sw.dataset.up === '1'
        const key = `${s.slot}/${name}`
        const unmark = () =>
          setPending((p) => {
            const next = new Map(p)
            next.delete(key)
            return next
          })
        setPending((p) => new Map(p).set(key, up))
        // A run that fails leaves the unit as it was; the switch comes back after devlanes start's own wait.
        setTimeout(unmark, UNIT_PENDING_MS)
        try {
          await start({ jobType: 'devlanes-unit', cwd: s.cwd, machine: s.machine, args: [up ? 'stop' : 'start', name] })
          toast(up ? `${name}: parando em wt${s.slot}.` : `${name}: subindo em wt${s.slot}; o log fica no run.`, 'ok')
        } catch (err) {
          unmark()
          toast(`${name}: ${err instanceof Error ? err.message : String(err)}`)
        }
        return
      }
      // Reiniciar (P5-T122, cx-env `[data-restart]`): `devlanes restart <unit>` in the slot's worktree. The unit stays up,
      // so its "Reiniciando…" lasts cx-env's 30 s mark instead of waiting for a state change.
      const restart = e.target.closest<HTMLButtonElement>('button[data-restart]')
      if (restart) {
        if (restart.disabled) return
        const name = restart.dataset.restart ?? ''
        const key = `${s.slot}/${name}`
        const unmark = () =>
          setPending((p) => {
            const next = new Map(p)
            next.delete(key)
            return next
          })
        setPending((p) => new Map(p).set(key, true))
        setTimeout(unmark, RESTART_PENDING_MS)
        try {
          await start({ jobType: 'devlanes-unit', cwd: s.cwd, machine: s.machine, args: ['restart', name] })
          toast(`${name}: derrubado e subindo de novo em wt${s.slot}; o log fica no run.`, 'ok')
        } catch (err) {
          unmark()
          toast(`${name}: ${err instanceof Error ? err.message : String(err)}`)
        }
        return
      }
      // Subir admin (cx-env `[data-admin]`): `devlanes start` of the lane's admin units, API first; "Subindo admin…"
      // lasts until the admin web unit reads up, as a switch does.
      const adminButton = e.target.closest<HTMLButtonElement>('button[data-admin]')
      const admin = adminUnitsOf(s)
      if (adminButton && admin) {
        if (adminButton.disabled) return
        const key = `${s.slot}/${admin.web.name}`
        const unmark = () =>
          setPending((p) => {
            const next = new Map(p)
            next.delete(key)
            return next
          })
        setPending((p) => new Map(p).set(key, false))
        setTimeout(unmark, UNIT_PENDING_MS)
        try {
          await start({ jobType: 'devlanes-unit', cwd: s.cwd, machine: s.machine, args: ['start', ...admin.names] })
          toast(`wt${s.slot}: admin subindo (${admin.names.join(' e ')}); o log fica no run.`, 'ok')
        } catch (err) {
          unmark()
          toast(`Subir admin: ${err instanceof Error ? err.message : String(err)}`)
        }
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
        // A lane with units up and no run holding it (started by hand, or by a unit switch) goes down whole:
        // `devlanes stop` with no unit stops them all.
        if (kill && s.services.some((x) => x.up))
          await start({ jobType: 'devlanes-unit', cwd: s.cwd, machine: s.machine, args: ['stop'] })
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
        { killArmed: armed.kill > now, regenArmed: armed.regen > now, busy, pending: new Set(pending.keys()) },
        now,
        slots,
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
  const toast = useV1Toast()
  const commands = useMachineCommands()
  const [optimize, setOptimize] = useState<string | null>(null)
  const machineName = m?.name ?? ''
  const reclaimRead = m?.memory?.reclaim
  const candidates = useMemo(() => reclaimRead ?? [], [reclaimRead])
  useEffect(() => {
    const click = async (e: MouseEvent) => {
      if (!(e.target instanceof Element)) return
      const restart = e.target.closest<HTMLButtonElement>('[data-restart-daemon]')
      if (restart && !restart.disabled) {
        try {
          await commands.restart(machineName)
          toast('Reiniciando o daemon. A página reconecta sozinha.', 'ok')
        } catch (err) {
          toast(`Reiniciar: ${err instanceof Error ? err.message : String(err)}`)
        }
        return
      }
      const open = e.target.closest<HTMLButtonElement>('[data-optimize]')
      if (open && !open.disabled && candidates.length > 0)
        setOptimize(
          optimizeDialogHtml(
            candidates.map((c) => ({
              pid: c.pid,
              name: c.name,
              bytes: c.bytes,
              processes: c.processes,
              reason: c.reason,
              commandLine: c.command_line,
            })),
          ),
        )
    }
    document.addEventListener('click', click)
    return () => document.removeEventListener('click', click)
  }, [commands, machineName, candidates, toast])
  // The checked boxes are read when the form submits: the dialog's content is markup, not React state.
  const kill = async () => {
    const pids = [...document.querySelectorAll<HTMLInputElement>('[data-optimize-form] input[name="pid"]:checked')].map(
      (i) => Number(i.value),
    )
    if (pids.length === 0) return
    try {
      const r = await commands.reclaim({ machine: machineName, pids })
      const skipped = r.skipped.length
      toast(
        `${r.killed.length} processo(s) encerrado(s) · ~${Math.round(r.freedBytes / 1024 ** 2)} MB liberados${skipped ? ` · ${skipped} já não eram residuais` : ''}.`,
        'ok',
      )
    } catch (err) {
      toast(`Otimizar memória: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const markup = m
    ? systemHtml({
        connected,
        machines: machines.map((x) => ({ id: x.id, name: x.name })),
        machine: m.name,
        executor: m.executorVersion,
        reportAt: ms(m.reportAt),
        gauges: gaugesOf(m, connected),
        cpuCount: m.figures?.cpuCount ?? null,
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
        docker: m.docker
          ? {
              error: m.docker.error,
              vmMemoryBytes: m.docker.vm_memory_bytes,
              vmCpus: m.docker.vm_cpus,
              containers: m.docker.containers.map((c) => ({
                name: c.name,
                memoryBytes: c.memory_bytes,
                memoryLimitBytes: c.memory_limit_bytes,
                cpuPct: c.cpu_percent,
              })),
              broker: m.docker.broker && {
                memoryUsedBytes: m.docker.broker.memory_used_bytes,
                memoryLimitBytes: m.docker.broker.memory_limit_bytes,
                memAlarm: m.docker.broker.memory_alarm,
                diskAlarm: m.docker.broker.disk_alarm,
              },
              brokerError: m.docker.broker_error,
            }
          : null,
        reclaim:
          m.connected && m.commands.includes('reclaim')
            ? { count: candidates.length, bytes: candidates.reduce((a, c) => a + c.bytes, 0) }
            : null,
        canRestart: m.connected && m.commands.includes('machine-commands'),
        health: {
          verdict: m.health.verdict,
          checks: m.health.checks.map((c) => ({ name: c.key, verdict: c.verdict, detail: c.detail })),
        },
        now,
      })
    : '<div class="head" data-key="head"><div><h1>Computador</h1><div class="sub">nenhuma máquina pareada</div></div></div><div class="empty">Pareie uma máquina com `devrounds-executor pair` para ver memória, CPU e worktrees dela aqui.</div>'
  const screen = useMemo(() => htmlOf(markup), [markup])
  return (
    <>
      {screen}
      <HtmlDialog markup={optimize} onClose={() => setOptimize(null)} onSubmit={(v) => v === 'kill' && kill()} />
    </>
  )
}

/* ---------- Worktrees ---------- */

function groupOf(branch: string | null, inUse: boolean, pr: PullRequestJson | undefined): WtGroup {
  if (inUse) return 'in-use'
  if (pr) return pr.state === 'open' ? 'open' : pr.state === 'merged' ? 'merged' : 'closed'
  return branch === null ? 'detached' : 'no-pr'
}
const PULLS = new URLSearchParams({ state: 'all', limit: '200' })
// A scan stops at its one-minute budget (serve.rs DISK_TIME); the next report carries it and arrives over `machine`.
const RESCAN_WAIT_MS = 180_000
// An open pull request names the branch before a merged one, and a merged before a closed one.
const PR_RANK: Record<string, number> = { open: 0, merged: 1, closed: 2 }

export function V1WorktreesScreen({ machine: wanted }: { machine: string }) {
  useGo()
  const now = useNow()
  const connected = useLiveConnected()
  // The scan a rescan was asked over: "relendo…" lasts until the executor reports a newer one or RESCAN_WAIT_MS pass.
  const [scanFrom, setScanFrom] = useState<number | null | undefined>(undefined)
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
        pr: pr ? { number: pr.number, id: pr.id, headSha: pr.headSha } : null,
        bytes: w.bytes,
        lastActivity: ms(w.lastRunAt),
      }
    })
  }, [m, env, pulls])
  const toast = useV1Toast()
  const cleanup = useWorktreeCleanup()
  const running = cleanup.view?.running === true
  const [ask, setAsk] = useState<{ markup: string; items: WtItem[]; label: string } | null>(null)
  const machineName = m?.name ?? ''
  const { rescan } = useMachineCommands()
  const scannedAt = ms(m?.disk?.scanned_at)
  const scanning = scanFrom !== undefined && scannedAt === scanFrom
  useEffect(() => {
    if (scanFrom === undefined) return
    if (scannedAt !== scanFrom) return setScanFrom(undefined)
    const timer = setTimeout(() => setScanFrom(undefined), RESCAN_WAIT_MS)
    return () => clearTimeout(timer)
  }, [scanFrom, scannedAt])
  useEffect(() => {
    const click = async (e: MouseEvent) => {
      if (!(e.target instanceof Element)) return
      const scan = e.target.closest<HTMLButtonElement>('[data-wt-scan]')
      if (scan) {
        if (scan.disabled) return
        setScanFrom(scannedAt)
        try {
          await rescan(machineName)
          toast('Lendo as worktrees de novo…', 'ok')
        } catch (err) {
          setScanFrom(undefined)
          toast(`Ler worktrees: ${err instanceof Error ? err.message : String(err)}`)
        }
        return
      }
      const group = e.target.closest<HTMLElement>('[data-wt-group]')
      if (group) {
        const g = group.dataset.wtGroup as WtGroup
        if (!WT_BULK.has(g)) return
        const ok = (items ?? []).filter((i) => i.group === g)
        const note = `${g === 'merged' ? 'Pasta e branch local.' : 'Só a pasta; a branch fica.'} Roda em segundo plano, 3 por vez; cada uma é conferida de novo antes de sair.`
        setAsk({
          markup: worktreeDeleteHtml(
            `Excluir ${ok.length} ${WT_TITLE[g].toLowerCase()}?`,
            ok.map((i) => i.name),
            note,
          ),
          items: ok,
          label: g,
        })
        return
      }
      const one = e.target.closest<HTMLElement>('[data-wt-one]')
      if (one) {
        const item = (items ?? []).find((i) => i.path === one.dataset.wtOne)
        if (!item || !wtSingle(item.group)) return
        setAsk({
          markup: worktreeDeleteHtml(
            `Excluir ${item.name}?`,
            [item.path],
            'Só a pasta (a branch fica, exceto em PR mergeada). Conferida de novo antes de sair.',
          ),
          items: [item],
          label: item.name,
        })
      }
    }
    document.addEventListener('click', click)
    return () => document.removeEventListener('click', click)
  }, [items, rescan, machineName, scannedAt, toast])
  const confirm = async () => {
    if (!ask) return
    try {
      await cleanup.start(machineName, ask.items, ask.label)
      toast('Limpeza iniciada: o progresso aparece no topo de qualquer aba.', 'ok')
    } catch (err) {
      toast(`Excluir worktrees: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const markup = worktreesHtml({
    connected,
    items,
    scannedAt,
    machine: machineName,
    multi: machines.length > 1,
    running,
    scanning,
    canScan: m?.connected === true && m.commands.includes('machine-commands'),
    now,
  })
  const screen = useMemo(() => htmlOf(markup), [markup])
  return (
    <>
      {screen}
      <HtmlDialog
        markup={ask?.markup ?? null}
        onClose={() => setAsk(null)}
        onSubmit={(v) => v === 'delete' && confirm()}
      />
    </>
  )
}

/* ---------- The cleanup (cx-env `snap.worktrees.cleanup`, `cleanupBar`, `openCleanupReport`) ---------- */

// The queue every cleanup runs in: 3 folders at a time, as cx-env deletes them, and paused and drained by the bar's
// Pausar, Retomar and Cancelar without touching other runs.
const CLEANUP_QUEUE = 'worktrees'
const CLEANUP_CONCURRENCY = 3
// POST /batches takes at most 200 jobs (jobs/batch-file.ts).
const BATCH_MAX = 200
// The member's latest cleanup, shared by every device as cx-env's snapshot is: its batches, the group or folder it
// deleted, the folder name of each job ref, and whether Cancelar drained it.
type CleanupRef = { batches: string[]; label: string; names: Record<string, string>; cancelled: boolean }
const CLEANUP_PREF = 'worktree-cleanup'
// As cx-env's `cx-env.cleanup-seen`: a dismissed bar is this browser's, not the member's.
const SEEN_KEY = 'devrounds.cleanup-seen'

const parentOf = (path: string) => path.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]*$/, '')
/** The run's own line for a kept folder (`pulada: <reason>`, cli/commands.ts), else the failure summary's last line. */
const skipReason = (summary: string | null) => {
  const lines = (summary ?? '').split('\n').filter((l) => l.trim() !== '')
  const own = lines.find((l) => l.startsWith('pulada: '))
  return own ? own.slice('pulada: '.length) : (lines.at(-1) ?? 'falhou')
}

function useWorktreeCleanup() {
  const pref = useMemberPref<CleanupRef | null>(CLEANUP_PREF, null)
  const ref = pref.value
  const { batches, runs } = useCleanupBatches(ref?.batches ?? [])
  const queue = useQueues().data?.find((q) => q.key === CLEANUP_QUEUE) ?? null
  const { submit } = useSubmitBatch()
  const { save } = useQueueSettings()
  const queueAction = useQueueAction()
  const view = useMemo((): WtCleanup | null => {
    if (!ref || batches.some((b) => b === null)) return null
    const jobs = batches.flatMap((b) => b?.jobs ?? [])
    const reasons = new Map((runs?.runs ?? []).map((r) => [r.id, r.failureSummary]))
    const name = (r: string) => ref.names[r] ?? r
    const deleted = jobs.filter((j) => j.state === 'finished').map((j) => name(j.ref))
    const skipped = jobs
      .filter((j) => j.state === 'failed')
      .map((j) => ({ name: name(j.ref), reason: skipReason(reasons.get(j.runId) ?? null) }))
    const running = jobs.some((j) => j.state === 'open')
    return {
      id: ref.batches[0] ?? '',
      label: ref.label,
      running,
      paused: running && queue?.paused === true,
      cancelled: ref.cancelled || jobs.some((j) => j.state === 'stopped'),
      total: jobs.length,
      done: deleted.length + skipped.length,
      deleted,
      skipped,
      error: null,
    }
  }, [ref, batches, runs, queue])
  /** Sends one worktree-delete job per folder; a merged folder takes its pull request's head (worktree-remove.ts). */
  const start = async (machine: string, items: WtItem[], label: string) => {
    await save({ key: CLEANUP_QUEUE, settings: { concurrency: CLEANUP_CONCURRENCY } })
    // A cleanup paused and never resumed would hold the new one.
    if (queue?.paused) await queueAction.run({ key: CLEANUP_QUEUE, verb: 'resume' })
    const names: Record<string, string> = {}
    const jobs: BatchInputJson['jobs'] = items.map((i, n) => {
      const ref = `wt-${n + 1}`
      names[ref] = i.name
      const prHead = i.group === 'merged' && i.pr?.headSha ? ['--pr-head', i.pr.headSha] : []
      return {
        ref,
        job_type: 'worktree-delete',
        cwd: parentOf(i.path),
        machine,
        queue: CLEANUP_QUEUE,
        args: [i.path, ...prHead],
      }
    })
    const ids: string[] = []
    for (let n = 0; n < jobs.length; n += BATCH_MAX) ids.push((await submit({ jobs: jobs.slice(n, n + BATCH_MAX) })).id)
    await pref.set({ batches: ids, label, names, cancelled: false })
  }
  const control = async (action: 'pause' | 'resume' | 'cancel') => {
    if (action !== 'cancel') return queueAction.run({ key: CLEANUP_QUEUE, verb: action })
    await queueAction.run({ key: CLEANUP_QUEUE, verb: 'drain' })
    // Drained, the queue stays as it was; a paused one would hold the next cleanup.
    if (queue?.paused) await queueAction.run({ key: CLEANUP_QUEUE, verb: 'resume' })
    if (ref) await pref.set({ ...ref, cancelled: true })
  }
  return { view, start, control }
}

/**
 * One cx-env dialog (`openDialog`) whose content is markup: open while `markup` is set. A `<form method="dialog">`
 * submit closes it and names the button that sent it; `[data-dlg-cancel]` and the backdrop close it.
 */
function HtmlDialog({
  markup,
  onClose,
  onSubmit,
}: {
  markup: string | null
  onClose: () => void
  onSubmit?: (value: string) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const content = useMemo(() => (markup === null ? null : htmlOf(markup)), [markup])
  useEffect(() => {
    const dlg = ref.current
    if (!dlg) return
    if (markup !== null && !dlg.open) dlg.showModal()
    if (markup === null && dlg.open) dlg.close()
  }, [markup])
  useEffect(() => {
    const dlg = ref.current
    if (!dlg) return
    const submit = (e: SubmitEvent) => {
      const button = e.submitter instanceof HTMLButtonElement ? e.submitter : null
      onSubmit?.(button?.value ?? '')
    }
    const click = (e: MouseEvent) => {
      if (e.target === dlg || (e.target instanceof Element && e.target.closest('[data-dlg-cancel]'))) dlg.close()
    }
    dlg.addEventListener('submit', submit)
    dlg.addEventListener('click', click)
    return () => {
      dlg.removeEventListener('submit', submit)
      dlg.removeEventListener('click', click)
    }
  }, [onSubmit])
  return (
    <dialog className="dlg" ref={ref} onClose={onClose}>
      {content}
    </dialog>
  )
}

/** The cleanup's bar at the top of every V1 screen, with its controls and report (page.html `cleanupBar`). */
export function V1CleanupBar() {
  const toast = useV1Toast()
  const { view, control } = useWorktreeCleanup()
  const [seen, setSeen] = useState(() => localStorage.getItem(SEEN_KEY))
  const [report, setReport] = useState(false)
  useEffect(() => {
    const click = async (e: MouseEvent) => {
      if (!(e.target instanceof Element)) return
      if (e.target.closest('[data-wt-report]')) {
        setReport(true)
        return
      }
      const dismiss = e.target.closest<HTMLElement>('[data-wt-dismiss]')
      if (dismiss) {
        localStorage.setItem(SEEN_KEY, dismiss.dataset.wtDismiss ?? '')
        setSeen(dismiss.dataset.wtDismiss ?? '')
        return
      }
      const button = e.target.closest<HTMLElement>('[data-wt-control]')
      if (!button) return
      const action = button.dataset.wtControl as 'pause' | 'resume' | 'cancel'
      const done = {
        pause: 'Pausando: as pastas que estão saindo terminam, nenhuma nova começa.',
        resume: 'Exclusão retomada.',
        cancel: 'Cancelando: as pastas que estão saindo terminam e a limpeza encerra.',
      }
      try {
        await control(action)
        toast(done[action], 'ok')
      } catch (err) {
        toast(`Limpeza: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    document.addEventListener('click', click)
    return () => document.removeEventListener('click', click)
  }, [control, toast])
  const markup = cleanupBarHtml(view, seen)
  const bar = useMemo(() => (markup ? htmlOf(markup) : null), [markup])
  return (
    <>
      {bar}
      <HtmlDialog markup={report && view ? cleanupReportHtml(view) : null} onClose={() => setReport(false)} />
    </>
  )
}
