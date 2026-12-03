// The part of cx-env's detail kit (src/ui/detail-kit.ts @7d69dd2) the Métricas screen draws with, vendored line for line
// so its charts produce the panel's exact markup (and so its pixels, with the `.dk-*` CSS in v2.css). Every function
// returns an HTML string whose text is escaped; ui/v2/html.tsx turns it into React elements. Edit only with cx-env.

export const dkEsc = (v: unknown): string =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  )

/** 0.723 -> "72%", 0.0412 -> "4,1%", null -> "–". */
export function dkPct(x: number | null | undefined): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return '–'
  const p = x * 100
  return `${p > 0 && p < 10 ? p.toFixed(1).replace('.', ',') : Math.round(p)}%`
}

/** A tone -> its CSS class (`t-ok` …); unknown tones are neutral. */
export const DK_TONES = ['ok', 'bad', 'warn', 'run', 'idle', 's1', 's2', 's3', 's4'] as const
export const dkTone = (tone: string | null | undefined): string =>
  (DK_TONES as readonly string[]).includes(tone ?? '') ? `t-${tone}` : 't-idle'

export function dkKv(rows: Array<[string, string | null | undefined] | null | false>): string {
  const kept = rows.filter(
    (r): r is [string, string] => Array.isArray(r) && r[1] !== null && r[1] !== undefined && r[1] !== '',
  )
  return `<dl class="dk-kv">${kept.map(([k, v]) => `<dt>${dkEsc(k)}</dt><dd>${v}</dd>`).join('')}</dl>`
}

/** A compact table; on a phone each row folds into label: value lines (CSS, via `data-l`). Cells are HTML. */
export function dkTable(
  key: string,
  cols: Array<[label: string, cls?: string]>,
  rows: string[][],
  o: { hrefs?: Array<string | null> } = {},
): string {
  const head = `<div class="dk-tr dk-th" role="row">${cols.map(([l, c]) => `<span role="columnheader" class="${c ?? ''}">${dkEsc(l)}</span>`).join('')}</div>`
  const body = rows
    .map((r, i) => {
      const cells = r
        .map(
          (v, j) => `<span role="cell" class="${cols[j]?.[1] ?? ''}" data-l="${dkEsc(cols[j]?.[0] ?? '')}">${v}</span>`,
        )
        .join('')
      const href = o.hrefs?.[i]
      return href
        ? `<a class="dk-tr" role="row" href="${dkEsc(href)}">${cells}</a>`
        : `<div class="dk-tr" role="row">${cells}</div>`
    })
    .join('')
  return `<div class="dk-table" role="table" data-key="${dkEsc(key)}" style="--dk-cols:${cols.length}">${head}${body}</div>`
}

/** Path `d` of a line over `values` scaled into w x h (a null breaks the line). */
export function dkLinePath(values: ReadonlyArray<number | null>, w: number, h: number, max?: number): string {
  const top = max ?? Math.max(1, ...values.filter((v): v is number => v !== null))
  const step = values.length > 1 ? w / (values.length - 1) : 0
  let d = ''
  let pen = false
  values.forEach((v, i) => {
    if (v === null) {
      pen = false
      return
    }
    const x = values.length > 1 ? i * step : w / 2
    const y = h - 2 - (Math.max(0, v) / top) * (h - 4)
    d += `${pen ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`
    pen = true
  })
  return d
}

/**
 * A sparkline: 2 px line in the tile's tone, a 10% wash under it, the last point marked. `tips[i]` (optional) is the
 * hover text of point i (each point gets a hit column the full height of the chart).
 */
