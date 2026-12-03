import type { ReactNode } from 'react'
import type { Remote } from '../../data/resources.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import type { Dot } from './words.ts'

/** A read in flight shows a quiet line; a failed one the EmptyState that retries by reloading. */
export function Wait<T>({ remote, children }: { remote: Remote<T>; children: (data: T) => ReactNode }) {
  if (remote.error)
    return (
      <EmptyState
        kind="error"
        size="section"
        title="Não deu para ler agora"
        text={remote.error.message}
        action={{ label: 'Tentar de novo', onClick: () => location.reload() }}
      />
    )
  if (remote.data === null) return <div className="sl-empty">Carregando…</div>
  return <>{children(remote.data)}</>
}

export function Status({ label, dot }: { label: string; dot: Dot }) {
  return (
    <span className="int-st">
      <span className={`dot ${dot}`} />
      {label}
    </span>
  )
}

/** How many of `total` ended; red when any failed, blue while some still run. */
export function Meter({ done, total, red }: { done: number; total: number; red: boolean }) {
  if (total === 0) return null
  const tone = red ? ' bad' : done < total ? ' run' : ''
  return (
    <div
      className={`ex-meter${tone}`}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={done}
      aria-label={`${done} de ${total}`}
    >
      <span style={{ width: `${Math.round((done / total) * 100)}%` }} />
    </div>
  )
}

/** Keyset pages (data/resources.ts usePages): newer goes back one page, older follows the answer's cursor. */
export function Pages(props: { page: number; next: string | null; onNewer: () => void; onOlder: (c: string) => void }) {
  if (props.page === 1 && props.next === null) return null
  const next = props.next
  return (
    <div className="ex-bar">
      <span className="spacer" />
      <button type="button" className="btn sm" disabled={props.page === 1} onClick={props.onNewer}>
        Mais recentes
      </button>
      <button type="button" className="btn sm" disabled={next === null} onClick={() => next && props.onOlder(next)}>
        Mais antigos
      </button>
    </div>
  )
}

/** The V2 filter chips: one pressed, a click moves the hash (so Back and a shared link keep the filter). */
export function Chips<V extends string>(props: {
  label: string
  options: [value: V, label: string][]
  value: V
  onPick: (value: V) => void
}) {
  return (
    <div className="ex-bar" role="toolbar" aria-label={props.label}>
      {props.options.map(([value, label]) => (
        <button
          key={value || 'all'}
          type="button"
          className={`chip${props.value === value ? ' on' : ''}`}
          aria-pressed={props.value === value}
          onClick={() => props.onPick(value)}
        >
          {label}
        </button>
      ))}
    </div>
  )
}
