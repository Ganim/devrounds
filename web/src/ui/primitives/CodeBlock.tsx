import type { ReactNode } from 'react'
import type { Tone } from '../../lib/tones.ts'
import { cx } from '../cx.ts'
import './tone.css'
import './CodeBlock.css'

/** A command or a failure summary to read and copy, wrapped; `tone="danger"` tints it as an error. Logs use LogView. */
export function CodeBlock({ tone, children }: { tone?: Tone; children: ReactNode }) {
  return <pre className={cx('dr-code', tone && `dr-code--toned dr-tone-${tone}`)}>{children}</pre>
}
