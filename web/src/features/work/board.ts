import type { ConflictMapJson, FlowBoardRunJson, PullRequestJson, TaskView } from '../../data/contract.ts'
import { BOARD_COLORS } from '../../ui/v2/board-colors.ts'
import { ago, plural } from '../../ui/v2/format.ts'

// cx-env V2's Tarefas board (page-v2.html @7d69dd2 `KB_DEFAULT_COLUMNS`, `kbColumnOf`, `kbItems`, `prHeadState`,
// `kbCard`'s state line) over DevRounds tasks, flow runs and pull requests. One card per task: placed by its run while
// one works on it, by its pull request once the run is over. A task a person started by hand (`devrounds task start`,
// no flow run) is cx-env's `/work` outside the queue: it sits in its process column marked "fora da fila".

export type ColumnSource =
  | { kind: 'queue' }
  | { kind: 'process'; processes: string[] }
  | { kind: 'pr'; stage: 'open' | 'approval' | 'approved' }

/** One board column (member pref `board.columns`, cx-env prefs.boardColumns). */
export type BoardColumn = {
  id: string
  label: string
  color: string
  placement: 'column' | 'menu'
  source: ColumnSource
}

export const COLUMNS_PREF = 'board.columns'
/** Task key -> epoch ms it was closed off the board (cx-env prefs.closedTasks): it comes back on newer activity. */
export const CLOSED_PREF = 'board.closed'
export type ClosedTasks = Record<string, number>

export const DEFAULT_COLUMNS: BoardColumn[] = [
  { id: 'queue', label: 'Na fila', color: BOARD_COLORS.queue, placement: 'menu', source: { kind: 'queue' } },
  {
    id: 'work',
    label: 'Execução',
    color: BOARD_COLORS.work,
    placement: 'column',
    source: { kind: 'process', processes: ['work', '*'] },
  },
  {
    id: 'ship',
    label: 'Revisão',
    color: BOARD_COLORS.ship,
    placement: 'column',
    source: { kind: 'process', processes: ['ship'] },
  },
  {
    id: 'fix',
    label: 'Correção',
    color: BOARD_COLORS.round,
    placement: 'column',
    source: { kind: 'process', processes: ['check-prs', 'pr-round'] },
  },
  {
    id: 'pr-open',
    label: 'PR aberta',
    color: BOARD_COLORS.open,
    placement: 'column',
    source: { kind: 'pr', stage: 'open' },
  },
  {
    id: 'approval',
    label: 'Aguardando aprovação',
    color: BOARD_COLORS.approval,
    placement: 'column',
    source: { kind: 'pr', stage: 'approval' },
  },
  {
    id: 'approved',
    label: 'Aprovadas',
    color: BOARD_COLORS.approved,
    placement: 'menu',
    source: { kind: 'pr', stage: 'approved' },
  },
]

export const PR_STAGES: [stage: 'open' | 'approval' | 'approved', label: string][] = [
  ['open', 'PR aberta (review, CI, correções)'],
  ['approval', 'PR aguardando aprovação'],
  ['approved', 'PR aprovada ou mergeada'],
]
/** What the editor's processes field suggests: DevRounds' delivery processes plus `*`. */
export const PROCESS_HINTS = ['work', 'ship', 'pr-round', 'check-prs', '*']

/** The pseudo column of the cards no column reflects ("Sem coluna" in the bar). */
export const NO_COLUMN = '__none'
const STALE_MS = 3 * 24 * 3600_000
const APPROVED_MAX = 15

export type Stage = 'queue' | 'live' | 'stopped' | 'open' | 'approval' | 'approved'
export type Tone = '' | 'ok' | 'bad' | 'warn' | 'merged' | 'info'

/** The run that speaks for a card (cx-env's run task): a flow run, or the hand-started task (`outside`). */
export type BoardRun = {
  tag: string
  flow: string
  /** What places a live run: the delivery flow's `work` or `ship`, else the flow (`pr-round`). */
  process: string
  group: 'active' | 'stopped' | 'done'
  runId: string | null
  createdAt: number
  endedAt: number | null
  nodeLabel: string | null
  stopReason: string | null
  /** A person cancelled it: nobody is needed, so it leaves the board unless its PR keeps it. */
  decided: boolean
}

