import type { Overlap } from '../../lib/merge.ts'
import { Badge } from '../primitives/Badge.tsx'
import { Mono } from '../primitives/Mono.tsx'
import { Text } from '../primitives/Text.tsx'
import './PullConflicts.css'

/**
 * One pull request's conflicts beyond the badge (cx-env "conflita com #X"): with its base (the host's mergeability),
 * with the other open pull requests that change the same files, and where it stands in the suggested merge order.
 * Sharing a file is a likely conflict, not a proven one: the host only computes conflicts against the base.
 */
export function PullConflicts({
  base,
  overlaps,
  order,
  hrefOf,
}: {
  base: boolean | null
  overlaps: Overlap[]
  order: { place: number; of: number } | null
  hrefOf: (id: string) => string
}) {
  return (
    <div className="dr-pullconflicts">
      <div className="dr-pullconflicts__line">
        {base === false ? (
          <Badge tone="danger" dot>
            conflicts with its base
          </Badge>
        ) : base === true ? (
          <Badge tone="ok" dot>
            merges cleanly into its base
          </Badge>
        ) : (
          <Badge tone="idle" dot>
            base conflict unknown
          </Badge>
        )}
        {order ? (
          <Text as="span" muted small>
            {order.of > 1 ? `${ordinal(order.place)} of ${order.of} in the suggested merge order` : 'the only one open'}
          </Text>
        ) : null}
      </div>
      {overlaps.length === 0 ? (
        <Text muted small>
          No other open pull request changes the same files.
        </Text>
      ) : (
        <ul className="dr-pullconflicts__list">
          {overlaps.map((o) => (
            <li key={o.id}>
              <a href={hrefOf(o.id)}>
                <Mono>#{o.number}</Mono> {o.title ?? '(no title)'}
              </a>
              <span className="dr-pullconflicts__files">
                {o.files.map((f) => (
                  <Mono key={f} muted>
                    {f}
                  </Mono>
                ))}
                {o.more > 0 ? (
                  <Text as="span" muted small>
                    and {o.more} more
                  </Text>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

const ordinal = (n: number) => {
  const tens = n % 100
  const suffix = tens >= 11 && tens <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')
  return `${n}${suffix}`
}
