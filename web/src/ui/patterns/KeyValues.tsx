import type { ReactNode } from 'react'
import './KeyValues.css'

export type KeyValue = { key: string; label: string; value: ReactNode }

/** Label / value pairs of one record (a run's timeline, its resources) in a frame like Table; an empty value shows —. */
export function KeyValues({ items, label }: { items: KeyValue[]; label: string }) {
  return (
    <dl className="dr-kv" aria-label={label}>
      {items.map((item) => (
        <div key={item.key} className="dr-kv__row">
          <dt>{item.label}</dt>
          <dd>{item.value === '' || item.value === null || item.value === undefined ? '—' : item.value}</dd>
        </div>
      ))}
    </dl>
  )
}
