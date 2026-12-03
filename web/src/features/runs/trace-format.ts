// cx-env's Rastro formatters (src/ui/trace-format.ts @7d69dd2), vendored line for line for the Atividade screen
// (P5-T55) so the list and the run read the same words, counts and clocks. DevRounds adds one status, `done`: a flow
// that finished without a pull request (control-plane flows/trace.ts). Edit with cx-env.

/**
 * Formatters of the Rastro screen (docs/design/esteira-preview/rastro-*-mobile.html). `page-source.ts` inlines this
 * file into `page.html` with its types erased, like `optimistic.ts`: keep it pure, self-contained, free of Node APIs, and
 * every name prefixed with `trace`/`TRACE_` (it shares the page script's scope).
 */

/**
 * Run status (what one run itself did: the run screen) -> [pt-BR label, design chip class, one-line legend for `title`].
 * `paused` has no design colour: it borrows the neutral one.
 */
export const TRACE_STATUS: Record<string, [string, string, string]> = {
  running: ['em andamento', 's-run', 'em andamento: esta execução teve atividade nas últimas 24 h'],
  ready: ['pronta para o ship', 's-ready', 'pronta para o ship: este /work terminou e entregou a task para o /ship'],
  shipped: ['PR aberta', 's-pr', 'PR aberta: este /ship abriu a PR'],
  aborted: ['abortada', 's-abort', 'abortada: esta execução foi encerrada antes do fim'],
  abandoned: [
    'abandonada',
    's-aband',
    'abandonada: esta execução não registrou o fim (outra execução da mesma task começou, ou 24 h sem atividade)',
  ],
  failed: ['falhou', 's-fail', 'falhou: esta execução terminou com falha'],
  paused: ['pausada', 's-abort', 'pausada: esta execução parou esperando uma decisão'],
  'no-signal': [
    'sem sinal',
    's-int',
    'sem sinal: esta execução não registrou o fim e não deu sinal (etapa, marcador ou mensagem) há mais de 30 min',
  ],
  done: ['concluída', 's-pr', 'concluída: este fluxo terminou sem abrir PR'],
}

/**
 * An open run with no signal (step start/end, pipeline-metrics marker or linked transcript message: `lastSignalAt`) for
 * this long reads "sem sinal" instead of "em andamento". Transcript messages reach the trace DB only on the daemon's
 * trace sync (every 5 min, daemon.ts `startTraceSync`), and one tool call (a test suite, a cx-env job wait) can keep a
 * session silent for 10-20 min, so the threshold is several sync periods: 30 min, the same "parada" span the daemon
 * already uses for a stalled PR (`PR_STALL_MS`) and a stalled queue (`QUEUE_STALL_SEC`). The daemon keeps the run
 * `running` until 24 h of silence (attribute.ts `ABANDONED_AFTER_MS`); this only changes how the screen words it.
 */
export const TRACE_NO_SIGNAL_MS = 30 * 60_000

/** true when an open run's last signal is older than `TRACE_NO_SIGNAL_MS`; no `lastSignalAt` (older daemon) never is. */
export function traceSilent(lastSignalAt: number | null | undefined, now: number): boolean {
  return typeof lastSignalAt === 'number' && now - lastSignalAt > TRACE_NO_SIGNAL_MS
}

/**
 * Task status (`deriveTaskStatus` in src/trace/attribute.ts: the run read together with the later runs of its TAG) ->
 * [pt-BR label, chip class, legend]. The list shows this one; the run screen keeps the run's own `TRACE_STATUS`.
 */
