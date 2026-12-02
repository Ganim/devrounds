import type { ReactNode } from 'react'
import { Button } from '../primitives/Button.tsx'
import './BulkBar.css'

/**
 * The bar of a multi-selection (cx-env bulk bar): stuck to the bottom of the page while anything is picked, how many,
 * what may be done with them, and clear. Renders nothing when `count` is 0.
 */
export function BulkBar({
  count,
  note,
  onClear,
  children,
}: {
  count: number
  /** A muted line after the count: what the actions leave out. */
  note?: ReactNode
  onClear: () => void
  children: ReactNode
}) {
  if (count === 0) return null
  return (
    // biome a11y wants a fieldset for role=group; a div keeps the sticky layout (as Segmented does).
    <div className="dr-bulkbar" role="toolbar" aria-label={`${count} selected`}>
      <span className="dr-bulkbar__count">{count} selected</span>
      {note ? <span className="dr-bulkbar__note">{note}</span> : null}
      <span className="dr-bulkbar__actions">{children}</span>
      <span className="dr-bulkbar__clear">
        <Button size="sm" variant="ghost" icon="x" onClick={onClear}>
          Clear
        </Button>
      </span>
    </div>
  )
}