export type HeadState = { cls: Tone; title: string; why: string }

export type BoardItem = {
  id: string
  task: TaskView | null
  run: BoardRun
  pr: PullRequestJson | null
  outside: boolean
  stage: Stage
  at: number
  head: HeadState | null
  needed: number
  col: string | null
}

const ms = (at: string | null | undefined) => (at ? Date.parse(at) : 0)

/** "[BACK] [BROADCAST] - MELHORIA - Aposentar…" -> the plain title plus "BACK · BROADCAST · Melhoria". */
export function splitTitle(raw: string | null | undefined): { title: string; meta: string } {
  let rest = String(raw ?? '').trim()
  const areas: string[] = []
  for (let m = /^\[([^\]]{1,24})\]\s*/.exec(rest); m; m = /^\[([^\]]{1,24})\]\s*/.exec(rest)) {
    areas.push(m[1].trim())
    rest = rest.slice(m[0].length)
  }
  rest = rest.replace(/^[-–·:]\s*/, '')
  const kind = /^([A-ZÀ-Ý]{2,14}(?: [A-ZÀ-Ý]{2,14})?)\s+[-–]\s+/.exec(rest)
  if (kind) rest = rest.slice(kind[0].length)
  const kindLabel = kind ? kind[1].charAt(0) + kind[1].slice(1).toLowerCase() : null
  return { title: rest, meta: [...areas, kindLabel].filter(Boolean).join(' · ') }
}

/** The column a card goes to (cx-env kbColumnOf): a named process beats `*`; null = no column reflects it. */
export function columnOf(stage: Stage, process: string, columns: BoardColumn[]): string | null {
  if (stage === 'queue') {
    const q = columns.find((c) => c.source.kind === 'queue')
    if (q) return q.id
  }
  if (stage === 'queue' || stage === 'live' || stage === 'stopped') {
    const procs = columns.filter((c) => c.source.kind === 'process')
    const has = (c: BoardColumn, p: string) => c.source.kind === 'process' && c.source.processes.includes(p)
    return (procs.find((c) => has(c, process)) ?? procs.find((c) => has(c, '*')))?.id ?? null
  }
  return columns.find((c) => c.source.kind === 'pr' && c.source.stage === stage)?.id ?? null
}

/** The PR's state as the V2 chip classes read it (`open`, `draft`, `merged`, `closed`; CI `pass`, `fail`, `pending`). */
export const prStateOf = (pr: PullRequestJson) => (pr.state === 'open' && pr.draft ? 'draft' : pr.state)
export const ciOf = (pr: PullRequestJson) =>
  pr.ci === 'success' ? 'pass' : pr.ci === 'failure' ? 'fail' : pr.ci === 'pending' ? 'pending' : null
export const mergedAt = (pr: PullRequestJson) => ms(pr.sourceUpdatedAt ?? pr.lastEventAt)
/** DevRounds asks one approval before a merge (lib/merge.ts mergeReadiness). */
export const approvalsNeeded = (pr: PullRequestJson) => (pr.review === 'approved' ? 0 : 1)