export function dkSpark(
  values: ReadonlyArray<number | null>,
  o: { label: string; tips?: string[]; w?: number; h?: number; tone?: string },
): string {
  const w = o.w ?? 120
  const h = o.h ?? 28
  // A line needs two points: fewer (or all zero) reads as "no data", not as a lone dot.
  if (values.every((v) => v === null || v === 0) || values.filter((v) => v !== null).length < 2)
    return `<span class="dk-spark dk-spark-flat ${dkTone(o.tone)}" role="img" aria-label="${dkEsc(o.label)}: sem dados no período"></span>`
  const line = dkLinePath(values, w, h)
  const lastI = values.reduce<number>((acc, v, i) => (v === null ? acc : i), -1)
  const top = Math.max(1, ...values.filter((v): v is number => v !== null))
  const x = (i: number) => (values.length > 1 ? (i * w) / (values.length - 1) : w / 2)
  const y = (v: number) => h - 2 - (Math.max(0, v) / top) * (h - 4)
  const area = values.some((v) => v === null) ? '' : `<path class="sp-a" d="${line}L${w} ${h}L0 ${h}Z"></path>`
  const dot =
    lastI < 0 ? '' : `<circle cx="${x(lastI).toFixed(1)}" cy="${y(values[lastI] ?? 0).toFixed(1)}" r="2.5"></circle>`
  const cw = values.length > 1 ? w / (values.length - 1) : w
  const hits = o.tips
    ? o.tips
        .map(
          (t, i) =>
            `<rect x="${Math.max(0, x(i) - cw / 2).toFixed(1)}" y="0" width="${cw.toFixed(1)}" height="${h}" data-dk-tip="${dkEsc(t)}"></rect>`,
        )
        .join('')
    : ''
  return `<svg class="dk-spark ${dkTone(o.tone)}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="${dkEsc(o.label)}">${area}<path class="sp-l" d="${line}"></path>${dot}<g class="hit">${hits}</g></svg>`
}

export interface DkPart {
  label: string
  value: number
  tone: string
  /** Formatted value for the legend. */
  text?: string
}

/** One whole split into parts: a thin segmented bar (2 px gaps) and a legend with each part's value and share. */
export function dkSeg(key: string, parts: DkPart[], o: { label: string }): string {
  const total = parts.reduce((s, p) => s + Math.max(0, p.value), 0)
  if (total === 0) return `<div class="dk-empty" data-key="${dkEsc(key)}">Nada para dividir.</div>`
  const kept = parts.filter((p) => p.value > 0)
  const bar = kept
    .map(
      (p) =>
        `<i class="${dkTone(p.tone)}" style="flex-grow:${p.value}" data-dk-tip="${dkEsc(`${p.label}: ${p.text ?? p.value} (${dkPct(p.value / total)})`)}"></i>`,
    )
    .join('')
  const legend = parts
    .map(
      (p) =>
        `<span class="${p.value > 0 ? '' : 'z'}"><i class="dk-sw ${dkTone(p.tone)}"></i><span class="k">${dkEsc(p.label)}</span><b>${dkEsc(p.text ?? String(p.value))}</b><small>${dkPct(p.value / total)}</small></span>`,
    )
    .join('')
  return `<div class="dk-seg" data-key="${dkEsc(key)}" role="img" aria-label="${dkEsc(o.label)}"><div class="bar">${bar}</div><div class="dk-seglegend">${legend}</div></div>`
}

/** The period switch (7d / 14d / 30d …): `attr` is the data attribute its click handler reads. */
export function dkWindow(attr: string, current: number, windows: readonly number[] = [7, 14, 30]): string {
  return `<span class="dk-win" role="group" aria-label="Período">${windows.map((d) => `<button type="button" ${attr}="${d}" class="${d === current ? 'on' : ''}" aria-pressed="${d === current}">${d}d</button>`).join('')}</span>`
}

// The Atividade run screen's parts (P5-T55), vendored the same way.

export interface DkHeadOpts {
  key: string
  eyebrow: string
  /** HTML (already escaped). */
  title: string
  chips?: string
  /** One line of context under the title (HTML). */
  sub?: string
  /** The action buttons (HTML). */
  actions?: string
}

export function dkHead(o: DkHeadOpts): string {
  return `<header class="dk-head" data-key="${dkEsc(o.key)}"><div class="dk-head-t"><span class="dk-eyebrow">${dkEsc(o.eyebrow)}</span><div class="dk-title"><h1>${o.title}</h1>${o.chips ?? ''}</div>${o.sub ? `<div class="dk-sub">${o.sub}</div>` : ''}</div>${o.actions ? `<div class="dk-acts">${o.actions}</div>` : ''}</header>`
}

export interface DkStat {
  label: string
  /** Already formatted. */
  value: string
  /** A short line under the value (HTML): a delta, a comparison, a unit. */
  sub?: string
  tone?: string
  /** A `dkSpark` (HTML). */
  spark?: string
  title?: string
}

