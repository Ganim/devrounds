import type { ReactNode } from 'react'
import { cx } from '../cx.ts'
import './Section.css'

/**
 * A titled block of a page: heading, optional actions on the right, an optional muted line under it, then the
 * content. Sections keep the page rhythm, so pages never set heading margins. `level={3}` nests one inside another
 * (the sections of a conventions version).
 */
export function Section({
  title,
  meta,
  actions,
  level = 2,
  children,
}: {
  title: ReactNode
  meta?: ReactNode
  actions?: ReactNode
  level?: 2 | 3
  children?: ReactNode
}) {
  const Heading = level === 2 ? 'h2' : 'h3'
  return (
    <section className={cx('dr-section', `dr-section--${level}`)}>
      <header className="dr-section__head">
        <Heading className="dr-section__title">{title}</Heading>
        {actions ? <div className="dr-section__actions">{actions}</div> : null}
      </header>
      {meta ? <div className="dr-section__meta">{meta}</div> : null}
      {children}
    </section>
  )
}
