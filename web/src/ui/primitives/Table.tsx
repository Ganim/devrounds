import { type ReactNode, type TableHTMLAttributes, useCallback, useEffect, useRef, useState } from 'react'
import { cx } from '../cx.ts'
import { IconButton } from './IconButton.tsx'
import { Viewer } from './Viewer.tsx'
import './Table.css'

/**
 * A data table in a rounded frame that scrolls sideways on narrow screens instead of widening the page. Children are
 * plain thead/tbody; a numeric cell takes `className="dr-num"` (right-aligned, tabular figures, one line) and a cell
 * that must not wrap (a date, a duration) `className="dr-nowrap"`.
 *
 * A table wider than its frame gets an expand button that opens it in the full-screen viewer (cx-env `[data-expand]`
 * tables); `aria-label` names it there. Narrow tables keep the plain frame.
 */
export function Table({
  className,
  dense = false,
  children,
  ...rest
}: TableHTMLAttributes<HTMLTableElement> & { dense?: boolean; children: ReactNode }) {
  const frame = useRef<HTMLDivElement>(null)
  const wide = useOverflow(frame)
  const [shown, setShown] = useState<string | null>(null)
  const close = useCallback(() => setShown(null), [])
  const table = (
    <table {...rest} className={cx('dr-table', dense && 'dr-table--dense', className)}>
      {children}
    </table>
  )
  return (
    <div className={cx('dr-table-box', wide && 'is-wide')}>
      <div ref={frame} className="dr-table-frame">
        {table}
      </div>
      {wide ? (
        <IconButton
          className="dr-table-expand"
          icon="maximize-2"
          label="Open full screen"
          size="sm"
          onClick={() => setShown(sizeOf(frame.current))}
        />
      ) : null}
      {shown !== null ? (
        <Viewer open onClose={close} kind="Table" title={rest['aria-label'] ?? shown}>
          <div className="dr-viewer__table">{table}</div>
        </Viewer>
      ) : null}
    </div>
  )
}

/** "12 rows · 7 columns", read from the rendered table so it counts what the reader sees. */
function sizeOf(frame: HTMLElement | null): string {
  const rows = frame?.querySelectorAll('tbody tr').length ?? 0
  const columns = frame?.querySelector('tr')?.children.length ?? 0
  return `${rows} ${rows === 1 ? 'row' : 'rows'} · ${columns} ${columns === 1 ? 'column' : 'columns'}`
}

/** Whether the frame scrolls sideways: its table is wider than it. */
function useOverflow(ref: { current: HTMLElement | null }): boolean {
  const [wide, setWide] = useState(false)
  useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const measure = () => setWide(el.scrollWidth > el.clientWidth + 1)
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    // The frame keeps its width when only the rows change; the table inside grows.
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    measure()
    return () => observer.disconnect()
  }, [ref])
  return wide
}
