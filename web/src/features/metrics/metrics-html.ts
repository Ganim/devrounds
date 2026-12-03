import type { DeliveryReportJson } from '../../data/contract.ts'
import { dkKv, dkPct, dkSeg, dkSpark, dkTable, dkTone, dkWindow } from '../../ui/v2/detail-kit.ts'
import { plural } from '../../ui/v2/format.ts'
import { V2_ICONS } from '../../ui/v2/icons.ts'
import { esc } from '../../ui/v2/md.ts'

// cx-env V2's Métricas screen (page-v2.html @7d69dd2, the `mx*` builders of #metricas), ported line for line so the
// screen renders the panel's exact markup over DevRounds' own report (control-plane/src/stats/delivery.ts). The builders
// return HTML strings, escaped as cx-env escapes them; V2Metrics.tsx renders them through ui/v2/html.tsx. Every
// section opens with sentences written from the numbers (mxSays). Differences from the panel, by design:
// - no "pista rápida" tiles: DevRounds runs no lanes, so the report carries no `lanes` (cx-env hides them the same way);
// - PR links go to the PRs screen, DevRounds has no `/v1/#prs/<n>`.

export type Report = DeliveryReportJson
export type GoalView = Report['goals'][number]
export type Period = { days: number } | { since: number; until: number }
export type Tab = 'geral' | 'fluxo' | 'qualidade' | 'volume' | 'custo'

export const MX_WINDOWS = [7, 14, 30, 90]
export const MX_TABS: [Tab, string][] = [
  ['geral', 'Visão geral'],
  ['fluxo', 'Fluxo'],
  ['qualidade', 'Qualidade'],
  ['volume', 'Volume'],
  ['custo', 'Custo'],
]
const DAY = 86_400_000
export const MX_MAX_DAYS = 180