export function dkStats(key: string, tiles: DkStat[]): string {
  return `<div class="dk-stats" data-key="${dkEsc(key)}">${tiles.map((t) => `<div class="dk-stat${t.tone ? ` ${dkTone(t.tone)}` : ''}"${t.title ? ` title="${dkEsc(t.title)}"` : ''}><span class="l">${dkEsc(t.label)}</span><b class="v">${dkEsc(t.value)}</b>${t.sub ? `<span class="s">${t.sub}</span>` : ''}${t.spark ?? ''}</div>`).join('')}</div>`
}

export interface DkCardOpts {
  key: string
  title: string
  /** Right side of the card's header (HTML): a period, a count, a link. */
  meta?: string
  body: string
  cls?: string
}

export function dkCard(o: DkCardOpts): string {
  return `<section class="dk-card${o.cls ? ` ${o.cls}` : ''}" data-key="${dkEsc(o.key)}" aria-label="${dkEsc(o.title)}"><header><h2>${dkEsc(o.title)}</h2>${o.meta ? `<span class="dk-meta">${o.meta}</span>` : ''}</header>${o.body}</section>`
}

export interface DkFeedItem {
  tone: string
  /** HTML. */
  title: string
  /** HTML, the dim line (when, who). */
  meta?: string
  href?: string
  /** A secondary line (HTML), e.g. a reason or an error. */
  note?: string
}

/** An http(s) link opens in a new tab (GitHub, Slack): the panel's own `#…` links stay in place. */
export const dkExternal = (href: string): string =>
  /^https?:\/\//i.test(href) ? ' target="_blank" rel="noreferrer"' : ''

/** A vertical activity list: dot + rail, title, meta, optional note; a row with `href` is a link. */
export function dkFeed(key: string, items: DkFeedItem[], empty = 'Nada ainda.'): string {
  if (items.length === 0) return `<div class="dk-empty" data-key="${dkEsc(key)}">${dkEsc(empty)}</div>`
  return `<ol class="dk-feed" data-key="${dkEsc(key)}">${items
    .map((x) => {
      const inner = `<i class="dk-dot ${dkTone(x.tone)}" aria-hidden="true"></i><span class="b"><span class="t">${x.title}</span>${x.meta ? `<span class="m">${x.meta}</span>` : ''}${x.note ? `<span class="n">${x.note}</span>` : ''}</span>`
      return `<li>${x.href ? `<a href="${dkEsc(x.href)}"${dkExternal(x.href)}>${inner}</a>` : `<div>${inner}</div>`}</li>`
    })
    .join('')}</ol>`
}

export interface DkSpan {
  label: string
  /** A dim second line or right-hand text (HTML). */
  sub?: string
  start: number
  /** null = still open (drawn to `t1`, striped). */
  end: number | null
  tone: string
  tip: string
  href?: string
}

/**
 * A gantt of spans on one time axis (Temporal's timeline, Inngest's step bars): a label column and a track per row,
 * each bar placed by its start and length (>= 2 px), an open span drawn to the axis end with stripes. `ticks` labels the
 * axis at 0/25/50/75/100% with `fmt(ms since t0)`.
 */
export function dkGantt(key: string, spans: DkSpan[], t0: number, t1: number, fmt: (ms: number) => string): string {
  const total = Math.max(1, t1 - t0)
  const pos = (t: number) => Math.min(100, Math.max(0, ((t - t0) / total) * 100))
  const ticks = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => `<span style="left:${f * 100}%">${dkEsc(fmt(total * f))}</span>`)
    .join('')
  const rows = spans
    .map((s, i) => {
      const left = pos(s.start)
      const right = pos(s.end ?? t1)
      // g-nm / g-sb, not nm / sb: `.rs .sb` is Rastro's old step button.
      const label = `<span class="g-l"><span class="g-nm">${dkEsc(s.label)}</span>${s.sub ? `<span class="g-sb">${s.sub}</span>` : ''}</span>`
      const bar = `<span class="g-t"><i class="${dkTone(s.tone)}${s.end === null ? ' open' : ''}" style="left:${left.toFixed(2)}%;width:max(3px, ${(right - left).toFixed(2)}%)"></i></span>`
      const attrs = `class="g-r" data-key="${dkEsc(key)}-${i}" data-dk-tip="${dkEsc(s.tip)}" aria-label="${dkEsc(s.tip)}"`
      return s.href
        ? `<a ${attrs} href="${dkEsc(s.href)}">${label}${bar}</a>`
        : `<div ${attrs} tabindex="0">${label}${bar}</div>`
    })
    .join('')
  return `<div class="dk-gantt" data-key="${dkEsc(key)}"><div class="g-r g-axis" aria-hidden="true"><span class="g-l"></span><span class="g-t">${ticks}</span></div>${rows}</div>`
}