export const TRACE_TASK_STATUS: Record<string, [string, string, string]> = {
  running: ['em andamento', 's-run', 'em andamento: a execução teve atividade nas últimas 24 h'],
  'awaiting-ship': [
    'aguardando /ship',
    's-ready',
    'aguardando /ship: o /work terminou e entregou a task, mas nenhum /ship rodou para ela depois',
  ],
  shipping: ['em /ship', 's-run', 'em /ship: o /ship desta task está rodando agora'],
  shipped: ['PR aberta', 's-pr', 'PR aberta: o /ship desta task abriu a PR'],
  failed: ['falhou', 's-fail', 'falhou: a execução terminou com falha'],
  aborted: ['abortada', 's-abort', 'abortada: a execução foi encerrada antes do fim'],
  paused: ['pausada', 's-abort', 'pausada: a execução parou esperando uma decisão'],
  interrupted: [
    'interrompida',
    's-int',
    'interrompida: a execução parou sem registrar o fim (sessão fechada/limpa) e não houve nova execução desta task',
  ],
  superseded: [
    'substituída',
    's-sup',
    'substituída: uma execução mais nova desta task assumiu (redisparo, sessão reiniciada ou a mesma etapa rodou de novo)',
  ],
  'no-signal': [
    'sem sinal',
    's-int',
    'sem sinal: a execução não registrou o fim e não deu sinal (etapa, marcador ou mensagem) há mais de 30 min; pode ter morrido sem avisar',
  ],
  merged: [
    'PR mergeada',
    's-pr',
    'PR mergeada: a PR desta task já foi mergeada; a execução não registrou o fim, mas não há mais nada a fazer',
  ],
  done: ['concluída', 's-pr', 'concluída: o fluxo terminou sem abrir PR'],
}

/**
 * Task statuses a merged PR closes (`traceTaskOf`'s `merged`): the run never wrote its end, or waits on a /ship that
 * no longer matters (FLOWS-2796, 05/11/2026: "em /ship" a day after the merge). A run still running WITH signal is
 * left alone: a reopened card can run /work again on a TAG whose older PR merged.
 */
const TRACE_MERGED_CLOSES = new Set(['no-signal', 'awaiting-ship', 'interrupted'])

/** A list row as `GET /api/trace/runs` sends it; the task fields and `lastSignalAt` are absent from a daemon older than them. */
export interface TraceRunRow {
  tag: string
  pipeline: string
  status: string
  runStatus?: string
  taskStatus?: string
  chainStatus?: string | null
  lastSignalAt?: number
}

/**
 * The status the list shows for a row at `now`, the one source of every chip, count, section and row label: the task
 * status (the run status from an older daemon), turned into `no-signal` when the row's OWN run is still open but silent
 * for `TRACE_NO_SIGNAL_MS`. A /work row whose task is `shipping` is left alone: its `lastSignalAt` is the /work's, not the
 * /ship's (the /ship's own row says it). `merged`: TAGs whose PR merged (and none is open): an open-ended status of
 * theirs (`TRACE_MERGED_CLOSES`, or "em /ship" on a row whose own run ended) reads `merged`.
 */
export function traceTaskOf(row: TraceRunRow, now: number, merged?: ReadonlySet<string>): string {
  const own = row.taskStatus ?? row.status
  const ownRunning = (row.runStatus ?? row.status) === 'running'
  const task =
    ownRunning && (own === 'running' || own === 'shipping') && traceSilent(row.lastSignalAt, now) ? 'no-signal' : own
  if (merged?.has(row.tag) && (TRACE_MERGED_CLOSES.has(task) || (task === 'shipping' && !ownRunning))) return 'merged'
  return task
}

/**
 * A /work that handed off (own run `ready`) to a /ship that is ALSO in the list: the /ship's row already tells the task,
 * so this one is a duplicate (FLOWS-2832 twice under "Agora", 05/11/2026) and goes behind the superseded toggle.
 */
function traceHandedOff(row: TraceRunRow, shipTags: ReadonlySet<string>): boolean {
  return (
    row.pipeline === 'work' &&
    (row.runStatus ?? row.status) === 'ready' &&
    row.taskStatus !== undefined &&
    row.taskStatus !== 'awaiting-ship' &&
    shipTags.has(row.tag)
  )
}

/**
 * [label, chip class, legend] of a list row at `now`: its task status (`traceTaskOf`), told apart from what the row's own
 * run did when they differ. Without `now`, no row is silent.
 */
