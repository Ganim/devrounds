import type { ReactNode } from 'react'
import { cx } from '../cx.ts'
import './Stack.css'

/**
 * Children one under the other with a token gap: the spacing between a page's blocks, so a feature never writes a
 * margin. `as="ul"` is a list without bullets (criteria, links, evidence paths).
 */
export function Stack({
  as: Tag = 'div',
  gap = 'md',
  children,
}: {
  as?: 'div' | 'ul'
  gap?: 'xs' | 'sm' | 'md' | 'lg'
  children: ReactNode
}) {
  return <Tag className={cx('dr-stack', `dr-stack--${gap}`)}>{children}</Tag>
}
