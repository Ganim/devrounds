import type { ReactElement, ReactNode } from 'react'
import { svgOf } from '../v2/svg.tsx'

// The Projetos screen's Linear glyphs and colored dots (cx-env page.html @7d69dd2 `linearStateIcon`,
// `linearPriorityIcon`, `stateDot`, `labelChip`'s dot, the pills' dot). Colors come from Linear, so they live here in
// ui/ with the V1's own: a feature draws with these and keeps no color of its own.

/** Only a plain #rrggbb reaches a style; anything else is the dim color. */
export const hexColor = (c: unknown) => (/^#[0-9a-fA-F]{6}$/.test(String(c ?? '')) ? String(c) : 'var(--dim)')

/** Linear's state glyph by category, in the state's color: dashed ring, half pie, filled check, filled x, ring. */
export function LinearStateIcon({ type, color }: { type: string; color: string }): ReactElement {
  const c = hexColor(color)
  if (type === 'backlog')
    return svgOf(
      `<svg width="14" height="14" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.5" stroke="${c}" stroke-width="1.5" stroke-dasharray="2.2 1.8"/></svg>`,
    )
  if (type === 'started')
    return svgOf(
      `<svg width="14" height="14" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.5" stroke="${c}" stroke-width="1.5"/><path d="M7 3.5a3.5 3.5 0 0 1 0 7z" fill="${c}"/></svg>`,
    )
  if (type === 'completed')
    return svgOf(
      `<svg width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6.2" fill="${c}"/><path d="M4.4 7.2l1.8 1.8 3.5-3.7" fill="none" stroke="#11121e" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
    )
  if (type === 'canceled')
    return svgOf(
      `<svg width="14" height="14" viewBox="0 0 14 14"><circle cx="7" cy="7" r="6.2" fill="${c}"/><path d="M5 5l4 4M9 5l-4 4" stroke="#11121e" stroke-width="1.6" stroke-linecap="round"/></svg>`,
    )
  return svgOf(
    `<svg width="14" height="14" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.5" stroke="${c}" stroke-width="1.5"/></svg>`,
  )
}

/** Linear's priority glyph: the orange "!" box for Urgente, 3/2/1 lit bars for Alta/Média/Baixa, a dash for none. */
export function LinearPriorityIcon({ p }: { p: number }): ReactElement {
  if (p === 1)
    return svgOf(
      '<svg width="14" height="14" viewBox="0 0 14 14"><rect x="1" y="1" width="12" height="12" rx="3" fill="#f2994a"/><path d="M7 3.8v4" stroke="#11121e" stroke-width="1.7" stroke-linecap="round"/><circle cx="7" cy="10.1" r="1" fill="#11121e"/></svg>',
    )
  const lit = ({ 2: 3, 3: 2, 4: 1 } as Record<number, number>)[p] ?? 0
  if (lit === 0)
    return svgOf(
      '<svg width="14" height="14" viewBox="0 0 14 14"><path d="M2.5 7h2M6 7h2M9.5 7h2" stroke="#8C94BD" stroke-width="1.4" stroke-linecap="round"/></svg>',
    )
  const bars = [
    [2, 9, 3],
    [6, 6, 6],
    [10, 3, 9],
  ]
    .map(
      ([x, y, h], i) =>
        `<rect x="${x}" y="${y}" width="2.4" height="${h}" rx=".8" fill="${i < lit ? '#C4C9E8' : 'rgba(196,201,232,.25)'}"/>`,
    )
    .join('')
  return svgOf(`<svg width="14" height="14" viewBox="0 0 14 14">${bars}</svg>`)
}

/** cx-env `stateDot`: the status's dot, only for a plain #rrggbb (nothing otherwise). */
export const StateDot = ({ color }: { color: string }) =>
  /^#[0-9a-fA-F]{6}$/.test(color) ? <span className="sdot" style={{ background: color }} /> : null

/** A label's dot inside a chip (`<i class="sdot">`) or a pill (`<i>`). */
export const ColorDot = ({ color, className }: { color: string; className?: string }) => (
  <i className={className} style={{ background: hexColor(color) }} />
)

/** The screen's spaced blocks (cx-env's `style="margin-top:Npx"` on the "mais no Linear" lines, the hidden grid, the panel states). */
export const LinearSpaced = ({
  className,
  top,
  bottom,
  children,
}: {
  className?: string
  top?: number
  bottom?: number
  children?: ReactNode
}) => (
  <div className={className} style={{ marginTop: top, marginBottom: bottom }}>
    {children}
  </div>
)

/** The "Nova task" state chip before a state is picked: cx-env's backlog ring in Linear's gray. */
export const LinearDefaultStateIcon = () => <LinearStateIcon type="backlog" color="#8C94BD" />

/** The "Nova task" assignee chip's glyph (`<span class="lin-avatar" style="width:14px;height:14px;font-size:8px">@`). */
export const LinearAtAvatar = () => (
  <span className="lin-avatar" style={{ width: 14, height: 14, fontSize: 8 }}>
    @
  </span>
)

/** "Nova task"'s team key when no team is known (`<input class="lnew-team" style="width:70px;text-transform:uppercase">`). */
export const LinearTeamKeyInput = ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
  <input
    className="lnew-team"
    name="team"
    placeholder="TIME"
    maxLength={10}
    aria-label="Chave do time"
    style={{ width: 70, textTransform: 'uppercase' }}
    required
    value={value}
    onChange={(e) => onChange(e.target.value)}
  />
)

/** A search hit's project sub line (`<div class="sub" style="margin:2px 0 8px">`). */
export const LinearProjectSub = ({ children }: { children: ReactNode }) => (
  <div className="sub" style={{ margin: '2px 0 8px' }}>
    {children}
  </div>
)