/**
 * A bullet: this value against the usual p50 and p90 (Rastro: a step's time vs the last 7 days). The track spans
 * max(value, p90) * 1.15; the bar turns `warn` above p90; the two ticks are labelled in the tip.
 */
export function dkBullet(value: number, p50: number | null, p90: number | null, fmt: (v: number) => string): string {
  const top = Math.max(1, value, p90 ?? 0) * 1.15
  const at = (v: number) => `${((v / top) * 100).toFixed(1)}%`
  const over = p90 !== null && value > p90
  const tip = `agora ${fmt(value)}${p50 !== null ? ` · p50 ${fmt(p50)}` : ''}${p90 !== null ? ` · p90 ${fmt(p90)}` : ''}`
  return `<span class="dk-bullet" data-dk-tip="${dkEsc(tip)}" aria-label="${dkEsc(tip)}"><i class="v ${over ? 't-warn' : 't-s1'}" style="width:${at(value)}"></i>${p50 !== null ? `<i class="m p50" style="left:${at(p50)}"></i>` : ''}${p90 !== null ? `<i class="m p90" style="left:${at(p90)}"></i>` : ''}</span>`
}

// The V1 detail screens' pieces (P5-T56: PRs and Gatilhos), cx-env detail-kit.ts @7d69dd2 the same way.

export type DkSeries = [key: string, label: string, tone: string]

export interface DkColumn {
  /** The axis label (short: "04/11"). */
  label: string
  /** Hover title (the full date). */
  title: string
  parts: Record<string, number>
}

/** Stacked columns, one per bucket, parts bottom-up in series order; each column carries its breakdown as `data-dk-tip`. */
export function dkColumns(
  key: string,
  cols: DkColumn[],
  series: DkSeries[],
  o: { label: string; empty?: string; unit?: [string, string] } = { label: '' },
): string {
  const total = (c: DkColumn) => series.reduce((s, [k]) => s + (c.parts[k] ?? 0), 0)
  const max = Math.max(0, ...cols.map(total))
  const [one, many] = o.unit ?? ['', '']
  const unit = (n: number) => (one ? ` ${n === 1 ? one : many}` : '')
  if (max === 0) return `<div class="dk-empty" data-key="${dkEsc(key)}">${dkEsc(o.empty ?? 'Nada no período.')}</div>`
  const sums = series.map(([k]) => cols.reduce((s, c) => s + (c.parts[k] ?? 0), 0))
  const shown = series.map((s, i) => [s, sums[i] ?? 0] as const).filter(([, n]) => n > 0)
  const legend =
    shown.length > 1 || series.length > 1
      ? `<div class="dk-legend">${shown.map(([[, label, tone], n]) => `<span><i class="dk-sw ${dkTone(tone)}"></i>${dkEsc(label)} <b>${n}</b></span>`).join('')}</div>`
      : ''
  const mid = Math.floor((cols.length - 1) / 2)
  const bars = cols
    .map((c, i) => {
      const t = total(c)
      const kinds = series
        .filter(([k]) => (c.parts[k] ?? 0) > 0)
        .map(([k, label]) => `${label} ${c.parts[k]}`)
        .join(', ')
      const tip = `${c.title}: ${t}${unit(t)}${t > 0 ? ` (${kinds})` : ''}`
      const parts = series
        .filter(([k]) => (c.parts[k] ?? 0) > 0)
        .map(([k, , tone]) => `<i class="${dkTone(tone)}" style="flex-grow:${c.parts[k]}"></i>`)
        .join('')
      const showLabel = i === 0 || i === mid || i === cols.length - 1
      return `<div class="dk-col" tabindex="0" data-dk-tip="${dkEsc(tip)}" aria-label="${dkEsc(tip)}"><span class="bar" style="height:${t === 0 ? 0 : Math.max(4, (t / max) * 100).toFixed(1)}%">${parts}</span><span class="x">${showLabel ? dkEsc(c.label) : ''}</span></div>`
    })
    .join('')
  return `<div class="dk-chart" data-key="${dkEsc(key)}" role="group" aria-label="${dkEsc(o.label)}">${legend}<div class="dk-cols"><span class="dk-ymax">${max}</span>${bars}</div></div>`
}

