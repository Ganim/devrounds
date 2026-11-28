import type { ReactNode } from 'react'
import './Toolbar.css'

/** Filters and view switches above a list, in one row that wraps on a phone (cx-env filter row). */
export function Toolbar({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="dr-toolbar" role="toolbar" aria-label={label}>
      {children}
    </div>
  )
}