/** The merge box header (cx-env prHeadState): conflict, blocked, waiting for checks, draft, behind or ready. */
export function headState(pr: PullRequestJson, now = Date.now()): HeadState {
  if (pr.state === 'merged') return { cls: 'merged', title: 'Mergeada', why: `Há ${ago(mergedAt(pr), now)}.` }
  if (pr.state === 'closed') return { cls: 'bad', title: 'PR fechada sem merge', why: '' }
  if (pr.mergeable === false)
    return {
      cls: 'bad',
      title: 'Conflito com a trunk',
      why: 'Sincronize com a trunk e resolva os conflitos antes do merge.',
    }
  const failures = pr.checks.failure
  if (failures > 0 || pr.ci === 'failure')
    return {
      cls: 'bad',
      title: 'Merge bloqueado',
      why: `${plural(Math.max(1, failures), 'check falhou', 'checks falharam')}.`,
    }
  if (pr.review === 'changes_requested')
    return { cls: 'bad', title: 'Merge bloqueado', why: 'Mudanças pedidas na review.' }
  const total = pr.checks.success + pr.checks.failure + pr.checks.pending
  if (pr.ci !== 'success' || pr.checks.pending > 0)
    return {
      cls: 'warn',
      title: 'Aguardando checks',
      why:
        total > 0
          ? `${total - pr.checks.pending} de ${plural(total, 'check terminado', 'checks terminados')}.`
          : 'Nenhum check reportado ainda.',
    }
  if (pr.draft) return { cls: 'warn', title: 'PR em rascunho', why: 'Marque como pronta para review antes do merge.' }
  const needed = approvalsNeeded(pr)
  if (needed > 0)
    return {
      cls: 'bad',
      title: 'Merge bloqueado',
      why: `${plural(needed, 'aprovação ainda necessária', 'aprovações ainda necessárias')}.`,
    }
  if (pr.behind) return { cls: 'warn', title: 'Atrás da trunk', why: 'Atualize a branch antes do merge.' }
  return { cls: 'ok', title: 'Pronta para merge', why: 'Checks verdes e nada bloqueia o merge.' }
}

/** What on the open PR waits for someone (cx-env prAttention): a conflict, failed checks, changes asked. */
export const prNeedsAttention = (pr: PullRequestJson) =>
  pr.state === 'open' && (pr.mergeable === false || pr.ci === 'failure' || pr.review === 'changes_requested')

/** How a flow run reads as a board run: the delivery flow's live node says whether it implements or ships. */
function boardRun(run: FlowBoardRunJson, deliveryFlow: string, ship: Set<string>): BoardRun {
  const nodes = run.node?.split(',') ?? []
  const process = run.flow !== deliveryFlow ? run.flow : nodes.some((n) => ship.has(n)) ? 'ship' : 'work'
  return {
    tag: run.task,
    flow: run.flow,
    process,
    group: run.state === 'running' ? 'active' : run.state === 'done' ? 'done' : 'stopped',
    runId: run.id,
    createdAt: ms(run.startedAt),
    endedAt: run.endedAt ? ms(run.endedAt) : null,
    nodeLabel: nodes.length > 0 ? nodes.join(', ') : null,
    stopReason: run.state === 'parked' ? (run.reason ?? 'parked') : run.reason,
    decided: run.state === 'cancelled',
  }
}

/**
 * The board's cards (cx-env kbItems), newest activity first. `runs` are each task's newest run of the delivery flow
 * or its round flow; `pulls` any state, most recently changed first. Stopped runs and approved cards older than three
 * days leave; the approved ones keep at least APPROVED_MAX plus everything merged today.
 */