/** Rolling-day bucket label: the bucket's END as dd/mm in local time. */
export function dkDayLabel(start: number, dayMs = 86_400_000): string {
  const d = new Date(start + dayMs - 1)
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`
}

/** Day buckets as columns. */
export function dkColumnsOf(buckets: ReadonlyArray<{ start: number; counts: Record<string, number> }>): DkColumn[] {
  return buckets.map((b) => ({ label: dkDayLabel(b.start), title: `até ${dkDayLabel(b.start)}`, parts: b.counts }))
}

// Shared by the V1 detail screens (PRs, Gatilhos; P5-T56): cx-env's TRACE_SVG, dkPage/dkSide and a Fluxo run link.
export const TRACE_SVG = {
  search:
    '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5"></circle><path d="M10.5 10.5 14 14"></path></svg>',
  next: '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"></path></svg>',
  back: '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3 5 8l5 5"></path></svg>',
  warn: '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5 14 13H2z"></path><path d="M8 6.5v3M8 11.2v.1"></path></svg>',
}
/** A detail page (cx-env `dkPage`): on a wide screen the side cards go to the right panel. */
export const dkPage = (key: string, main: string, side: string, wide: boolean) =>
  wide
    ? `<div class="rs dk" data-key="${key}">${main}</div>`
    : `<div class="rs dk" data-key="${key}">${main}${side}</div>`
/** The side cards in the right panel (cx-env's `detailAside.body`). */
export const dkSide = (key: string, side: string) => `<div class="rs dk-side" data-key="${key}-side">${side}</div>`
// cx-env page.html's detail helpers beside dkPage (P5-T80): a related entity's link, a RAM figure, a Fluxo run's tone,
// the per-day run series and a day chart's hover texts.
/** A related entity: label, value (HTML), chevron (or a chip). `attrs` adds data-* attributes to the link. */
export const dkLink = (href: string, k: string, v: string, tail = '', attrs = ''): string =>
  `<a class="dk-link" href="${dkEsc(href)}"${dkExternal(href)}${attrs}><span class="k">${dkEsc(k)}</span><span class="v">${v}</span>${tail || TRACE_SVG.next}</a>`
export const dkMb = (mb: number | null | undefined): string =>
  mb === null || mb === undefined
    ? '–'
    : mb >= 1024
      ? `${(mb / 1024).toFixed(1).replace('.', ',')} GB`
      : `${Math.round(mb)} MB`
/** Status of a Fluxo run / step / fire → a kit tone; the chip next to it carries the label. */
export const DK_RUN_TONE: Record<string, string> = {
  done: 'ok',
  running: 'run',
  parked: 'bad',
  needs_attention: 'warn',
  cancelled: 'idle',
  failed: 'bad',
  skipped: 'idle',
  pending: 'run',
  emitted: 'ok',
  duplicate: 's1',
}
export const dkRunTone = (status: string): string => DK_RUN_TONE[status] ?? 'idle'
/** The Fluxo run series of the per-day charts, in stacking order (bottom-up). */
export const DK_RUN_SERIES: DkSeries[] = [
  ['done', 'concluídas', 'ok'],
  ['running', 'rodando', 'run'],
  ['needs_attention', 'precisam de você', 'warn'],
  ['parked', 'paradas', 'bad'],
  ['cancelled', 'canceladas', 'idle'],
]
/** Hover texts of a per-day sparkline: `até <day>: <value>` ("nada" for an empty day). */
export const dkTips = (
  buckets: ReadonlyArray<{ start: number }> | null | undefined,
  values: ReadonlyArray<number | null>,
  fmt: (v: number) => string,
): string[] =>
  (buckets ?? []).map((b, i) => {
    const v = values[i]
    return `até ${dkDayLabel(b.start)}: ${v === null || v === undefined ? 'nada' : fmt(v)}`
  })
/** A flow run on the Fluxo screen, observed. */
export const runHref = (flow: string, id: string) =>
  `#/flows?flow=${encodeURIComponent(flow)}&mode=observe&run=${encodeURIComponent(id)}`
