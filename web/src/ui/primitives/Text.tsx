import type { ReactNode } from 'react'
import { cx } from '../cx.ts'
import './Text.css'

/** Body text: `muted` for secondary lines (meta, counts), `small` for fine print. No margins of its own. */
export function Text({
  as: Tag = 'p',
  muted = false,
  small = false,
  children,
}: {
  as?: 'p' | 'span' | 'div'
  muted?: boolean
  small?: boolean
  children: ReactNode
}) {
  return <Tag className={cx('dr-text', muted && 'dr-text--muted', small && 'dr-text--small')}>{children}</Tag>
}