export const mxDay = (t: number) => {
  const d = new Date(t)
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`
}
export const mxIso = (t: number) => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
type N = number | null | undefined
const mxDec = (n: N, d = 1) =>
  n === null || n === undefined
    ? '–'
    : Number(n).toLocaleString('pt-BR', { maximumFractionDigits: d, minimumFractionDigits: 0 })
const mxInt = (n: N) => (n === null || n === undefined ? '–' : Math.round(n).toLocaleString('pt-BR'))
const mxNum = (n: N) => mxDec(n, 2)
/** Durations as people say them: 42 min, 3,4 h, 1,6 d. */
const mxDur = (ms: N) =>
  ms === null || ms === undefined
    ? '–'
    : ms < 60_000
      ? `${Math.round(ms / 1000)} s`
      : ms < 3_600_000
        ? `${Math.round(ms / 60_000)} min`
        : ms < 86_400_000
          ? `${mxDec(ms / 3_600_000)} h`
          : `${mxDec(ms / 86_400_000)} d`
const mxUsd = (v: N) => (v === null || v === undefined ? '–' : v >= 1000 ? `US$ ${mxInt(v)}` : `US$ ${mxDec(v, 2)}`)
type Kind = 'ms' | 'usd' | 'pct' | 'ratio' | 'count'
const mxFmt = (kind: string, v: N) =>
  kind === 'ms'
    ? mxDur(v)
    : kind === 'usd'
      ? mxUsd(v)
      : kind === 'pct'
        ? dkPct(v)
        : kind === 'ratio'
          ? mxNum(v)
          : mxInt(v)
const mxPeriodLabel = (p: Period) =>
  'days' in p ? `últimos ${p.days} dias` : `${mxDay(p.since)} a ${mxDay(p.until - 1)}`
const MX_SOURCE: Record<string, string> = { flow: 'fluxo', work: '/work', ship: '/ship', gate: 'gate' }
const MX_CLASS: Record<string, string> = {
  code: 'código',
  transient: 'transitório',
  deterministic: 'determinístico',
  config: 'configuração',
  capacity: 'capacidade',
  unknown: 'desconhecido',
}
const MX_KIND: Record<string, string> = {
  gate: 'gate',
  run: 'agente',
  smoke: 'smoke',
  e2e: 'e2e',
  verify: 'verify',
  ação: 'ação',
}
const MX_AGENT: Record<string, string> = {
  work: '/work',
  ship: '/ship',
  'check-prs': '/check-prs',
  'task-ask': 'pergunta',
  'board-card': 'card',
  'backlog-doctor': 'backlog-doctor',
}
/** A label inside a sentence: "Card → merge" → "card → merge", but "PR → pronta" keeps its acronym. */
const mxLower = (label: string) => (/^[A-Z][a-zà-ú]/.test(label) ? label[0].toLowerCase() + label.slice(1) : label)
const MX_STATUS: Record<string, [string, keyof typeof V2_ICONS]> = {
  met: ['Atingida', 'tick'],
  near: ['Perto', 'alert'],
  far: ['Longe', 'close'],
  none: ['Sem dado', 'dots'],
}
type StageKey = 'cardToPr' | 'prToReady' | 'readyToMerge'
/** The three stages of a PR's life, in order, with what a bottleneck there means. */
const MX_STAGES: [StageKey, string, string, string][] = [
  ['cardToPr', 'Card → PR aberta', 's1', 'o gargalo está antes do código chegar (implementação e /ship)'],
  ['prToReady', 'PR → pronta', 's2', 'o gargalo está em deixar a PR pronta (CI, threads e kody)'],
  ['readyToMerge', 'Pronta → merge', 's3', 'o gargalo está no merge depois de pronta'],
]

/** The title row's markup after `<h1>` (cx-env `mxTitle`): the period, the window switch, the custom range, refresh. */
export function mxTitle(p: Period, customOpen: boolean, now = Date.now()) {
  const since = 'since' in p ? p.since : now - 29 * DAY
  const until = 'until' in p ? p.until - 1 : now
  const custom = customOpen
    ? `<form class="mx-range glass" data-mx-range><label>De <input type="date" name="from" value="${mxIso(since)}" required></label><label>Até <input type="date" name="to" value="${mxIso(until)}" required></label><button class="btn sm cta">Aplicar</button></form>`
    : ''
  const days = 'days' in p ? p.days : 0
  return `<h1 data-key="h">Métricas</h1><span class="count" data-key="count">Entrega de ${mxPeriodLabel(p)}</span>
      <div class="int-ctl mx-ctl" data-key="mx-ctl">${dkWindow('data-mx-days', days, MX_WINDOWS)}<button type="button" class="int-filter${days ? '' : ' on'}" data-mx-custom aria-expanded="${customOpen}">Personalizado${V2_ICONS.chevronDown}</button>${custom}<button type="button" class="iconbtn" data-mx-refresh title="Ler de novo" aria-label="Ler de novo">${V2_ICONS.refresh}</button></div>`
}

/* ----- chart parts ----- */
/** Clean ticks from 0 to >= max: durations step by minutes/hours/days, the rest by 1-2-2.5-5 × 10^k. */
function mxTicks(max: number, kind: string) {
  const m = max > 0 ? max : 1
  let steps: number[]
  if (kind === 'ms')
    steps = [
      60e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3, 10800e3, 14400e3, 21600e3, 43200e3, 86400e3, 172800e3,
      604800e3, 1209600e3,
    ]
  else {
    const p = 10 ** Math.floor(Math.log10(m / 4))
    steps = [1, 2, 2.5, 5, 10, 20].map((x) => x * p)
    if (kind === 'count') steps = steps.filter((x) => x >= 1 && Number.isInteger(x))
    if (steps.length === 0) steps = [1]
  }
  const last = steps[steps.length - 1]
  const step = steps.find((x) => m / x <= 4) ?? Math.ceil(m / 4 / last) * last
  const top = Math.max(step, Math.ceil(m / step) * step)
  const ticks: number[] = []
  for (let v = 0; v <= top + step / 1000; v += step) ticks.push(v)
  return { top, ticks }
}
const mxTickLabel = (kind: string, v: number) =>
  v === 0 ? '0' : kind === 'ms' ? mxDur(v) : kind === 'usd' ? `$${mxInt(v)}` : kind === 'pct' ? dkPct(v) : mxDec(v, 2)
const mxGrid = (ticks: number[], top: number, kind: string) =>
  ticks
    .map(
      (v, i) =>
        `<i class="g${i === 0 ? ' base' : ''}" style="bottom:${((v / top) * 100).toFixed(2)}%"><span>${esc(mxTickLabel(kind, v))}</span></i>`,
    )
    .join('')
type X = { label: string; tip: string; note?: string }
/** A few x labels (first, last and evenly between), placed at `at(i)` percent. */
function mxXLabels(xs: X[], at: (i: number) => number, edges = true) {
  const n = xs.length
  if (n === 0) return ''
  const count = Math.min(n, n > 40 ? 6 : 8)
  const idx = [
    ...new Set(Array.from({ length: count }, (_, k) => (count === 1 ? 0 : Math.round((k * (n - 1)) / (count - 1))))),
  ]
  return `<div class="mx-x" aria-hidden="true">${idx.map((i) => `<span class="${!edges ? '' : i === 0 ? 'first' : i === n - 1 && n > 1 ? 'last' : ''}" style="left:${at(i).toFixed(2)}%">${esc(xs[i].label)}</span>`).join('')}</div>`
}
type Series = { label: string; tone: string; values: (number | null)[]; mark?: string }
const mxLegend = (series: Series[], totals?: string[]) =>
  series.length < 2
    ? ''
    : `<div class="mx-legend">${series.map((s, i) => `<span><i class="${s.mark === 'line' ? 'k-ln' : 'k-sw'} ${dkTone(s.tone)}"></i>${esc(s.label)}${totals ? ` <b>${esc(totals[i])}</b>` : ''}</span>`).join('')}</div>`
type ChartOpts = {
  kind?: Kind
  label: string
  empty?: string
  totals?: string[]
  height?: number
  area?: boolean
  target?: { value: number; label: string } | null
  totalLabel?: string
}
const has = (v: number | null | undefined): v is number => v !== null && v !== undefined
/**
 * Lines over time on one axis. `xs[i]` = { label, tip }; `series` = [{ label, tone, values }]; `o.target` draws the goal
 * as a labelled hairline. A null breaks the line; an isolated point and the last one get an 8 px marker.
 */
function mxLine(key: string, xs: X[], series: Series[], o: ChartOpts) {
  const kind = o.kind ?? 'count'
  const all = series.flatMap((s) => s.values).filter(has)
  if (all.length === 0 || all.every((v) => v === 0))
    return `<div class="dk-empty" data-key="${key}">${esc(o.empty ?? 'Nada no período.')}</div>`
  const { top, ticks } = mxTicks(Math.max(...all, o.target?.value ?? 0), kind)
  const n = xs.length
  const xAt = (i: number) => (n > 1 ? (i / (n - 1)) * 100 : 50)
  const yAt = (v: number) => (Math.max(0, v) / top) * 100
  const paths = series
    .map((s) => {
      let d = ''
      let pen = false
      s.values.forEach((v, i) => {
        if (!has(v)) {
          pen = false
          return
        }
        d += `${pen ? 'L' : 'M'}${xAt(i).toFixed(2)} ${(100 - yAt(v)).toFixed(2)}`
        pen = true
      })
      const area =
        series.length === 1 && o.area !== false && s.values.every(has)
          ? `<path class="ar ${dkTone(s.tone)}" d="${d}L100 100L0 100Z"></path>`
          : ''
      return `${area}<path class="ln ${dkTone(s.tone)}" d="${d}"></path>`
    })
    .join('')
  const at = (s: Series, i: number) => has(s.values[i])
  const points = series
    .map((s) => {
      const last = s.values.reduce<number>((acc, v, i) => (has(v) ? i : acc), -1)
      return s.values
        .map((v, i) =>
          has(v) && (i === last || (!at(s, i - 1) && !at(s, i + 1)))
            ? `<i class="pt ${dkTone(s.tone)}" style="left:${xAt(i).toFixed(2)}%;bottom:${yAt(v).toFixed(2)}%"></i>`
            : '',
        )
        .join('')
    })
    .join('')
  const w = n > 1 ? 100 / (n - 1) : 100
  const hits = xs
    .map((x, i) => {
      const tip = `${x.tip}\n${series.map((s) => `${s.label}: ${at(s, i) ? mxFmt(kind, s.values[i]) : '–'}`).join('\n')}`
      const left = Math.max(0, xAt(i) - w / 2)
      const width = Math.min(100, xAt(i) + w / 2) - left
      return `<div class="hx" tabindex="0" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%" data-dk-tip="${esc(tip)}" aria-label="${esc(tip)}"><i style="left:${(((xAt(i) - left) / width) * 100).toFixed(2)}%"></i></div>`
    })
    .join('')
  const target =
    o.target && o.target.value > 0
      ? `<i class="tgt" style="bottom:${yAt(o.target.value).toFixed(2)}%"><span>${esc(o.target.label)}</span></i>`
      : ''
  return `<figure class="mx-chart" data-key="${key}" role="group" aria-label="${esc(o.label)}">${mxLegend(
    series.map((s) => ({ ...s, mark: 'line' })),
    o.totals,
  )}<div class="mx-plot" style="height:${o.height ?? 240}px">${mxGrid(ticks, top, kind)}${target}<svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${paths}</svg>${points}${hits}</div>${mxXLabels(xs, xAt)}</figure>`
}
/** Stacked columns (bottom-up in series order) on a y axis; each column is focusable and carries its breakdown. */
function mxCols(key: string, xs: X[], series: Series[], o: ChartOpts) {
  const kind = o.kind ?? 'count'
  const n = xs.length
  const totals = xs.map((_, i) => series.reduce((t, s) => t + (s.values[i] ?? 0), 0))
  const max = Math.max(0, ...totals)
  if (max === 0) return `<div class="dk-empty" data-key="${key}">${esc(o.empty ?? 'Nada no período.')}</div>`
  const { top, ticks } = mxTicks(max, kind)
  const cols = xs
    .map((x, i) => {
      const t = totals[i]
      const tip = `${x.tip}${series.length > 1 ? `\n${series.map((s) => `${s.label}: ${mxFmt(kind, s.values[i] ?? 0)}`).join('\n')}${o.totalLabel ? `\n${o.totalLabel}: ${mxFmt(kind, t)}` : ''}` : `: ${mxFmt(kind, t)}`}${x.note ? `\n${x.note}` : ''}`
      const parts = series
        .filter((s) => (s.values[i] ?? 0) > 0)
        .map((s) => `<i class="${dkTone(s.tone)}" style="flex-grow:${s.values[i]}"></i>`)
        .join('')
      return `<div class="mx-col" tabindex="0" data-dk-tip="${esc(tip)}" aria-label="${esc(tip)}"><span class="bar" style="height:${t === 0 ? 0 : Math.max(1.5, (t / top) * 100).toFixed(2)}%">${parts}</span></div>`
    })
    .join('')
  return `<figure class="mx-chart" data-key="${key}" role="group" aria-label="${esc(o.label)}">${mxLegend(series, o.totals)}<div class="mx-plot" style="height:${o.height ?? 240}px">${mxGrid(ticks, top, kind)}<div class="mx-cols">${cols}</div></div>${mxXLabels(xs, (i) => ((i + 0.5) / n) * 100, false)}</figure>`
}
type Bar = {
  label: string
  sub?: string
  value: number
  ghost?: number
  text: string
  tip?: string
  plain?: string
  tone?: string
  href?: string
}
/** Ranked bars on one baseline (largest first is the caller's order): name, bar, value at the tip. */
function mxBars(key: string, rows: Bar[], o: { max?: number; label?: string; empty?: string; mono?: boolean } = {}) {
  if (rows.length === 0) return `<div class="dk-empty" data-key="${key}">${esc(o.empty ?? 'Nada no período.')}</div>`
  const max = o.max ?? Math.max(1e-9, ...rows.map((r) => r.value))
  return `<div class="mx-bars${o.mono ? ' mono' : ''}" data-key="${key}" role="list" aria-label="${esc(o.label ?? '')}">${rows
    .map((r) => {
      const inner = `<span class="k" title="${esc(r.label)}">${esc(r.label)}${r.sub ? `<small>${esc(r.sub)}</small>` : ''}</span><span class="t ${dkTone(r.tone ?? 's1')}">${r.ghost !== undefined ? `<i class="lt" style="width:${Math.min(100, (r.ghost / max) * 100).toFixed(2)}%"></i>` : ''}<i style="width:${Math.min(100, (r.value / max) * 100).toFixed(2)}%"></i></span><span class="n">${r.text}</span>`
      const tip = esc(r.tip ?? `${r.label}: ${r.plain ?? r.value}`)
      return r.href
        ? `<a class="mx-bar" role="listitem" href="${esc(r.href)}" data-dk-tip="${tip}">${inner}</a>`
        : `<div class="mx-bar" role="listitem" tabindex="0" data-dk-tip="${tip}">${inner}</div>`
    })
    .join('')}</div>`
}
const mxCard = (key: string, title: string, body: string, o: { span?: string; meta?: string; q?: string } = {}) =>
  `<section class="mx-card glass ${o.span ?? 's-6'}" data-key="${key}" aria-label="${esc(title)}"><header><h3>${esc(title)}</h3>${o.meta ? `<span class="m">${o.meta}</span>` : ''}</header>${o.q ? `<p class="q">${o.q}</p>` : ''}${body}</section>`