export function boardItems(input: {
  tasks: TaskView[]
  runs: FlowBoardRunJson[]
  pulls: PullRequestJson[]
  columns: BoardColumn[]
  deliveryFlow: string
  ship: Set<string>
  now?: number
}): BoardItem[] {
  const now = input.now ?? Date.now()
  const taskOf = new Map(input.tasks.map((t) => [t.key, t]))
  const pullsOf = new Map<string, PullRequestJson[]>()
  for (const pr of input.pulls) if (pr.task) pullsOf.set(pr.task, [...(pullsOf.get(pr.task) ?? []), pr])
  const prOf = (key: string) => {
    const list = pullsOf.get(key) ?? []
    return list.find((p) => p.state === 'open') ?? list[0] ?? null
  }

  const raw: { id: string; run: BoardRun; pr: PullRequestJson | null; outside: boolean }[] = []
  const seen = new Set<string>()
  for (const r of input.runs) {
    if (seen.has(r.task)) continue
    seen.add(r.task)
    raw.push({ id: r.task, run: boardRun(r, input.deliveryFlow, input.ship), pr: prOf(r.task), outside: false })
  }
  // Started by hand, no flow run on it: in its process column while the task is in progress.
  for (const t of input.tasks) {
    if (seen.has(t.key) || t.state !== 'in_progress') continue
    seen.add(t.key)
    const run: BoardRun = {
      tag: t.key,
      flow: 'work',
      process: 'work',
      group: 'active',
      runId: null,
      createdAt: ms(t.startedAt),
      endedAt: null,
      nodeLabel: null,
      stopReason: null,
      decided: false,
    }
    raw.push({ id: t.key, run, pr: prOf(t.key), outside: true })
  }

  const out: Omit<BoardItem, 'col'>[] = []
  for (const it of raw) {
    const { run, pr } = it
    const base = { ...it, task: taskOf.get(it.id) ?? null, head: null, needed: 0 }
    const endedAt = run.endedAt ?? run.createdAt
    const mootRound = run.flow !== input.deliveryFlow && !it.outside && pr !== null && pr.state !== 'open'
    if (run.group === 'active' && !mootRound) {
      out.push({ ...base, stage: 'live', at: run.createdAt })
      continue
    }
    if (pr === null || pr.state === 'closed') {
      if (run.group === 'stopped' && !run.decided && now - endedAt < STALE_MS)
        out.push({ ...base, stage: 'stopped', at: endedAt })
      continue
    }
    const head = headState(pr, now)
    const needed = approvalsNeeded(pr)
    const approved = pr.state === 'merged' || head.cls === 'ok' || (pr.review === 'approved' && head.cls !== 'bad')
    if (approved) {
      if (now - endedAt < STALE_MS) out.push({ ...base, stage: 'approved', at: endedAt, head, needed })
      continue
    }
    const waiting =
      needed > 0 && pr.review !== 'changes_requested' && pr.ci === 'success' && !pr.draft && pr.mergeable !== false
    out.push({ ...base, stage: waiting ? 'approval' : 'open', at: endedAt, head, needed })
  }
  out.sort((a, b) => b.at - a.at)
  const today = new Date(now).setHours(0, 0, 0, 0)
  const approvedAll = out.filter((x) => x.stage === 'approved')
  const keep = new Set([
    ...approvedAll.slice(0, APPROVED_MAX),
    ...approvedAll.filter((x) => (x.pr && x.pr.state === 'merged' ? mergedAt(x.pr) : x.at) >= today),
  ])
  return out
    .filter((x) => x.stage !== 'approved' || keep.has(x))
    .map((x) => ({ ...x, col: columnOf(x.stage, x.run.process, input.columns) }))
}

/** The board without the cards closed since their last activity (cx-env kbVisible). */
export const visibleItems = (items: BoardItem[], closed: ClosedTasks) =>
  items.filter((x) => !(closed[x.id] !== undefined && closed[x.id] >= x.at))

export const isLive = (x: BoardItem) => x.run.group === 'active' && x.run.runId !== null
/** An open PR nobody works on: "Solicitar correção" (the round flow as the person) can go to it. */
export const isFixable = (x: BoardItem) => !isLive(x) && !x.outside && x.pr?.state === 'open'
export const needsFix = (x: BoardItem) => isFixable(x) && x.pr !== null && prNeedsAttention(x.pr)

const STOP_CODES: Record<string, string> = {
  AGENT_NO_OUTCOME: 'Terminou sem deixar resultado no state',
  AGENT_ABORTED: 'Abortada',
  ENGINE_ERROR: 'Erro do motor',
  LOOP_LIMIT: 'Passou do limite de voltas',
  NO_EDGE: 'Sem próximo passo para o resultado',
}

/** A stop reason in Portuguese (cx-env stopReasonText + kbStopText); a parked run says it waits for a person. */
export function stopText(reason: string | null): string {
  if (!reason) return 'Parada sem motivo registrado'
  if (reason === 'parked') return 'Parada esperando uma pessoa'
  const child = /^(\d+) of (\d+) child runs did not end done$/.exec(reason)
  if (child)
    return child[2] === '1'
      ? 'A execução filha não terminou'
      : `${child[1]} de ${child[2]} execuções filhas não terminaram`
  const m = /^([A-Z][A-Z_]+):\s*(.*)$/s.exec(reason)
  if (!m || !STOP_CODES[m[1]]) return reason
  return m[1] === 'AGENT_ABORTED' && m[2] ? `${STOP_CODES[m[1]]}: ${m[2]}` : STOP_CODES[m[1]]
}