export function traceTaskChip(
  row: TraceRunRow,
  now = Number.NEGATIVE_INFINITY,
  merged?: ReadonlySet<string>,
): [string, string, string] {
  if (row.taskStatus === undefined) return TRACE_STATUS[row.status] ?? [row.status, 's-abort', row.status]
  const task = traceTaskOf(row, now, merged)
  const [label, cls, legend] = TRACE_TASK_STATUS[task] ?? [task, 's-abort', task]
  if (task === 'superseded' && row.chainStatus) {
    const chain = TRACE_TASK_STATUS[row.chainStatus]?.[0] ?? row.chainStatus
    return [`${label} · ${chain}`, cls, `${legend}; a execução mais nova está: ${chain}`]
  }
  // A /work that handed off: the chip is the /ship's result, not this run's.
  if (
    row.pipeline === 'work' &&
    (row.runStatus ?? row.status) === 'ready' &&
    task !== 'awaiting-ship' &&
    task !== 'shipping'
  ) {
    return [
      `${label} (via /ship)`,
      cls,
      `${legend} (este /work terminou e entregou; o status é o do /ship que veio depois)`,
    ]
  }
  return [label, cls, legend]
}

/** Status filter of the list: [id, pt-BR label, legend]. `all` = every row (superseded ones still behind their toggle). */
export const TRACE_FILTERS: Array<[string, string, string]> = [
  ['all', 'Todas', 'todas as execuções'],
  ['running', 'em andamento', 'execuções ativas: /work em andamento ou /ship rodando, com sinal nos últimos 30 min'],
  ['no-signal', 'sem sinal', 'abertas, mas sem sinal (etapa, marcador ou mensagem) há mais de 30 min: vale olhar'],
  ['awaiting', 'aguardando /ship', 'o /work terminou e nenhum /ship rodou para a task depois'],
  ['shipped', 'PR aberta', 'o /ship da task abriu a PR'],
  ['interrupted', 'interrompida', 'pararam sem registrar o fim e a task não rodou de novo: vale olhar'],
  ['failed', 'falhou/abortada', 'terminaram com falha ou foram encerradas antes do fim'],
]

/** Filter group of a task status (`null`: only under `all`, e.g. `paused`, `superseded`). */
export function traceGroup(taskStatus: string): string | null {
  switch (taskStatus) {
    case 'running':
    case 'shipping':
      return 'running'
    case 'awaiting-ship':
      return 'awaiting'
    case 'merged':
      return 'shipped'
    case 'shipped':
    case 'interrupted':
    case 'no-signal':
      return taskStatus
    case 'failed':
    case 'aborted':
      return 'failed'
    default:
      return null
  }
}

/**
 * The rows on screen: TAG search, then superseded rows hidden (when asked), then the status filter. `counts` per filter id
 * (search and the superseded toggle applied, the status filter not); `superseded`: rows the toggle hides, after the search.
 * `counts` is the ONE source of the numbers on screen: the status chips and the header counts both read it, so a category
 * never shows two numbers. `now` (default: no row silent) and `merged` feed `traceTaskOf`. A handed-off /work whose
 * /ship is in the list (`traceHandedOff`) counts and hides as superseded: one row per task.
 */
export function traceFilter<T extends TraceRunRow>(
  rows: T[],
  opts: { term: string; group: string; hideSuperseded: boolean; now?: number; merged?: ReadonlySet<string> },
): { rows: T[]; counts: Record<string, number>; superseded: number } {
  const term = opts.term.trim().toUpperCase()
  const searched = term === '' ? rows : rows.filter((r) => r.tag.toUpperCase().includes(term))
  const now = opts.now ?? Number.NEGATIVE_INFINITY
  const shipTags = new Set(searched.filter((r) => r.pipeline === 'ship').map((r) => r.tag))
  const task = (r: T): string => traceTaskOf(r, now, opts.merged)
  const hides = (r: T): boolean => task(r) === 'superseded' || traceHandedOff(r, shipTags)
  const superseded = searched.filter(hides).length
  const visible = opts.hideSuperseded ? searched.filter((r) => !hides(r)) : searched
  const counts: Record<string, number> = {}
  for (const [id] of TRACE_FILTERS) counts[id] = 0
  for (const r of visible) {
    counts.all += 1
    const group = traceGroup(task(r))
    if (group !== null) counts[group] += 1
  }
  return {
    rows: opts.group === 'all' ? visible : visible.filter((r) => traceGroup(task(r)) === opts.group),
    counts,
    superseded,
  }
}

const TRACE_DAY_MS = 86_400_000

