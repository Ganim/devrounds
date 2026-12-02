import type { ReactNode } from 'react'
import { axisOf, place, type Span, tickLabel, ticksOf } from '../../lib/gantt.ts'
import type { Tone } from '../../lib/tones.ts'
import { cx } from '../cx.ts'
import '../primitives/tone.css'
import './Gantt.css'

export type GanttRow = {
  key: string
  label: ReactNode
  sub?: ReactNode
  span: Span
  tone: Tone
  /** Said by the bar to a screen reader and shown on hover. */
  title: string
}

/**
 * A Gantt chart as in cx-env `.dk-gantt`: a label column, then one track per row with a bar where the span sat on the
 * shared time axis, and a few round ticks on top. An open span (still running) runs to `now` and is striped. With
 * `onSelect` a row is a button and `selected` marks the one picked.
 */
export function Gantt({
  rows,
  now,
  label,
  selected,
  onSelect,
}: {
  rows: GanttRow[]
  now: number
  label: string
  selected?: string | null
  onSelect?: (key: string) => void
}) {
  const axis = axisOf(
    rows.map((r) => r.span),
    now,
  )
  return (
    <ul className="dr-gantt" aria-label={label}>
      <li className="dr-gantt__axis" aria-hidden="true">
        <span />
        <span className="dr-gantt__ticks">
          {ticksOf(axis).map((t) => (
            <span key={t.at} className="dr-gantt__tick" style={{ left: `${t.left}%` }}>
              {tickLabel(t.at, axis.to - axis.from)}
            </span>
          ))}
        </span>
      </li>
      {rows.map((row) => {
        const bar = place(row.span, axis, now)
        const content = (
          <>
            <span className="dr-gantt__label">
              <span className="dr-gantt__name">{row.label}</span>
              {row.sub ? <span className="dr-gantt__sub">{row.sub}</span> : null}
            </span>
            <span className="dr-gantt__track">
              <span
                className={cx('dr-gantt__bar', `dr-tone-${row.tone}`, bar.open && 'is-open')}
                style={{ left: `${bar.left}%`, width: `${bar.width}%` }}
                title={row.title}
              />
            </span>
          </>
        )
        return (
          <li key={row.key} className={cx('dr-gantt__row', row.key === selected && 'is-selected')}>
            {onSelect ? (
              <button
                type="button"
                className="dr-gantt__hit"
                aria-pressed={row.key === selected}
                aria-label={row.title}
                onClick={() => onSelect(row.key)}
              >
                {content}
              </button>
            ) : (
              <div className="dr-gantt__hit" title={row.title}>
                {content}
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}
