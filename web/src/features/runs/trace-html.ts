import { V1_ICONS } from '../../ui/v1/icons.ts'
import {
  type DkFeedItem,
  dkBullet,
  dkCard,
  dkEsc,
  dkExternal,
  dkFeed,
  dkGantt,
  dkHead,
  dkKv,
  dkPct,
  dkSeg,
  dkStats,
  dkTable,
  dkTone,
} from '../../ui/v2/detail-kit.ts'
import {
  TRACE_FILTERS,
  TRACE_STATUS,
  TRACE_TASK_STATUS,
  traceClock,
  traceCount,
  traceDur,
  traceFilter,
  traceGroup,
  traceHm,
  traceSections,
  traceSilent,
  traceTaskChip,
  traceTaskOf,
  traceWhen,
} from './trace-format.ts'

// The Atividade screen (P5-T55): cx-env V1's Rastro, `traceScreen` and `traceRunScreen` of page.html @7d69dd2, as
// the same markup strings (ui/v2/html.tsx turns them into elements), so v1.css draws them as cx-env does. What
// changed is where things point: a run is a flow run (`#trace/<uuid>`), its task opens on the Plano board, its pull
// request on the pull request page, and its attempts read `/<flow> #<first 4 of the id>`.

export type TokenSum = { input: number; output: number; cacheRead: number; cacheWrite: number }
export type TraceRow = {
  id: string
  tag: string
  pipeline: string
  status: string
  runStatus: string
  taskStatus: string
  chainStatus: string | null
  startedAt: number
  lastSignalAt: number
  durationMs: number
  total: TokenSum
}
export type TraceStep = {
  id: string
  name: string
  startedAt: number
  endedAt: number | null
  status: string | null
  exitCode: number | null
  detail: string | null
  tokens: TokenSum
  subagentTokens: TokenSum
}
export type TraceRun = {
  run: { id: string; tag: string; pipeline: string; branch: string | null; startedAt: number; endedAt: number | null }
  status: string
  lastSignalAt: number
  endAt: number
  sessions: string[]
  sessionUsage?: Array<{ sessionId: string; output: number; subagentOutput: number; subagents: number }>
  steps: TraceStep[]
  unattributed: TokenSum
  total: TokenSum
}
export type TraceStat = { pipeline: string; step: string; p50Ms: number | null; p90Ms: number | null; failRate: number }
/** A pull request as the chips read it (cx-env's PRs rows): its page, number, TAG, state, CI, title. */
export type TracePr = { id: string; pr: number; tag: string; state: string; red: boolean; title: string }

export type TraceView = {
  query: string
  pipeline: string
  group: string
  hideSuperseded: boolean
}

const esc = dkEsc
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
const pct = (v: number) => `${Math.round(v)}%`
const TRACE_STEP_STATUS: Record<string, [string, string]> = {
  ok: ['ok', 'ok'],
  fail: ['falhou', 'bad'],
  abort: ['abortada', 'bad'],
  skipped: ['pulada', 'idle'],
}
const TRACE_FAIL_AMBER = 0.03
const TRACE_SVG = {
  search:
    '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5"></circle><path d="M10.5 10.5 14 14"></path></svg>',
  next: '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"></path></svg>',
  back: '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3 5 8l5 5"></path></svg>',
}
const traceChip = ([label, cls, legend]: [string, string, string]) =>
  `<span class="chip ${cls}" title="${esc(legend)}"><i class="dot"></i>${esc(label)}</span>`
const traceStatusChip = (status: string) => traceChip(TRACE_STATUS[status] ?? [status, 's-abort', status])
const tracePill = (pipeline: string) => `<span class="pl${pipeline === 'ship' ? ' ship' : ''}">/${esc(pipeline)}</span>`
const traceTotal = (t: TokenSum) => t.input + t.output + t.cacheRead + t.cacheWrite
const dkDur = (ms: number | null | undefined) => (ms === null || ms === undefined ? '–' : traceDur(ms))
const dkLink = (href: string, k: string, v: string, tail = '', attrs = '') =>
  `<a class="dk-link" href="${esc(href)}"${dkExternal(href)}${attrs}><span class="k">${esc(k)}</span><span class="v">${v}</span>${tail || TRACE_SVG.next}</a>`
const taskHref = (tag: string) => `#plano/quadro/${encodeURIComponent(tag)}`
const prHref = (pr: TracePr) => `#/pulls/${encodeURIComponent(pr.id)}`
const shortId = (id: string) => id.slice(0, 4)