/** The card's state line and its class (cx-env kbCard). */
export function cardState(it: BoardItem, now = Date.now()): { text: string; cls: Tone } {
  const { run, pr } = it
  if (it.stage === 'queue') return { text: `na fila há ${ago(run.createdAt, now)}`, cls: '' }
  if (it.stage === 'stopped') return { text: stopText(run.stopReason), cls: 'bad' }
  if (it.stage === 'live')
    return {
      text: [run.nodeLabel, run.createdAt ? `há ${ago(run.createdAt, now)}` : null].filter(Boolean).join(' · '),
      cls: '',
    }
  if (it.stage === 'approval')
    return { text: plural(it.needed, 'aprovação necessária', 'aprovações necessárias'), cls: '' }
  if (pr?.state === 'merged') return { text: `Mergeada · há ${ago(mergedAt(pr), now)}`, cls: 'merged' }
  if (it.head) return { text: [it.head.title, it.head.why].filter(Boolean).join(' · '), cls: it.head.cls }
  return { text: '', cls: '' }
}

/** The conflict map by PR number (cx-env's `/api/prs/conflicts` shape): pairs, trunk conflicts and the merge order. */
export type Conflicts = {
  pairs: { a: number; b: number; files: string[] }[]
  trunk: number[]
  order: number[]
  ready: Set<number>
}

export function conflictsOf(map: ConflictMapJson | null | undefined): Conflicts | null {
  if (!map) return null
  const numberOf = new Map(map.pullRequests.map((p) => [p.id, p.number]))
  const num = (id: string) => numberOf.get(id) ?? 0
  return {
    pairs: map.overlaps.map((o) => ({ a: num(o.a), b: num(o.b), files: o.files })),
    trunk: map.pullRequests.filter((p) => p.mergeable === false).map((p) => p.number),
    order: map.order.map(num),
    ready: new Set(map.pullRequests.filter((p) => p.ready).map((p) => p.number)),
  }
}

/** The peer PRs `n` conflicts with, each with the shared files (cx-env prConflictPeers). */
export const conflictPeers = (n: number, c: Conflicts | null) =>
  (c?.pairs ?? []).filter((p) => p.a === n || p.b === n).map((p) => ({ pr: p.a === n ? p.b : p.a, files: p.files }))

/** The drawer's orders (cx-env KB_DR_SORTS). */
export const DRAWER_SORTS: [id: 'merge' | 'activity' | 'tag', label: string][] = [
  ['merge', 'Merge mais recente'],
  ['activity', 'Atividade mais recente'],
  ['tag', 'TAG'],
]
export type DrawerSort = (typeof DRAWER_SORTS)[number][0]

export function drawerOrder(list: BoardItem[], sort: DrawerSort): BoardItem[] {
  const merged = (x: BoardItem) => (x.pr?.state === 'merged' ? mergedAt(x.pr) : Number.POSITIVE_INFINITY)
  const by =
    sort === 'tag'
      ? (a: BoardItem, b: BoardItem) => a.id.localeCompare(b.id, 'pt-BR', { numeric: true })
      : sort === 'activity'
        ? (a: BoardItem, b: BoardItem) => b.at - a.at
        : (a: BoardItem, b: BoardItem) => merged(b) - merged(a) || b.at - a.at
  return [...list].sort(by)
}

/** TAG, title or PR number (with or without #), accents ignored. */
export function drawerMatch(x: BoardItem, q: string): boolean {
  if (!q) return true
  const fold = (v: unknown) =>
    String(v ?? '')
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, '')
      .toLowerCase()
  const hay = fold([x.id, x.task?.title, x.pr?.title, x.pr ? `#${x.pr.number}` : ''].join(' '))
  return fold(q)
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w))
}

/** Checks a column list from the pref: anything malformed falls back to the defaults. */
export function columnsOf(value: unknown): BoardColumn[] {
  if (!Array.isArray(value) || value.length === 0) return DEFAULT_COLUMNS
  const ok = value.every(
    (c) =>
      c &&
      typeof c.id === 'string' &&
      typeof c.label === 'string' &&
      typeof c.color === 'string' &&
      (c.placement === 'column' || c.placement === 'menu') &&
      c.source &&
      ['queue', 'process', 'pr'].includes(c.source.kind),
  )
  return ok ? (value as BoardColumn[]) : DEFAULT_COLUMNS
}