/* ----- comparison with the period before ----- */
const mxRel = (v: N, p: N) =>
  v === null || v === undefined || p === null || p === undefined
    ? null
    : p === 0
      ? v === 0
        ? 0
        : Math.sign(v)
      : (v - p) / Math.abs(p)
type Better = 'lower' | 'higher' | null
/** "↓ 12%" coloured by whether that direction is good; '' when there is no fair base. */
function mxDelta(s: Report, k: string, better: Better) {
  if (s.previous?.partial) return ''
  const c = mxRel(s.kpis?.[k], s.previous?.kpis?.[k])
  if (c === null) return ''
  if (Math.abs(c) < 0.05) return '<span class="mx-d flat">= estável</span>'
  const good = better === null ? null : c < 0 === (better === 'lower')
  return `<span class="mx-d ${good === null ? 'flat' : good ? 'good' : 'bad'}">${c > 0 ? '↑' : '↓'} ${dkPct(Math.abs(c))}</span>`
}
/** Words for a change: "32% mais rápido", "8% maior"… or null. */
function mxChange(s: Report, k: string, up: string, down: string) {
  if (s.previous?.partial) return null
  const c = mxRel(s.kpis?.[k], s.previous?.kpis?.[k])
  if (c === null || Math.abs(c) < 0.05) return null
  return `${dkPct(Math.abs(c))} ${c > 0 ? up : down}`
}
type Tile = { label: string; value: string; k?: string; better?: Better; sub?: string; spark?: string }
function mxTile(s: Report, t: Tile) {
  const delta = t.k ? mxDelta(s, t.k, t.better ?? null) : ''
  return `<div class="mx-tile glass" data-key="mx-t-${t.k ?? t.label}"><span class="l">${esc(t.label)}</span><b class="v">${esc(t.value)}</b><span class="s">${delta}${delta && t.sub ? ' · ' : ''}${t.sub ?? (delta ? ' vs anterior' : '')}</span>${t.spark ?? ''}</div>`
}
const mxTiles = (key: string, s: Report, tiles: Tile[]) =>
  `<div class="mx-tiles" data-key="${key}">${tiles.map((t) => mxTile(s, t)).join('')}</div>`
const mxLede = (key: string, title: string, lines: string[]) =>
  `<div class="mx-lede glass" data-key="${key}"><h2>${esc(title)}</h2>${lines
    .filter(Boolean)
    .slice(0, 2)
    .map((l) => `<p>${l}</p>`)
    .join('')}</div>`