/** A pull request title without its TAG (cx-env pr-format.ts `prTitleWithoutTag`): the chip beside it says it. */
function prTitleWithoutTag(title: string, tag: string | null): string {
  if (tag === null || tag === '') return title.trim()
  const quoted = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const out = title
    .replace(new RegExp(`[\\[(]?\\b${quoted}\\b[\\])]?\\s*[:–—-]?`, 'g'), ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[:–—-]\s*/, '')
    .replace(/\s*[:–—-]$/, '')
    .trim()
  return out === '' ? title.trim() : out
}

/** TAGs whose pull request merged and none is open (cx-env `prsMergedTags`). */
export function prsMergedTags(prs: TracePr[] | null): Set<string> {
  const rows = prs ?? []
  const open = new Set(rows.filter((x) => x.state === 'open').map((x) => x.tag))
  return new Set(rows.filter((x) => x.tag && x.state === 'merged' && !open.has(x.tag)).map((x) => x.tag))
}

/** A TAG's tiny pull request chip (cx-env `prsTraceChip`). */
function prsTraceChip(prs: TracePr[] | null, tag: string): string {
  const list = (prs ?? []).filter((x) => x.tag === tag && x.state !== 'closed')
  const x = list.find((p) => p.state === 'open') ?? list[0]
  if (!x) return ''
  const [label, cls] =
    x.state === 'merged' ? ['mergeada', 's-pr'] : x.red ? ['CI vermelho', 's-fail'] : ['aberta', 's-run']
  return `<span class="prc ${cls}" data-pr-chip="${esc(x.id)}" role="link" title="${esc(`PR #${x.pr} · ${label} · abrir em PRs`)}">${label}</span>`
}

/** The pipeline segments: every flow seen in a read so far, in the order first seen (cx-env's fixed Todas, /work, /ship). */
export function traceSegments(flows: readonly string[]): Array<[string, string]> {
  return [['', 'Todas'], ...flows.map((f): [string, string] => [f, `/${f}`])]
}