/** Up to `digits` decimals, trailing zeros dropped, pt-BR comma: 1.20 -> "1,2", 6.0 -> "6". */
function traceDecimals(n: number, digits: number): string {
  return n
    .toFixed(digits)
    .replace(/\.?0+$/, '')
    .replace('.', ',')
}

/** Token counts: 410, 6,2k, 18,9k, 213k, 2,01M, 54,3M. */
export function traceCount(n: number): string {
  const v = Math.max(0, n)
  if (Math.round(v) < 1_000) return String(Math.round(v))
  if (v < 99_950) return `${traceDecimals(v / 1_000, 1)}k`
  if (Math.round(v / 1_000) < 1_000) return `${Math.round(v / 1_000)}k`
  if (v < 9_995_000) return `${traceDecimals(v / 1_000_000, 2)}M`
  return `${traceDecimals(v / 1_000_000, 1)}M`
}

const tracePad = (n: number): string => String(n).padStart(2, '0')

/** 48s, 4m12s, 18m05s, 1h12m, 2d03h. */
export function traceDur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1_000))
  if (s < 60) return `${s}s`
  if (s < 3_600) return `${Math.floor(s / 60)}m${tracePad(s % 60)}s`
  const m = Math.floor(s / 60)
  if (m < 1_440) return `${Math.floor(m / 60)}h${tracePad(m % 60)}m`
  return `${Math.floor(m / 1_440)}d${tracePad(Math.floor(m / 60) % 24)}h`
}

/** Local clock, 08:46. */
export const traceHm = (d: Date): string => `${tracePad(d.getHours())}:${tracePad(d.getMinutes())}`
const traceDm = (d: Date): string => `${tracePad(d.getDate())}/${tracePad(d.getMonth() + 1)}`
const traceDayStart = (ms: number): number => {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

/** When a run started, in local time: agora, há 41m, hoje 09:19, ontem 22:08, 27/10 07:05. */
export function traceWhen(at: number, now: number): string {
  const ago = now - at
  if (ago >= 0 && ago < 60_000) return 'agora'
  if (ago >= 0 && ago < 3_600_000) return `há ${Math.floor(ago / 60_000)}m`
  const d = new Date(at)
  const today = traceDayStart(now)
  if (at >= today && at < today + TRACE_DAY_MS) return `hoje ${traceHm(d)}`
  // The day before, by calendar (a DST day is not 24 h long).
  if (at >= traceDayStart(today - 1) && at < today) return `ontem ${traceHm(d)}`
  return `${traceDm(d)} ${traceHm(d)}`
}

/** Start and end clock of a run: "08:46 → 09:19"; the end gets its date when it is another day. */
export function traceClock(from: number, to: number): string {
  const a = new Date(from)
  const b = new Date(to)
  return `${traceHm(a)} → ${traceDayStart(from) === traceDayStart(to) ? '' : `${traceDm(b)} `}${traceHm(b)}`
}

/**
 * The list's two sections by urgency: `now` (still moving or waiting on someone: running, in /ship, awaiting /ship,
 * paused, open without signal) above `done` (PR opened, interrupted, failed, aborted, superseded), each newest first.
 * Empty sections are dropped. `at`: the clock `traceTaskOf` reads (default: no row silent).
 */
export function traceSections<T extends TraceRunRow & { startedAt: number }>(
  rows: T[],
  at = Number.NEGATIVE_INFINITY,
  merged?: ReadonlySet<string>,
): Array<{ id: 'now' | 'done'; rows: T[] }> {
  const now: T[] = []
  const done: T[] = []
  for (const r of rows) {
    const task = traceTaskOf(r, at, merged)
    const live =
      task === 'running' ||
      task === 'shipping' ||
      task === 'awaiting-ship' ||
      task === 'paused' ||
      task === 'no-signal' ||
      (r.taskStatus === undefined && task === 'ready')
    ;(live ? now : done).push(r)
  }
  const newest = (a: T, b: T): number => b.startedAt - a.startedAt
  return [
    { id: 'now' as const, rows: now.sort(newest) },
    { id: 'done' as const, rows: done.sort(newest) },
  ].filter((s) => s.rows.length > 0)
}