type Says = Record<Tab, string[]>
/** The sentences each section opens with, written from the numbers (HTML; values already formatted). */
function mxSays(s: Report): Says {
  const k = s.kpis ?? {}
  const say: Says = { geral: [], fluxo: [], qualidade: [], volume: [], custo: [] }
  const stages = MX_STAGES.map(([key, label, , meaning]) => ({
    key,
    label,
    meaning,
    p50: s.leadTime[key]?.p50 ?? null,
  })).filter((x): x is typeof x & { p50: number } => x.p50 !== null)
  const sum = stages.reduce((t, x) => t + x.p50, 0)
  if (sum > 0) {
    const top = stages.reduce((a, b) => (b.p50 > a.p50 ? b : a))
    say.fluxo.push(
      `<b>${dkPct(top.p50 / sum)}</b> do tempo típico de uma PR fica em <b>${esc(mxLower(top.label))}</b>: ${esc(top.meaning)}.`,
    )
  }
  if (k.cardToMergeP50 !== null && k.cardToMergeP50 !== undefined) {
    const ch = mxChange(s, 'cardToMergeP50', 'mais lento', 'mais rápido')
    say.fluxo.push(
      `Do card ao merge, a PR típica leva <b>${mxDur(k.cardToMergeP50)}</b>${ch ? ` (<b>${ch}</b> que no período anterior)` : ''}; 1 em cada 10 passa de <b>${mxDur(k.cardToMergeP90)}</b>.`,
    )
  }
  const rpp = s.bottlenecks.roundsPerPr
  if (rpp.merged > 0) {
    const ch = mxChange(s, 'firstPassRate', 'a mais', 'a menos')
    say.qualidade.push(
      `<b>${dkPct(1 - rpp.firstPass / rpp.merged)}</b> das PRs mergeadas precisaram de rodada de correção${rpp.avg !== null ? `, com média de <b>${mxNum(rpp.avg)}</b> rodadas por PR corrigida` : ''}${ch ? `; mergeadas de primeira: ${ch}` : ''}.`,
    )
  }
  const ci = s.errors.byCiCheck[0]
  if (ci)
    say.qualidade.push(
      `O check de CI que mais abre rodada é <b>${esc(ci.check)}</b> (${plural(ci.rounds, 'rodada', 'rodadas')} em ${plural(ci.prs, 'PR', 'PRs')}); conflitos com a trunk apareceram em <b>${plural(s.conflicts.prs, 'PR', 'PRs')}</b>.`,
    )
  else if (s.conflicts.prs > 0)
    say.qualidade.push(
      `Conflitos com a trunk apareceram em <b>${plural(s.conflicts.prs, 'PR', 'PRs')}</b> (${mxNum(k.conflictsPerPr)} por PR aberta).`,
    )
  const days = Math.max(1, (s.perDay ?? []).length)
  if (s.prs.merged > 0) {
    const ch = mxChange(s, 'prsMerged', 'a mais', 'a menos')
    say.volume.push(
      `<b>${plural(s.prs.merged, 'PR mergeada', 'PRs mergeadas')}</b> no período, <b>${mxDec(s.prs.merged / days)}</b> por dia${ch ? ` (${ch} que no período anterior)` : ''}.`,
    )
    const team = s.prs.byTeam.filter((t) => t.team !== 'sem TAG')[0]
    if (team && team.merged > 0)
      say.volume.push(
        `<b>${esc(team.team)}</b> concentra <b>${dkPct(team.merged / s.prs.merged)}</b> dos merges; ${plural(s.prs.open, 'PR segue aberta', 'PRs seguem abertas')} no fim do período.`,
      )
  } else say.volume.push('Nenhuma PR mergeada no período.')
  if (s.spend.usd > 0) {
    const ch = mxChange(s, 'usdPerMergedPr', 'acima', 'abaixo')
    say.custo.push(
      `Gasto de <b>${mxUsd(s.spend.usd)}</b>, <b>${mxUsd(s.spend.perMergedPr)}</b> por PR mergeada${ch ? ` (${ch} do período anterior)` : ''}.`,
    )
    const a = s.spend.byAgent[0]
    if (a && a.usd > 0)
      say.custo.push(
        `<b>${esc(MX_AGENT[a.agent] ?? a.agent)}</b> responde por <b>${dkPct(a.usd / s.spend.usd)}</b> do gasto.`,
      )
  } else say.custo.push('Nenhum gasto registrado no período.')
  const goals = s.goals ?? []
  const by = (st: string) => goals.filter((g) => g.status === st).length
  if (goals.length > 0) {
    const far = goals.filter((g) => g.status === 'far').map((g) => mxLower(g.label))
    say.geral.push(
      `<b>${by('met')} de ${goals.length}</b> metas atingidas, ${by('near')} perto e ${by('far')} longe${far.length ? `: falta mais em ${esc(far.slice(0, 3).join(', '))}` : ''}.`,
    )
  }
  if (say.fluxo[0]) say.geral.push(say.fluxo[0])
  return say
}

/* ----- goals ----- */
const mxGoalFmt = (g: GoalView, v: N) => mxFmt(g.unit, v)
function mxGoalCard(g: GoalView) {
  const [word, icon] = MX_STATUS[g.status] ?? MX_STATUS.none
  const tone = g.status === 'met' ? 't-ok' : g.status === 'near' ? 't-warn' : g.status === 'far' ? 't-bad' : 't-idle'
  const scale = g.unit === 'pct' ? 1 : Math.max(g.target * 2, (g.value ?? 0) * 1.05, 1e-9)
  const meter =
    g.value === null
      ? ''
      : `<div class="mx-meter ${tone}" role="img" aria-label="${esc(`${g.label}: ${mxGoalFmt(g, g.value)}, meta ${mxGoalFmt(g, g.target)}`)}"><i style="width:${Math.min(100, (g.value / scale) * 100).toFixed(1)}%"></i><u style="left:${Math.min(100, (g.target / scale) * 100).toFixed(1)}%"></u></div>`
  const tr =
    g.trend === null
      ? 'sem base de comparação'
      : g.trend === 'flat'
        ? 'estável vs período anterior'
        : `${g.trend === 'better' ? 'melhorou' : 'piorou'}: era ${mxGoalFmt(g, g.previous)}`
  return `<div class="mx-goal" data-key="mx-goal-${g.key}"><div class="h"><span class="k" title="${esc(g.label)}">${esc(g.label)}</span><span class="mx-st ${g.status}">${V2_ICONS[icon] ?? ''}${word}</span></div><div class="v"><b>${esc(mxGoalFmt(g, g.value))}</b><span>meta ${g.better === 'lower' ? '≤' : '≥'} ${esc(mxGoalFmt(g, g.target))}${g.isDefault ? '' : ' · sua'}</span></div>${meter}<div class="tr">${g.trend === 'better' ? '<span class="mx-d good">▲</span> ' : g.trend === 'worse' ? '<span class="mx-d bad">▼</span> ' : ''}${esc(tr)}</div></div>`
}
const mxGoalsCard = (s: Report, span = 's-12') =>
  mxCard('mx-goals', 'Objetivos', `<div class="mx-goals">${(s.goals ?? []).map(mxGoalCard).join('')}</div>`, {
    span,
    meta: '<button type="button" data-mx-goals-edit>Editar metas</button>',
    q: 'Cada meta compara o valor do período com o alvo; a tendência compara com o período anterior do mesmo tamanho.',
  })
/** Goal input in the unit people think in: hours, a number, a percent, dollars. */
export const MX_INPUT: Record<string, [string, number]> = {
  ms: ['h', 3_600_000],
  ratio: ['', 1],
  pct: ['%', 0.01],
  usd: ['US$', 1],
}
/** The goals dialog's form (cx-env `mxGoalsDialog`), drawn inside `<dialog class="dlg sl-wide">`. */
export function mxGoalsForm(goals: GoalView[]) {
  const field = (g: GoalView) => {
    const [unit, mul] = MX_INPUT[g.unit]
    const val = Math.round((g.target / mul) * 1000) / 1000
    return `<div class="f"><label class="dlg-label" for="mxg-${g.key}">${esc(g.label)} (${g.better === 'lower' ? 'no máximo' : 'no mínimo'}${unit ? `, em ${unit}` : ''})</label><input class="dlg-input" id="mxg-${g.key}" name="${g.key}" type="number" inputmode="decimal" min="${g.min / mul}" max="${g.max / mul}" step="any" value="${val}" required><small>padrão: ${esc(mxGoalFmt(g, g.default))}</small></div>`
  }
  return `<form method="dialog" class="dlg-form mx-gform" data-mx-goals-form>
      <div class="dlg-head"><div style="flex:1;min-width:0"><h3>Metas de entrega</h3><div class="sub2">Valem para todos os períodos. Um campo no valor padrão segue o padrão se ele mudar.</div></div><button type="button" class="iconbtn" value="cancel" formnovalidate title="Fechar" data-dlg-cancel>${V2_ICONS.close}</button></div>
      <div class="cols">${goals.map(field).join('')}</div>
      <div class="dlg-actions"><button type="button" class="btn" data-mx-goals-reset>Restaurar padrões</button><span style="flex:1"></span><button type="button" class="btn" data-dlg-cancel>Cancelar</button><button class="btn cta" value="go">Salvar</button></div>
    </form>`
}

