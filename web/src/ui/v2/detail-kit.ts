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
