// The geometry of a Gantt chart (ui/patterns/Gantt.tsx; cx-env `.dk-gantt`): spans on one time axis as percentages of
// the track, and a few round ticks. An open span (no end) runs to `now`. Pure, so the layout is tested without a DOM.

export type Span = { start: number; end: number | null }
export type Placed = { left: number; width: number; open: boolean }
export type Tick = { at: number; left: number }

// A span shorter than this share of the axis still shows as a sliver, not as nothing.
const MIN_WIDTH = 0.6
const STEPS_MS = [
  1_000,
  5_000,
  15_000,
  30_000,
  60_000,
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
  3_600_000,
  3 * 3_600_000,
  6 * 3_600_000,
  12 * 3_600_000,
  86_400_000,
  7 * 86_400_000,
]

/** The axis bounds over `spans` (an open one ends at `now`); a zero-length axis gets one second. */
export function axisOf(spans: Span[], now: number): { from: number; to: number } {
  if (spans.length === 0) return { from: now - 1000, to: now }
  const from = Math.min(...spans.map((s) => s.start))
  const to = Math.max(...spans.map((s) => s.end ?? now), from + 1000)
  return { from, to }
}

export function place(span: Span, axis: { from: number; to: number }, now: number): Placed {
  const total = axis.to - axis.from
  const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))
  const left = clamp((100 * (span.start - axis.from)) / total, 0, 100 - MIN_WIDTH)
  const width = clamp((100 * ((span.end ?? now) - span.start)) / total, MIN_WIDTH, 100 - left)
  // Rounded: the style attribute does not need float noise like 0.5999999999999943.
  const round = (value: number) => Math.round(value * 1000) / 1000
  return { left: round(left), width: round(width), open: span.end === null }
}

/** How a tick reads on an axis `total` ms long: a date past two days, seconds under two minutes, else a clock time. */
export function tickLabel(at: number, total: number): string {
  const date = new Date(at)
  if (total >= 2 * 86_400_000) return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  if (total < 120_000) return date.toLocaleTimeString(undefined, { minute: '2-digit', second: '2-digit' })
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

/** Up to `most` ticks at a round step (1 s .. 1 week) inside the axis, the first at its start. */
export function ticksOf(axis: { from: number; to: number }, most = 4): Tick[] {
  const total = axis.to - axis.from
  const step = STEPS_MS.find((s) => total / s <= most) ?? STEPS_MS[STEPS_MS.length - 1]
  const ticks: Tick[] = [{ at: axis.from, left: 0 }]
  for (let at = Math.ceil(axis.from / step) * step; at < axis.to; at += step) {
    const left = (100 * (at - axis.from)) / total
    // Too close to the start label to read, or so near the end that its label would run off the track.
    if (left >= 12 && left <= 85) ticks.push({ at, left })
  }
  return ticks
}
