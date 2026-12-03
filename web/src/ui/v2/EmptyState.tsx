import { isValidElement, type ReactNode } from 'react'
import { cx } from '../cx.ts'
import { Icon, type IconName } from '../icons.tsx'
import { type ArtName, Illustration } from './illustrations/index.tsx'
import './EmptyState.css'

/**
 * Why the screen is empty, which picks the default art and tone:
 * - `first`: nothing was ever made here; the primary action makes the first one.
 * - `filtered`: there are items, the filter hides them; the action clears the filter.
 * - `offline`: the source of the list (a machine, a hub, a provider) is not answering.
 * - `error`: the read failed; the action tries again.
 */
export type EmptyKind = 'first' | 'filtered' | 'offline' | 'error'

/** A one-click action: `onClick` does the thing right away (no form in between), `href` navigates. */
export type EmptyAction = { label: string; icon?: IconName; onClick?: () => void; href?: string; disabled?: boolean }

const DEFAULT_ART: Record<EmptyKind, ArtName> = {
  first: 'inbox',
  filtered: 'search',
  offline: 'offline',
  error: 'error',
}

type Props = {
  title: string
  /** One sentence on what the screen is for, in plain Portuguese: never a CLI command. */
  text?: ReactNode
  art?: ArtName
  kind?: EmptyKind
  /** `screen` fills a page; `section` is a compact drop zone inside a list, column or side panel. */
  size?: 'screen' | 'section'
  /** The ONE primary action. A ready element (e.g. a button that opens its own dialog) is rendered as given. */
  action?: EmptyAction | ReactNode
  /** An optional discreet second way out, rendered as a link-style button. */
  secondary?: EmptyAction | ReactNode
  /** Extra content under the sentence (e.g. a short setup note). Prefer `text`. */
  children?: ReactNode
  /** @deprecated The illustration replaced the icon; kept so older call sites still type-check. */
  icon?: IconName
}

const isAction = (value: unknown): value is EmptyAction =>
  typeof value === 'object' && value !== null && !isValidElement(value) && 'label' in value

function ActionView({ action, primary }: { action: EmptyAction; primary: boolean }) {
  const className = primary ? 'btn primary' : 'v2-empty__link'
  const body = (
    <>
      {action.icon ? <Icon name={action.icon} /> : null}
      {action.label}
    </>
  )
  return action.href ? (
    <a className={className} href={action.href}>
      {body}
    </a>
  ) : (
    <button type="button" className={className} disabled={action.disabled} onClick={action.onClick}>
      {body}
    </button>
  )
}

/**
 * The single empty state of every DevRounds screen (P5-T60): an illustration, a title, one sentence saying what the
 * screen is for and the one action that fills it. The screen size reuses cx-env's own `.v2empty.glass` card (V2
 * shell spec, decision 3: pixel copy); the section size is the dashed drop zone a list column shows. Catalog of every
 * screen's copy: docs/superpowers/specs/2026-12-03-p5-empty-states.md.
 */
export function EmptyState({ title, text, art, kind = 'first', size = 'screen', action, secondary, children }: Props) {
  return (
    <div
      className={cx('v2-empty', `v2-empty--${size}`, `v2-empty--${kind}`, size === 'screen' && 'v2empty glass')}
      role={kind === 'error' ? 'alert' : undefined}
    >
      <div className="v2-empty__art">
        <Illustration name={art ?? DEFAULT_ART[kind]} />
      </div>
      <div className="v2-empty__title">{title}</div>
      {text ? <div className="v2-empty__text">{text}</div> : null}
      {children ? <div className="v2-empty__text">{children}</div> : null}
      {action || secondary ? (
        <div className="v2-empty__actions">
          {isAction(action) ? <ActionView action={action} primary /> : action}
          {isAction(secondary) ? <ActionView action={secondary} primary={false} /> : secondary}
        </div>
      ) : null}
    </div>
  )
}