/* ----- sections ----- */
function mxSeries(s: Report) {
  const days = s.perDay ?? []
  const xs = days.map((d) => ({ label: mxDay(d.start), tip: mxDay(d.start) }))
  type DayKey = 'tasks' | 'opened' | 'merged' | 'rounds' | 'conflicts' | 'errors' | 'usd' | 'cycleP50'
  return { days, xs, col: (k: DayKey) => days.map((d) => d[k]) }
}
const mxGoal = (s: Report, key: string) => (s.goals ?? []).find((g) => g.key === key)
const mxSpark = (values: (number | null)[], label: string, tone: string, kind: Kind, days: { start: number }[]) =>
  dkSpark(values, {
    label,
    tone,
    w: 200,
    h: 34,
    tips: days.map((d, i) => `${mxDay(d.start)}: ${mxFmt(kind, values[i])}`),
  })
const cycleTarget = (s: Report) => {
  const target = mxGoal(s, 'cardToMergeP50')
  return target ? { value: target.target, label: `meta ${mxDur(target.target)}` } : null
}

function mxOverview(s: Report, say: Says) {
  const { days, xs, col } = mxSeries(s)
  const tiles = mxTiles('mx-ov-tiles', s, [
    {
      label: 'PRs mergeadas',
      value: mxInt(s.prs.merged),
      k: 'prsMerged',
      better: 'higher',
      spark: mxSpark(col('merged'), 'PRs mergeadas por dia', 's1', 'count', days),
    },
    {
      label: 'Card → merge (p50)',
      value: mxDur(s.leadTime.cardToMerge.p50),
      k: 'cardToMergeP50',
      better: 'lower',
      spark: mxSpark(col('cycleP50'), 'Card → merge por dia', 's1', 'ms', days),
    },
    {
      label: 'Rodadas de correção',
      value: mxInt(s.kpis.rounds),
      k: 'rounds',
      better: 'lower',
      spark: mxSpark(col('rounds'), 'Rodadas por dia', 's2', 'count', days),
    },
    {
      label: 'Erros de pipeline',
      value: mxInt(s.errors.total),
      k: 'errors',
      better: 'lower',
      spark: mxSpark(col('errors'), 'Erros por dia', 's2', 'count', days),
    },
    {
      label: 'Gasto',
      value: mxUsd(s.spend.usd),
      k: 'usd',
      better: null,
      spark: mxSpark(col('usd'), 'Gasto por dia', 's4', 'usd', days),
    },
  ])
  const cycle = mxCard(
    'mx-ov-cycle',
    'Card → merge por dia',
    mxLine('mx-ov-cycle-c', xs, [{ label: 'Card → merge (p50)', tone: 's1', values: col('cycleP50') }], {
      kind: 'ms',
      label: 'Mediana de card → merge por dia do merge',
      target: cycleTarget(s),
      empty: 'Nenhum merge com card no período.',
    }),
    { span: 's-3', meta: 'mediana das PRs mergeadas no dia' },
  )
  const flow = mxCard(
    'mx-ov-flow',
    'Abertas e mergeadas por dia',
    mxLine(
      'mx-ov-flow-c',
      xs,
      [
        { label: 'Abertas', tone: 's1', values: col('opened') },
        { label: 'Mergeadas', tone: 's3', values: col('merged') },
      ],
      { kind: 'count', label: 'PRs abertas e mergeadas por dia', totals: [mxInt(s.prs.opened), mxInt(s.prs.merged)] },
    ),
    { span: 's-3' },
  )
  const link = (tab: string, label: string, text: string | undefined) =>
    text ? `<a href="#metricas/${tab}"><span>${label}</span><span>${text}</span><span>Ver →</span></a>` : ''
  const says = mxCard(
    'mx-ov-says',
    'O que os dados mostram',
    `<div class="mx-says">${link('fluxo', 'Fluxo', say.fluxo[0])}${link('qualidade', 'Qualidade', say.qualidade[0])}${link('volume', 'Volume', say.volume[0])}${link('custo', 'Custo', say.custo[0])}</div>`,
    { span: 's-3' },
  )
  return `${mxLede('mx-ov-lede', 'Resumo', say.geral)}<div class="mx-grid" data-key="mx-ov-g">${mxGoalsCard(s)}</div>${tiles}<div class="mx-grid" data-key="mx-ov-g2">${cycle}${flow}${mxWaitCard(s, 's-3')}${says}</div>`
}
function mxWaitCard(s: Report, span: string) {
  const w = s.waits ?? { unit: 'day', buckets: [] }
  const xs = w.buckets.map((b) => ({
    label: mxDay(b.start),
    tip: `${w.unit === 'week' ? 'Semana de ' : ''}${mxDay(b.start)}`,
    note: b.n ? `média de ${plural(b.n, 'PR mergeada', 'PRs mergeadas')}` : 'nenhuma PR completa',
  }))
  const series = MX_STAGES.map(([key, label, tone]) => ({
    label,
    tone,
    values: w.buckets.map((b) => (b.n ? b[key] : 0)),
  }))
  const all = Object.fromEntries(
    MX_STAGES.map(([key]) => [key, w.buckets.reduce((t, b) => t + b[key] * b.n, 0)]),
  ) as Record<StageKey, number>
  const sum = MX_STAGES.reduce((t, [key]) => t + all[key], 0)
  const totals = MX_STAGES.map(([key]) => (sum > 0 ? dkPct(all[key] / sum) : '–'))
  return mxCard(
    'mx-wait',
    'Onde a PR espera',
    mxCols('mx-wait-c', xs, series, {
      kind: 'ms',
      label: 'Tempo médio de cada etapa por PR mergeada',
      totals,
      totalLabel: 'card → merge',
      empty: 'Nenhuma PR com o ciclo completo no período.',
    }),
    {
      span,
      meta: `média por PR, por ${w.unit === 'week' ? 'semana' : 'dia'} do merge`,
      q: 'Cada coluna soma o card → merge médio das PRs mergeadas ali; a legenda dá a parcela de cada etapa no período.',
    },
  )
}
function mxFlow(s: Report, say: Says) {
  const lt = s.leadTime
  const { xs, col } = mxSeries(s)
  const tiles = mxTiles('mx-fl-tiles', s, [
    {
      label: 'Card → PR aberta (p50)',
      value: mxDur(lt.cardToPr.p50),
      k: 'cardToPrP50',
      better: 'lower',
      sub: `${plural(lt.cardToPr.n, 'PR', 'PRs')}`,
    },
    {
      label: 'PR → pronta (p50)',
      value: mxDur(lt.prToReady.p50),
      k: 'prToReadyP50',
      better: 'lower',
      sub: `${plural(lt.prToReady.n, 'PR', 'PRs')}`,
    },
    {
      label: 'Pronta → merge (p50)',
      value: mxDur(lt.readyToMerge.p50),
      k: 'readyToMergeP50',
      better: 'lower',
      sub: `${plural(lt.readyToMerge.n, 'PR', 'PRs')}`,
    },
    {
      label: 'Card → merge (p50)',
      value: mxDur(lt.cardToMerge.p50),
      k: 'cardToMergeP50',
      better: 'lower',
      sub: `p90 <b>${mxDur(lt.cardToMerge.p90)}</b>`,
    },
  ])
  const rows = (
    [
      ['cardToPr', 'Card → PR aberta', 'da primeira execução da TAG até a PR'],
      ['prToReady', 'PR → pronta', 'CI verde, sem thread aberta, kody aprovou'],
      ['readyToMerge', 'Pronta → merge', 'espera pelo merge depois de pronta'],
      ['approval', 'PR → aprovação', 'última aprovação antes do merge'],
      ['prToMerge', 'PR → merge', 'da abertura ao merge'],
      ['cardToMerge', 'Card → merge', 'tempo total até entregar'],
    ] as [keyof Report['leadTime'], string, string][]
  ).filter(([k]) => lt[k].n > 0)
  const maxP90 = Math.max(1, ...rows.map(([k]) => lt[k].p90 ?? 0))
  const range = mxCard(
    'mx-fl-range',
    'Distribuição dos tempos',
    `<div class="mx-legend"><span><i class="k-sw t-s1"></i>até a mediana (p50)</span><span><i class="k-sw lt t-s1"></i>até p90 (9 em cada 10)</span></div>${mxBars(
      'mx-fl-range-b',
      rows.map(([k, label, hint]) => ({
        label,
        sub: hint,
        value: lt[k].p50 ?? 0,
        ghost: lt[k].p90 ?? 0,
        text: `${mxDur(lt[k].p50)}<small>p90 ${mxDur(lt[k].p90)}</small>`,
        tip: `${label}: p50 ${mxDur(lt[k].p50)} · p90 ${mxDur(lt[k].p90)} · média ${mxDur(lt[k].avg)} · ${plural(lt[k].n, 'PR', 'PRs')}`,
      })),
      { max: maxP90, label: 'p50 e p90 de cada intervalo' },
    )}`,
    { span: 's-4', meta: 'cada intervalo conta no dia em que termina' },
  )
  const h = s.histogram
  const binLabel = ['< 1 h', '1–2 h', '2–4 h', '4–8 h', '8–24 h', '1–3 d', '≥ 3 d']
  const histXs = binLabel.map((l) => ({ label: l, tip: l }))
  const hist = mxCard(
    'mx-fl-hist',
    'Quanto leva uma PR, do card ao merge',
    mxCols('mx-fl-hist-c', histXs, [{ label: 'PRs', tone: 's1', values: h?.cardToMerge ?? [] }], {
      kind: 'count',
      label: 'PRs mergeadas por faixa de card → merge',
      height: 220,
    }),
    {
      span: 's-4',
      meta: `${plural(
        (h?.cardToMerge ?? []).reduce((a, b) => a + b, 0),
        'PR',
        'PRs',
      )}`,
    },
  )
  const cycle = mxCard(
    'mx-fl-cycle',
    'Card → merge por dia',
    mxLine('mx-fl-cycle-c', xs, [{ label: 'Card → merge (p50)', tone: 's1', values: col('cycleP50') }], {
      kind: 'ms',
      label: 'Mediana de card → merge por dia',
      target: cycleTarget(s),
      empty: 'Nenhum merge com card no período.',
    }),
    { span: 's-4', meta: 'mediana das PRs mergeadas no dia' },
  )
  const qw = s.bottlenecks.queueWait
  const qRows = Object.entries(qw)
    .filter(([, v]) => v.n > 0)
    .sort((a, b) => (b[1].p50 ?? 0) - (a[1].p50 ?? 0))
  const queue = mxCard(
    'mx-fl-queue',
    'Espera na fila',
    mxBars(
      'mx-fl-queue-b',
      qRows.map(([kind, v]) => ({
        label: MX_KIND[kind] ?? kind,
        sub: plural(v.n, 'job', 'jobs'),
        value: v.p50 ?? 0,
        ghost: v.p90 ?? 0,
        text: `${mxDur(v.p50)}<small>p90 ${mxDur(v.p90)}</small>`,
        tip: `${kind}: p50 ${mxDur(v.p50)} · p90 ${mxDur(v.p90)} · ${plural(v.n, 'job', 'jobs')}`,
      })),
      { max: Math.max(1, ...qRows.map(([, v]) => v.p90 ?? 0)), empty: 'Nenhum job esperou no período.' },
    ),
    {
      span: 's-4',
      meta: 'do envio ao início, por tipo de job',
      q:
        s.tasks.successRate === null
          ? ''
          : `${dkPct(s.tasks.successRate)} das execuções task-to-pr encerradas terminaram concluídas.`,
    },
  )
  const phases = (s.phases ?? []).slice(0, 15)
  const phaseRows = phases.map((p) => [
    `<span class="mono" title="${esc(p.name)}">${esc(p.name)}</span>`,
    MX_SOURCE[p.source] ?? p.source,
    String(p.n),
    mxDur(p.p50),
    mxDur(p.p90),
    p.failed > 0 ? `<span class="t-bad">${p.failed}</span>` : '0',
    `<span class="mx-share"><i class="t-s1" style="width:${(p.share * 100).toFixed(1)}%"></i></span>${dkPct(p.share)}`,
  ])
  const workNote =
    s.sources.workRuns > 0 && s.sources.workRunsWithImplement < s.sources.workRuns
      ? `<div class="mx-note">Fases do /work parciais: <b>implement</b> marcado em ${s.sources.workRunsWithImplement} de ${s.sources.workRuns} execuções. A parcela é dentro de cada origem: <span class="mono">task-to-pr · implement</span> já contém o /work inteiro.</div>`
      : ''
  const phasesCard = mxCard(
    'mx-fl-phases',
    'Fases que mais tomam tempo',
    phases.length === 0
      ? '<div class="dk-empty">Nenhuma fase no período.</div>'
      : dkTable(
          'mx-ph-t',
          [['Fase'], ['Origem'], ['n', 'num'], ['p50', 'num'], ['p90', 'num'], ['Falhas', 'num'], ['Parcela', 'num']],
          phaseRows,
        ) + workNote,
    { span: 's-12', meta: 'por tempo total' },
  )
  return `${mxLede('mx-fl-lede', 'Fluxo de entrega', say.fluxo)}${tiles}<div class="mx-grid" data-key="mx-fl-g">${mxWaitCard(s, 's-8')}${queue}${range}${hist}${cycle}${phasesCard}</div>`
}
function mxQuality(s: Report, say: Says) {
  const { xs, col } = mxSeries(s)
  const rpp = s.bottlenecks.roundsPerPr
  const tiles = mxTiles('mx-q-tiles', s, [
    {
      label: 'Rodadas por PR corrigida',
      value: mxNum(rpp.avg),
      k: 'roundsPerPr',
      better: 'lower',
      sub: `máx. <b>${rpp.max}</b>`,
    },
    {
      label: 'Mergeadas sem rodada',
      value: rpp.merged ? dkPct(rpp.firstPass / rpp.merged) : '–',
      k: 'firstPassRate',
      better: 'higher',
      sub: `<b>${rpp.firstPass}</b> de ${rpp.merged}`,
    },
    {
      label: 'Conflitos por PR aberta',
      value: mxNum(s.kpis.conflictsPerPr),
      k: 'conflictsPerPr',
      better: 'lower',
      sub: `${plural(s.conflicts.episodes, 'episódio', 'episódios')}`,
    },
    {
      label: 'Erros por PR aberta',
      value: mxNum(s.kpis.errorsPerPr),
      k: 'errorsPerPr',
      better: 'lower',
      sub: `${plural(s.errors.total, 'erro', 'erros')}`,
    },
  ])
  const rework = mxCard(
    'mx-q-rework',
    'Retrabalho por dia',
    mxLine(
      'mx-q-rework-c',
      xs,
      [
        { label: 'Rodadas de correção', tone: 's1', values: col('rounds') },
        { label: 'Conflitos', tone: 's2', values: col('conflicts') },
        { label: 'Erros de pipeline', tone: 's3', values: col('errors') },
      ],
      {
        kind: 'count',
        label: 'Rodadas, conflitos e erros por dia',
        totals: [mxInt(s.kpis.rounds), mxInt(s.conflicts.episodes), mxInt(s.errors.total)],
        empty: 'Nenhuma rodada, conflito ou erro no período.',
      },
    ),
    { span: 's-8' },
  )
  const classes = s.errors.byClass.slice(0, 8)
  const classCard = mxCard(
    'mx-q-class',
    'Erros por origem',
    mxBars(
      'mx-q-class-b',
      classes.map((c) => ({
        label: `${MX_KIND[c.kind] ?? c.kind} · ${MX_CLASS[c.cls] ?? c.cls}`,
        value: c.n,
        text: mxInt(c.n),
      })),
      { empty: 'Nenhum erro no período.' },
    ),
    {
      span: 's-4',
      meta: `${mxInt(s.errors.total)} no total`,
      q: 'O veredito do ci-triage ("vermelho real, vai para a rodada") não conta como erro.',
    },
  )
  const ci = s.errors.byCiCheck.slice(0, 8)
  const ciCard = mxCard(
    'mx-q-ci',
    'Checks de CI que abriram rodada',
    mxBars(
      'mx-q-ci-b',
      ci.map((c) => ({ label: c.check, sub: plural(c.prs, 'PR', 'PRs'), value: c.rounds, text: mxInt(c.rounds) })),
      { empty: 'Nenhum check vermelho no período.' },
    ),
    { span: 's-4', meta: 'rodadas' },
  )
  const gate = s.errors.byGateStep.slice(0, 8)
  const gateCard = mxCard(
    'mx-q-gate',
    'Etapas do gate local que falharam',
    mxBars(
      'mx-q-gate-b',
      gate.map((g) => ({
        label: g.step,
        sub: `rodou ${g.ran}×`,
        value: g.failed,
        text: `${mxInt(g.failed)}<small>${dkPct(g.failed / Math.max(1, g.ran))}</small>`,
      })),
      { mono: true, empty: 'Nenhuma falha do gate no período.' },
    ),
    { span: 's-4', meta: 'falhas · taxa' },
  )
  const parked = s.bottlenecks.parkedByReason.slice(0, 8)
  const parkCard = mxCard(
    'mx-q-park',
    'Paradas e cancelamentos',
    mxBars(
      'mx-q-park-b',
      parked.map((p) => ({ label: p.reason, sub: p.flow, value: p.n, text: mxInt(p.n) })),
      { empty: 'Nenhuma execução parada no período.' },
    ),
    { span: 's-4', meta: 'por motivo' },
  )
  const topRows = s.errors.top
    .slice(0, 10)
    .map((e) => [`<span class="wrap" title="${esc(e.example)}">${esc(e.text)}</span>`, String(e.n), mxDay(e.lastAt)])
  const topCard = mxCard(
    'mx-q-top',
    'Quais erros',
    topRows.length === 0
      ? '<div class="dk-empty">Nenhum erro no período.</div>'
      : dkTable('mx-top-t', [['Erro (texto normalizado)'], ['n', 'num'], ['Último', 'num']], topRows),
    { span: 's-8', meta: 'os mais frequentes' },
  )
  const roundsCard = mxCard(
    'mx-q-rounds',
    'PRs com mais rodadas',
    mxBars(
      'mx-q-rounds-b',
      rpp.top.map((x) => ({
        label: `#${x.pr}`,
        sub: x.tag ?? '',
        value: x.rounds,
        text: mxInt(x.rounds),
        href: '#prs',
      })),
      { mono: true, empty: 'Nenhuma rodada no período.' },
    ),
    { span: 's-4' },
  )
  const conflictSince = s.sources.conflictSince ? ` desde ${mxDay(s.sources.conflictSince)}` : ''
  const conflictCard = mxCard(
    'mx-q-conf',
    'PRs com conflito',
    `${mxBars(
      'mx-q-conf-b',
      s.conflicts.list.slice(0, 8).map((c) => ({
        label: `#${c.pr}`,
        sub: `${c.tag ?? ''}${c.merged ? ' · mergeada' : ' · aberta'}`,
        value: c.episodes,
        text: mxInt(c.episodes),
        href: '#prs',
      })),
      { mono: true, empty: 'Nenhum conflito no período.' },
    )}<div class="mx-note">Um episódio = a PR em conflito numa cabeça nova (sensor de PRs${conflictSince}).</div>`,
    { span: 's-4', meta: 'episódios' },
  )
  return `${mxLede('mx-q-lede', 'Qualidade', say.qualidade)}${tiles}<div class="mx-grid" data-key="mx-q-g">${rework}${classCard}${ciCard}${gateCard}${parkCard}${topCard}${roundsCard}${conflictCard}</div>`
}
function mxVolume(s: Report, say: Says) {
  const { days, xs, col } = mxSeries(s)
  const tiles = mxTiles('mx-v-tiles', s, [
    {
      label: 'Tarefas trabalhadas',
      value: mxInt(s.tasks.worked),
      k: 'tasksWorked',
      better: 'higher',
      sub: `<b>${s.tasks.started}</b> entraram na fila`,
      spark: mxSpark(col('tasks'), 'Tarefas por dia', 's1', 'count', days),
    },
    {
      label: 'PRs abertas',
      value: mxInt(s.prs.opened),
      k: 'prsOpened',
      better: 'higher',
      spark: mxSpark(col('opened'), 'PRs abertas por dia', 's1', 'count', days),
    },
    {
      label: 'PRs mergeadas',
      value: mxInt(s.prs.merged),
      k: 'prsMerged',
      better: 'higher',
      spark: mxSpark(col('merged'), 'PRs mergeadas por dia', 's3', 'count', days),
    },
    { label: 'Abertas no fim', value: mxInt(s.prs.open), k: 'prsOpenAtEnd', better: 'lower', sub: 'PRs sem merge' },
  ])
  const flow = mxCard(
    'mx-v-flow',
    'PRs abertas e mergeadas por dia',
    mxLine(
      'mx-v-flow-c',
      xs,
      [
        { label: 'Abertas', tone: 's1', values: col('opened') },
        { label: 'Mergeadas', tone: 's3', values: col('merged') },
      ],
      {
        kind: 'count',
        label: 'PRs abertas e mergeadas por dia',
        totals: [mxInt(s.prs.opened), mxInt(s.prs.merged)],
        height: 260,
      },
    ),
    { span: 's-8' },
  )
  const o = s.tasks.outcomes
  const outcomes = mxCard(
    'mx-v-out',
    'Como terminaram as execuções',
    dkSeg(
      'mx-v-out-s',
      [
        { label: 'concluídas', value: o.done ?? 0, tone: 'ok', text: mxInt(o.done ?? 0) },
        { label: 'paradas', value: o.parked ?? 0, tone: 'warn', text: mxInt(o.parked ?? 0) },
        { label: 'canceladas', value: o.cancelled ?? 0, tone: 'idle', text: mxInt(o.cancelled ?? 0) },
        { label: 'em andamento', value: o.running ?? 0, tone: 'run', text: mxInt(o.running ?? 0) },
      ],
      { label: 'Execuções task-to-pr por resultado' },
    ),
    { span: 's-4', meta: plural(s.tasks.startedRuns, 'execução', 'execuções') },
  )
  const teams = s.prs.byTeam
  const teamBars = mxCard(
    'mx-v-team',
    'Merges por time',
    mxBars(
      'mx-v-team-b',
      teams
        .filter((t) => t.merged > 0)
        .map((t) => ({
          label: t.team,
          sub: `${plural(t.tasks, 'tarefa', 'tarefas')} · ${plural(t.opened, 'aberta', 'abertas')}`,
          value: t.merged,
          text: mxInt(t.merged),
        })),
      { mono: true, empty: 'Nenhum merge no período.' },
    ),
    { span: 's-6', meta: 'prefixo da TAG' },
  )
  const teamRows = teams.map((t) => [
    `<span class="mono">${esc(t.team)}</span>`,
    String(t.tasks),
    String(t.opened),
    String(t.merged),
    String(t.rounds),
    String(t.conflicts),
    t.opened ? mxNum(t.rounds / t.opened) : '–',
  ])
  const teamTable = mxCard(
    'mx-v-team-t',
    'Por time',
    teamRows.length === 0
      ? '<div class="dk-empty">Nada no período.</div>'
      : dkTable(
          'mx-team-t',
          [
            ['Time'],
            ['Tarefas', 'num'],
            ['Abertas', 'num'],
            ['Mergeadas', 'num'],
            ['Rodadas', 'num'],
            ['Conflitos', 'num'],
            ['Rodadas/PR', 'num'],
          ],
          teamRows,
        ),
    { span: 's-6' },
  )
  return `${mxLede('mx-v-lede', 'Volume', say.volume)}${tiles}<div class="mx-grid" data-key="mx-v-g">${flow}${outcomes}${teamBars}${teamTable}</div>`
}
function mxCost(s: Report, say: Says) {
  const { days, xs, col } = mxSeries(s)
  const tiles = mxTiles('mx-c-tiles', s, [
    {
      label: 'Gasto no período',
      value: mxUsd(s.spend.usd),
      k: 'usd',
      better: null,
      sub: `${mxUsd(s.spend.usd / Math.max(1, days.length))} por dia`,
    },
    { label: 'Por PR mergeada', value: mxUsd(s.spend.perMergedPr), k: 'usdPerMergedPr', better: 'lower' },
    { label: 'Por tarefa trabalhada', value: mxUsd(s.spend.perTask), k: 'usdPerTask', better: 'lower' },
  ])
  const perDay = mxCard(
    'mx-c-day',
    'Gasto por dia',
    mxCols('mx-c-day-c', xs, [{ label: 'Gasto', tone: 's4', values: col('usd') }], {
      kind: 'usd',
      label: 'Gasto por dia',
      empty: 'Nenhum gasto registrado no período.',
      height: 260,
    }),
    { span: 's-8', meta: s.sources.usageSince ? `uso registrado desde ${mxDay(s.sources.usageSince)}` : '' },
  )
  const agents = s.spend.byAgent.filter((a) => a.usd > 0)
  const byAgent = mxCard(
    'mx-c-agent',
    'Por agente',
    mxBars(
      'mx-c-agent-b',
      agents.map((a) => ({
        label: MX_AGENT[a.agent] ?? a.agent,
        sub: plural(a.n, 'execução', 'execuções'),
        value: a.usd,
        text: `${mxUsd(a.usd)}<small>${dkPct(a.usd / Math.max(1e-9, s.spend.usd))}</small>`,
        tone: 's4',
      })),
      { empty: 'Nenhum gasto registrado no período.' },
    ),
    { span: 's-4' },
  )
  const cap = s.bottlenecks.capacity
  const capCard = mxCard(
    'mx-c-cap',
    'Capacidade da máquina',
    dkKv([
      ['Adiamentos por falta de RAM', mxInt(cap.deferrals)],
      ['Recusas de admissão', mxInt(cap.refused)],
      ['Jobs mortos por OOM', mxInt(cap.oom)],
      ['Reinícios de job', mxInt(cap.restarts)],
    ]),
    { span: 's-4', q: 'Quando falta máquina, a fila espera e o gasto por PR sobe junto com o tempo.' },
  )
  return `${mxLede('mx-c-lede', 'Custo', say.custo)}${tiles}<div class="mx-grid" data-key="mx-c-g">${perDay}${byAgent}${capCard}</div>`
}

const mxNav = (tab: Tab, extra: string) =>
  `<div class="mx-nav" data-key="mx-nav"><nav class="mx-tabs" role="tablist" aria-label="Categorias de métricas">${MX_TABS.map(([id, label]) => `<a role="tab" aria-selected="${tab === id}" class="${tab === id ? 'on' : ''}" href="#metricas${id === 'geral' ? '' : `/${id}`}">${label}</a>`).join('')}</nav>${extra}</div>`

/** The screen under the title row (cx-env `metricsScreen`): `s` undefined while reading, `error` when the read failed. */
export function metricsScreen(tab: Tab, s: Report | undefined, error: string | null) {
  if (s === undefined)
    return `<div class="mx" data-key="mx">${mxNav(tab, '')}<div class="dk-empty" data-key="mx-wait">${error ? `sem leitura agora: ${esc(error)}` : 'lendo…'}</div></div>`
  const cmp = s.previous.partial
    ? `<span class="mx-cmp">Sem comparação: o histórico começa em <b>${mxDay(s.sources.runsSince ?? s.since)}</b>, depois do início do período anterior.</span>`
    : `<span class="mx-cmp">Setas comparam com <b>${mxDay(s.previous.since)} a ${mxDay(s.previous.until - 1)}</b> (mesmo tamanho).</span>`
  const say = mxSays(s)
  const body =
    tab === 'fluxo'
      ? mxFlow(s, say)
      : tab === 'qualidade'
        ? mxQuality(s, say)
        : tab === 'volume'
          ? mxVolume(s, say)
          : tab === 'custo'
            ? mxCost(s, say)
            : mxOverview(s, say)
  return `<div class="mx" data-key="mx">${mxNav(tab, cmp)}${body}</div>`
}

/** A custom range from the two date fields (local days, `to` inclusive), or the toast that says why not. */
export function rangeOf(from: string, to: string): { since: number; until: number } | { error: string } {
  const at = (v: string) => {
    const [y, m, d] = v.split('-').map(Number)
    return new Date(y, m - 1, d).getTime()
  }
  const since = at(from)
  const until = at(to) + DAY
  if (!Number.isFinite(since) || !Number.isFinite(until) || until <= since)
    return { error: 'Escolha um início antes do fim.' }
  if (until - since > MX_MAX_DAYS * DAY) return { error: 'O período vai até 180 dias.' }
  return { since, until }
}