/** The list (cx-env `traceScreen`). `list` null = not read yet. */
export function traceListHtml(
  v: TraceView,
  all: TraceRow[] | null,
  error: string | null,
  flows: readonly string[],
  prs: TracePr[] | null,
  now: number,
): string {
  // cx-env reads one pipeline's list from the daemon; here the one list of 200 is narrowed to it.
  const list = all === null || v.pipeline === '' ? all : all.filter((x) => x.pipeline === v.pipeline)
  const merged = prsMergedTags(prs)
  const shown = traceFilter(list ?? [], {
    term: v.query,
    group: v.group,
    hideSuperseded: v.hideSuperseded,
    now,
    merged,
  })
  const runs = shown.rows
  const n = (x: number | undefined) => (list === null ? '–' : String(x ?? 0))
  const kpi = (cls: string, group: string, label: string) =>
    `<button type="button" class="${cls}${v.group === group ? ' on' : ''}" data-trace-group="${v.group === group ? 'all' : group}" aria-pressed="${v.group === group}" title="Filtrar: ${esc(TRACE_FILTERS.find(([id]) => id === group)?.[1] ?? group)}"><b class="mono">${n(shown.counts[group])}</b>${label}</button>`
  const head = `<header class="rs-bar" data-key="tr-hd"><h1>Rastro</h1><div class="rs-kpis" data-key="tr-sum" aria-label="Resumo por status">${kpi('k-run', 'running', 'Em andamento')}${kpi('k-ok', 'shipped', 'PR aberta')}${kpi('k-bad', 'failed', 'Falhas')}</div><button type="button" class="iconbtn" data-trace-refresh title="Ler de novo" aria-label="Ler de novo">${V1_ICONS.refresh}</button></header>`
  const search = `<div class="rs-q" data-key="tr-q">${TRACE_SVG.search}<input type="search" placeholder="Buscar por TAG" aria-label="Buscar por TAG" value="${esc(v.query)}" data-trace-q autocomplete="off" spellcheck="false"></div>`
  const seg = `<div class="rs-seg" data-key="tr-seg" role="group" aria-label="Filtrar pipeline">${traceSegments(flows)
    .map(
      ([id, label]) =>
        `<button type="button" class="${v.pipeline === id ? 'on' : ''}" data-trace-pipeline="${esc(id)}">${esc(label)}</button>`,
    )
    .join('')}</div>`
  const chips = TRACE_FILTERS.map(
    ([id, label, legend]) =>
      `<button type="button" class="${v.group === id ? 'on' : ''}" data-trace-group="${id}" aria-pressed="${v.group === id}" title="${esc(legend)}">${esc(label)} <b class="mono">${list === null ? '–' : shown.counts[id]}</b></button>`,
  ).join('')
  const hide = `<button type="button" class="rs-hide${v.hideSuperseded ? ' on' : ''}" data-trace-superseded aria-pressed="${v.hideSuperseded}" title="${esc(`${TRACE_TASK_STATUS.superseded?.[2]}. Toque num status para filtrar.`)}"><i aria-hidden="true">${v.hideSuperseded ? '✓' : ''}</i>ocultar substituídas${shown.superseded > 0 ? ` <b class="mono">${shown.superseded}</b>` : ''}</button>`
  const filters = `<div class="rs-fbar" data-key="tr-fl">${search}<div class="rs-strip scroll" data-key="tr-strip">${seg}<div class="rs-fl scroll" data-key="tr-chips" role="group" aria-label="Filtrar por status">${chips}</div>${hide}</div></div>`
  const hidden =
    v.hideSuperseded && shown.superseded > 0
      ? ` · ${plural(shown.superseded, 'substituída oculta', 'substituídas ocultas')}`
      : ''
  const count = `${plural(runs.length, 'execução', 'execuções')}${hidden}`
  const row = (x: TraceRow) => {
    const [label, cls, legend] = traceTaskChip(x, now, merged)
    const task = traceTaskOf(x, now, merged)
    const live = traceGroup(task) === 'running'
    return `<a class="rrow${live ? ' live' : ''}${task === 'superseded' ? ' sup' : ''}" data-key="tr-${esc(x.id)}" href="#trace/${esc(x.id)}"><i class="dot rdot ${cls}" aria-hidden="true"></i><span class="r1"><span class="mono tg">${esc(x.tag)}${prsTraceChip(prs, x.tag)}</span><span class="mono ty">/${esc(x.pipeline)}</span></span><span class="r2"><span class="rst ${cls}" title="${esc(legend)}">${esc(label)}</span><span class="wh">${traceWhen(x.startedAt, now)}</span><span class="mono du" title="Duração">${traceDur(x.durationMs)}</span><span class="mono out" title="Tokens de saída: texto gerado pelo modelo nesta execução, subagentes incluídos">${traceCount(x.total.output)} tokens</span></span>${TRACE_SVG.next}</a>`
  }
  const sections = traceSections(runs, now, merged)
    .map(
      (s) =>
        `<section class="rs-sec" data-key="tr-sec-${s.id}" aria-label="${s.id === 'now' ? 'Agora' : 'Concluídas'}"><h2 class="sh">${s.id === 'now' ? 'Agora' : 'Concluídas'} <b class="mono">${s.rows.length}</b></h2><div class="rs-box rs-rows">${s.rows.map(row).join('')}</div></section>`,
    )
    .join('')
  const term = v.query.trim().toUpperCase()
  const empty =
    list === null
      ? error
        ? `sem leitura agora: ${esc(error)}`
        : 'lendo…'
      : list.length === 0
        ? 'Nenhuma execução registrada ainda.'
        : term !== '' && !list.some((x) => x.tag.toUpperCase().includes(term))
          ? 'Nenhuma execução com essa TAG.'
          : 'Nenhuma execução com esse status.'
  const body =
    list !== null && runs.length > 0
      ? `<div class="mono rs-count" data-key="tr-count">${count}</div>${sections}`
      : `<div class="rs-empty" data-key="tr-empty">${empty}</div>`
  return `<div class="rs rs-list rs-trace" data-key="rs-list">${head}${filters}${body}</div>`
}

export type TraceRunHtml = { main: string; side: string | null; title: string }

/**
 * One run (cx-env `traceRunScreen`): `side` is the context column, the right-hand panel when wide (cx-env `dkPage`),
 * after `main` on a phone. `t` undefined = not read yet, null = gone.
 */
