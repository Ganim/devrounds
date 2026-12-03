import { type ReactNode, useId } from 'react'
import './illustrations.css'

/**
 * The shared stage of every empty-state illustration: a soft glow in the V2 primary, a floor shadow and two sparkles,
 * with the motif floating in front. Every color is a V2 token through the `v2art-*` classes, so one drawing serves the
 * light and the dark theme and follows a palette change without being redrawn. Transparent background on purpose: the
 * art sits on the V2 glass, never on a box of its own.
 */
export function Scene({ children }: { children: ReactNode }) {
  // Two scenes on one screen must not share the gradient id, or the second paints with the first one's stops.
  const glow = `v2art-glow-${useId().replace(/[^a-zA-Z0-9-]/g, '')}`
  return (
    <svg className="v2art" viewBox="0 0 200 140" aria-hidden="true" focusable="false">
      <defs>
        <radialGradient id={glow}>
          <stop offset="0" className="v2art-glow0" />
          <stop offset="1" className="v2art-glow1" />
        </radialGradient>
      </defs>
      <circle cx="100" cy="70" r="68" fill={`url(#${glow})`} />
      <ellipse className="v2art-floor" cx="100" cy="127" rx="48" ry="4.5" />
      <g className="v2art-spark">
        <path d="M28 30v10M23 35h10" />
        <circle cx="172" cy="28" r="3" />
        <circle cx="180" cy="100" r="2" />
        <circle cx="20" cy="96" r="2" />
      </g>
      <g className="v2art-float">{children}</g>
    </svg>
  )
}
