// The plan board's pure part: which tasks a column shows and in which order, from the member's board prefs. Task
// states and the rules between them stay on the server (planning/rules.ts): the board asks and shows the answer.

export const BOARD_STATES = ['todo', 'in_progress', 'blocked', 'done', 'cancelled'] as const
export type BoardState = (typeof BOARD_STATES)[number]

/** Member pref `board.columns`: the column order and the collapsed columns, the same on every device. */
export type ColumnPrefs = { order: string[]; collapsed: string[] }
/**
 * Member pref `board.cards`: per column, task keys in the member's order. Keys of other phases stay in the list, so
 * ordering one phase never loses another's; a key the list does not name comes after the named ones, by key.
 */
export type CardOrder = Record<string, string[]>

export const DEFAULT_COLUMNS: ColumnPrefs = { order: [...BOARD_STATES], collapsed: [] }

/** Every state once, in the saved order first; a state the pref misses (or a new one) goes last. */
export function columnOrder(prefs: ColumnPrefs): BoardState[] {
  const known = prefs.order.filter((s): s is BoardState => (BOARD_STATES as readonly string[]).includes(s))
  const unique = [...new Set(known)]
  return [...unique, ...BOARD_STATES.filter((s) => !unique.includes(s))]
}

/** `items` sorted by `order`: listed keys first in list order, the rest after them by key. */
export function sortCards<T>(
  items: readonly T[],
  order: readonly string[] | undefined,
  keyOf: (item: T) => string,
): T[] {
  const rank = new Map((order ?? []).map((key, i) => [key, i]))
  return [...items].sort((a, b) => {
    const ra = rank.get(keyOf(a))
    const rb = rank.get(keyOf(b))
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0
  })
}

/**
 * The card order after `key` lands at `index` of column `to` (from column `from`). `shown` is what each column shows
 * now, in order; the moved column lists are written in full and keep, after them, the keys they had that are not on
 * screen (other phases).
 */
export function moveCard(
  order: CardOrder,
  shown: Record<string, readonly string[]>,
  move: { key: string; from: string; to: string; index: number },
): CardOrder {
  const keep = (column: string, visible: string[]) => [
    ...visible,
    ...(order[column] ?? []).filter((k) => !visible.includes(k) && k !== move.key),
  ]
  const target = (shown[move.to] ?? []).filter((k) => k !== move.key)
  target.splice(Math.max(0, Math.min(move.index, target.length)), 0, move.key)
  const next: CardOrder = { ...order, [move.to]: keep(move.to, target) }
  if (move.from !== move.to) {
    next[move.from] = keep(
      move.from,
      (shown[move.from] ?? []).filter((k) => k !== move.key),
    )
  }
  return next
}

/** Collapses an open column, opens a collapsed one. */
export const toggleCollapsed = (prefs: ColumnPrefs, column: string): ColumnPrefs => ({
  order: prefs.order,
  collapsed: prefs.collapsed.includes(column)
    ? prefs.collapsed.filter((c) => c !== column)
    : [...prefs.collapsed, column],
})