export function traceRunHtml(
  id: string,
  t: TraceRun | null | undefined,
  error: string | null,
  row: TraceRow | undefined,
  stats: TraceStat[] | null,
  attempts: TraceRow[] | null,
  prs: TracePr[] | null,
  now: number,
): TraceRunHtml {
  const back = `<a class="rs-back" data-key="tr-back" href="#trace">${TRACE_SVG.back}Rastro</a>`
  if (!t) {
    const msg =
      t === null ? 'Essa execução não existe mais no registro.' : error ? `sem leitura agora: ${esc(error)}` : 'lendo…'
    return {
      main: `<div class="rs" data-key="rs-run">${back}<div class="rs-empty" data-key="tr-missing">${msg}</div></div>`,
      side: null,
      title: '',
    }
  }
  const run = t.run
  const running = t.status === 'running'
  const silent = running && traceSilent(t.lastSignalAt, now)
  const merged = prsMergedTags(prs)
  const taskChip =
    row?.taskStatus === undefined
      ? ''
      : `<span class="rs-task">task:</span>${traceChip(traceTaskChip(row, now, merged))}`
  const runEnd = running ? now : t.endAt
  const clock = running ? `${traceHm(new Date(run.startedAt))} → agora` : traceClock(run.startedAt, runEnd)
  const pr =
    (prs ?? [])
      .filter((x) => x.tag === run.tag && x.state !== 'closed')
      .sort((a, b) => (a.state === 'open' ? 0 : 1) - (b.state === 'open' ? 0 : 1))[0] ?? null
  const enc = encodeURIComponent(run.tag)
  const actions = `${pr ? `<a class="btn sm" href="${esc(prHref(pr))}">PR #${pr.pr}</a>` : ''}<a class="btn sm" href="${esc(taskHref(run.tag))}">Task</a><a class="btn sm" href="#linear/issue/${enc}">Linear</a><button type="button" class="iconbtn" data-trace-refresh title="Ler de novo" aria-label="Ler de novo">${V1_ICONS.refresh}</button>`
  const head = dkHead({
    key: 'tr-head',
    eyebrow: 'Rastro · execução',
    title: `<span class="dk-tag">${esc(run.tag)}</span>`,
    chips: `${tracePill(run.pipeline)}${traceStatusChip(silent ? 'no-signal' : t.status)}${taskChip}${prsTraceChip(prs, run.tag)}`,
    sub: `${run.branch ? `<span class="mono">${esc(run.branch)}</span>` : ''}<span class="mono">${clock}</span><span>duração total <b>${traceDur(runEnd - run.startedAt)}</b></span>`,
    actions,
  })
  const spans = t.steps.map((s, i) => s.endedAt ?? t.steps[i + 1]?.startedAt ?? runEnd)
  const stepState = (s: TraceStep, i: number): [string, string, boolean] => {
    const live = s.endedAt === null && running && i === t.steps.length - 1
    if (s.endedAt === null)
      return [live ? (silent ? 'sem sinal' : 'em andamento') : 'aberta', live && !silent ? 'run' : 'idle', live]
    const [label, tone] = TRACE_STEP_STATUS[s.status ?? ''] ?? [s.status ?? 'sem status', 'idle']
    return [label, tone, false]
  }
  const statOf = new Map((stats ?? []).filter((s) => s.pipeline === run.pipeline).map((s) => [s.step, s]))
  const usual = t.steps.reduce((sum, s) => sum + (statOf.get(s.name)?.p50Ms ?? 0), 0)
  const subTotal = t.steps.reduce((sum, s) => sum + traceTotal(s.subagentTokens), 0)
  const cache = t.total.cacheRead + t.total.cacheWrite
  const failedSteps = t.steps.filter((s) => s.status === 'fail' || s.status === 'abort').length
  const tiles = dkStats('tr-tiles', [
    {
      label: 'Duração',
      value: traceDur(runEnd - run.startedAt),
      sub: usual > 0 ? `típica <b>${traceDur(usual)}</b>` : clock,
      tone: running ? 'run' : undefined,
    },
    { label: 'Saída', value: traceCount(t.total.output), sub: 'gerados pelo modelo' },
    {
      label: 'Entrada + cache',
      value: traceCount(t.total.input + cache),
      sub: `Cache <b>${dkPct(cache / Math.max(1, t.total.input + cache))}</b> da entrada`,
    },
    {
      label: 'Subagentes',
      value: traceCount(subTotal),
      sub: 'já somados nos outros',
      title: 'Entrada, saída e cache dos subagentes, já somados nos outros três',
    },
    {
      label: 'Etapas',
      value: String(t.steps.length),
      sub: failedSteps > 0 ? `<b>${failedSteps}</b> com falha` : 'nenhuma falha',
      tone: failedSteps > 0 ? 'bad' : t.steps.length > 0 ? 'ok' : undefined,
    },
  ])
  const gantt =
    t.steps.length === 0
      ? '<div class="dk-empty">Essa execução não registrou etapas.</div>'
      : dkGantt(
          'trg',
          t.steps.map((s, i) => {
            const [label, tone, live] = stepState(s, i)
            const d = Math.max(0, (spans[i] as number) - s.startedAt)
            return {
              label: s.name,
              sub: `${traceDur(d)} · ${label}`,
              start: s.startedAt,
              end: live ? null : (spans[i] as number),
              tone,
              tip: `${s.name}: ${label} · ${traceDur(d)} · ${traceClock(s.startedAt, spans[i] as number)} · saída ${traceCount(s.tokens.output)} tokens${s.detail ? `\n${s.detail}` : ''}`,
            }
          }),
          run.startedAt,
          runEnd,
          (ms) => traceDur(ms),
        )
  const timeline = dkCard({ key: 'tr-gantt', title: 'Linha do tempo', meta: `<span>${clock}</span>`, body: gantt })
  const stepRows = t.steps.map((s, i) => {
    const [label, tone] = stepState(s, i)
    const st = statOf.get(s.name)
    const d = Math.max(0, (spans[i] as number) - s.startedAt)
    return [
      esc(s.name),
      `<i class="dk-dot ${dkTone(tone)}"></i> ${esc(label)}`,
      traceDur(d),
      st ? dkBullet(d, st.p50Ms, st.p90Ms, traceDur) : '<span class="dim">sem histórico</span>',
      dkDur(st?.p50Ms),
      dkDur(st?.p90Ms),
      st ? `<span class="${st.failRate > TRACE_FAIL_AMBER ? 't-warn' : ''}">${pct(st.failRate * 100)}</span>` : '–',
      traceCount(s.tokens.output),
    ]
  })
  const details = t.steps
    .filter((s) => s.detail || (s.exitCode !== null && s.exitCode !== undefined))
    .map(
      (s) =>
        `<details class="dk-out" data-key="trd-${esc(s.id)}"><summary>${esc(s.name)}${s.exitCode !== null && s.exitCode !== undefined ? ` · código ${esc(s.exitCode)}` : ''}<span class="e">${esc(String(s.detail ?? '').split('\n')[0])}</span></summary><pre>${esc(s.detail ?? '')}</pre></details>`,
    )
    .join('')
  const stepsCard = dkCard({
    key: 'tr-steps',
    title: 'Etapas',
    meta: `<span>vs. últimos 7 dias · /${esc(run.pipeline)}</span>`,
    body:
      t.steps.length === 0
        ? '<div class="dk-empty">Nada para comparar.</div>'
        : `${dkTable(
            'trt',
            [
              ['Etapa', 'mono'],
              ['Situação'],
              ['Duração', 'num'],
              ['vs. 7 dias'],
              ['p50', 'num'],
              ['p90', 'num'],
              ['Falhas', 'num'],
              ['Saída', 'num'],
            ],
            stepRows,
          )}${details ? `<div>${details}</div>` : ''}`,
  })
  const split = dkSeg(
    'tr-split',
    [
      { label: 'Entrada', value: t.total.input, tone: 's1', text: traceCount(t.total.input) },
      { label: 'Saída', value: t.total.output, tone: 's2', text: traceCount(t.total.output) },
      { label: 'Cache lido', value: t.total.cacheRead, tone: 's3', text: traceCount(t.total.cacheRead) },
      { label: 'Cache escrito', value: t.total.cacheWrite, tone: 's4', text: traceCount(t.total.cacheWrite) },
    ],
    { label: 'Tokens da execução por tipo' },
  )
  const topOut = Math.max(1, ...t.steps.map((s) => s.tokens.output))
  const rank = [...t.steps]
    .sort((a, b) => b.tokens.output - a.tokens.output)
    .filter((s) => s.tokens.output > 0)
    .map(
      (s) =>
        `<div data-dk-tip="${esc(`${s.name}: saída ${traceCount(s.tokens.output)} · entrada ${traceCount(s.tokens.input)} · cache ${traceCount(s.tokens.cacheRead + s.tokens.cacheWrite)} · subagentes ${traceCount(traceTotal(s.subagentTokens))}`)}"><span class="k">${esc(s.name)}</span><span class="b"><i class="t-s2" style="width:${((s.tokens.output / topOut) * 100).toFixed(1)}%"></i></span><span class="n">${traceCount(s.tokens.output)}</span></div>`,
    )
    .join('')
  const tokens = dkCard({
    key: 'tr-tokens',
    title: 'Tokens',
    meta: `<span>${traceCount(traceTotal(t.total))} no total</span>`,
    body: `${split}${rank ? `<div class="dk-rank" aria-label="Saída por etapa">${rank}</div>` : ''}`,
  })
  const props = dkCard({
    key: 'tr-props',
    title: 'Propriedades',
    body: dkKv([
      ['TAG', `<span class="dk-tag">${esc(run.tag)}</span>`],
      ['Pipeline', `/${esc(run.pipeline)}`],
      ['Branch', run.branch ? `<span class="mono">${esc(run.branch)}</span>` : null],
      ['Começou', traceWhen(run.startedAt, now)],
      ['Terminou', running ? 'em andamento' : traceWhen(runEnd, now)],
      ['Último sinal', t.lastSignalAt ? traceWhen(t.lastSignalAt, now) : null],
    ]),
  })
  const usage =
    t.sessionUsage ?? t.sessions.map((sessionId) => ({ sessionId, output: 0, subagentOutput: 0, subagents: 0 }))
  const sessionItems: DkFeedItem[] = usage.map((u) => ({
    tone: 's1',
    title: `<span class="mono" title="${esc(u.sessionId)}">${esc(u.sessionId.slice(0, 8))}</span>`,
    meta: u.subagents > 0 ? `principal + ${plural(u.subagents, 'subagente', 'subagentes')}` : 'principal',
    note: `${traceCount(u.output + u.subagentOutput)} tokens de saída`,
  }))
  const unattributed = traceTotal(t.unattributed)
  if (unattributed > 0 || usage.length > 0)
    sessionItems.push({
      tone: 'warn',
      title: 'Não atribuído',
      meta: `${traceCount(unattributed)} tokens`,
      note: 'Das sessões vinculadas, dentro da execução mas fora de toda etapa',
    })
  const sessionsCard = dkCard({
    key: 'tr-sessions',
    title: 'Sessões vinculadas',
    meta: `<span>${usage.length}</span>`,
    body: dkFeed('trse', sessionItems, 'Nenhuma sessão vinculada.'),
  })
  const toneOfChip = (cls: string) =>
    ({ 's-run': 'run', 's-pr': 'ok', 's-ready': 'ok', 's-fail': 'bad', 's-int': 'warn' })[cls] ?? 'idle'
  const tries =
    attempts === null
      ? '<div class="dk-empty">lendo…</div>'
      : dkFeed(
          'tra',
          attempts.map((x) => {
            const [label, cls] = traceTaskChip(x, now, merged)
            return {
              tone: toneOfChip(cls),
              title: `<span class="mono">/${esc(x.pipeline)} #${esc(shortId(x.id))}</span>${x.id === id ? ' · esta' : ''}`,
              meta: `${traceWhen(x.startedAt, now)} · ${traceDur(x.durationMs)} · ${esc(label)}`,
              href: x.id === id ? undefined : `#trace/${x.id}`,
            }
          }),
          'Só esta execução.',
        )
  const triesCard = dkCard({
    key: 'tr-tries',
    title: 'Execuções desta TAG',
    meta: attempts === null ? '' : `<span>${attempts.length}</span>`,
    body: tries,
  })
  const related = dkCard({
    key: 'tr-rel',
    title: 'Relacionados',
    body: `<div class="dk-links">${pr ? dkLink(prHref(pr), 'PR', `<span class="dk-prn">#${pr.pr}</span> ${esc(prTitleWithoutTag(pr.title, pr.tag))}`) : ''}${dkLink(taskHref(run.tag), 'Task', `<span class="dk-tag">${esc(run.tag)}</span>`)}${dkLink(`#linear/issue/${enc}`, 'Linear', 'card no Linear')}${dkLink('#trace', 'Rastro', 'todas as execuções desta TAG', '', ` data-dk-trace="${esc(run.tag)}"`)}</div>`,
  })
  return {
    main: `${back}${head}${tiles}${timeline}${stepsCard}${tokens}`,
    side: `${props}${related}${sessionsCard}${triesCard}`,
    title: run.tag,
  }
}
