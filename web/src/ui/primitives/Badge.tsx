import type { ReactNode } from 'react'
import type { Tone } from '../../lib/tones.ts'
import { cx } from '../cx.ts'
import './tone.css'
import './Badge.css'

/**
 * A short label in a tinted pill (cx-env `.chip`). `dot` prefixes a status dot; `mono` for figures (ctx %, cost).
 * `notes` are muted words after the badge, the way a run shows its failure class. `truncate` keeps a long label (an
 * issue ref, a repo) inside a narrow container: it ends in an ellipsis and its full text shows on hover (`title`,
 * defaulting to the text itself when the children are plain text).
 */
export function Badge({
  tone = 'neutral',
  dot = false,
  mono = false,
  truncate = false,
  title,
  notes = [],
  children,
}: {
  tone?: Tone
  dot?: boolean
  mono?: boolean
  truncate?: boolean
  title?: string
  notes?: (string | false | null | undefined)[]
  children: ReactNode
}) {
  const shown = notes.filter((note): note is string => Boolean(note))
  const badge = (
    <span
      className={cx('dr-badge', `dr-tone-${tone}`, mono && 'dr-badge--mono', truncate && 'dr-badge--truncate')}
      title={title ?? (truncate ? textOf(children) : undefined)}
    >
      {dot ? <span className="dr-badge__dot" /> : null}
      {truncate ? <span className="dr-badge__text">{children}</span> : children}
    </span>
  )
  if (shown.length === 0) return badge
  return (
    <span className="dr-badge-notes">
      {badge}
      {shown.map((note) => (
        <span key={note} className="dr-badge-notes__note">
          {note}
        </span>
      ))}
    </span>
  )
}

/** The plain text of `children` (`{kind} {ref}` is an array of strings), or undefined when it holds elements. */
function textOf(children: ReactNode): string | undefined {
  const parts = Array.isArray(children) ? children : [children]
  if (!parts.every((part) => typeof part === 'string' || typeof part === 'number')) return undefined
  return parts.join('')
}
