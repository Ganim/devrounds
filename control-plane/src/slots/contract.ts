// Shapes shared by the control plane (slots/service.ts), the machine (slots/machine.ts) and the screen: the same JSON
// cx-env's `GET /api/slots` answers (src/ui/slot-routes.ts @7d69dd2), so Configurações › Slots de trabalho draws it
// with the V2's own markup.

export const SLOT_VERBS = ['refresh', 'start', 'stop', 'reset-db', 'handoff', 'delete', 'health'] as const
export type SlotVerb = (typeof SLOT_VERBS)[number]
// What a person sends from the screen; `health` is the control plane's own (Ler a saúde agora, the auto-refresh tick).
export const SLOT_ACTIONS = ['refresh', 'start', 'stop', 'reset-db', 'handoff', 'delete'] as const

// A folder and part of a lane's name: lowercase kebab, short (cx-env slots/plan.ts NAME).
export const SLOT_NAME = '^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$'
export const SLOT_SLUG = '^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$'
// A devlanes unit name or +tag; they reach a shell on Windows (machine.ts), so nothing else gets through.
export const SLOT_UNIT = '^[+]?[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$'
export const SLOT_TAG = '^[A-Za-z]+-\\d+$'

export type SlotHealth = {
  worktree: {
    exists: boolean
    clean: boolean | null
    detached: boolean | null
    head: string | null
    behind: number | null
    changes: number | null
  }
  lane: { reference: string | null; running: boolean; live: string[]; db: string | null; url: string | null }
  templateDb: { name: string | null; exists: boolean | null }
  refreshBlocker: string | null
}

export type SlotOptions = {
  profiles: { name: string; include: string }[]
  units: { name: string; label: string; tags: string[]; optional: boolean }[]
  errors: string[]
}

// What a slot run reports back (PUT /slots/<name>/report); absent fields stay as they are.
export type SlotReport = {
  verb: SlotVerb
  state?: 'ready' | 'stale' | 'failed'
  preparedAt?: number
  prepHead?: string | null
  templateDb?: string | null
  lastRefresh?: Record<string, number>
  lastStartMs?: number
  lastError?: string | null
  health?: SlotHealth
  options?: SlotOptions
  detail?: string | null
  deleted?: boolean
}

export type SlotAction = {
  action: string
  startedAt: number
  finishedAt: number | null
  ok: boolean | null
  detail: string | null
  result: null
}

// One card (cx-env slot_list row + health + action, times in ms).
export type SlotView = {
  name: string
  state: string
  path: string
  baseRef: string
  profile: string
  extraUnits: string[]
  autoRefresh: boolean
  prepHead: string | null
  preparedAt: number | null
  templateDb: string | null
  lastError: string | null
  lastRefresh: Record<string, number> | null
  lastStartMs: number | null
  machine: string
  health: (SlotHealth & { marker: { fresh: boolean; prepHead: string | null; preparedAt: number | null } }) | null
  healthAt: number | null
  action: SlotAction | null
  busy: string | null
}

export type SlotsView = {
  slots: SlotView[]
  settings: { autoRefreshMinutes: number; branchPrefix: string }
  options: SlotOptions
  at: number
}

/** `[+api, +queue]` / `['*']` → `+api, +queue` / `*` (cx-env slot-routes.ts inlineList). */
function inlineList(value: string): string {
  const v = value.replace(/\s+#.*$/, '').trim()
  const m = /^\[(.*)\]$/.exec(v)
  return (m === null ? v : m[1])
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean)
    .join(', ')
}

/** The profiles of a devlanes.yaml (top-level `profiles:`), line-based as cx-env reads them (slot-routes.ts). */
export function parseProfiles(text: string): { name: string; include: string }[] {
  const out: { name: string; include: string }[] = []
  let inside = false
  let current: { name: string; include: string } | null = null
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    if (/^\S/.test(line)) {
      inside = /^profiles:\s*(#.*)?$/.test(line)
      current = null
      continue
    }
    if (!inside) continue
    const key = /^ {2}([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line)
    if (key !== null) {
      current = { name: key[1], include: inlineList(key[2]) }
      out.push(current)
      continue
    }
    const include = /^ {4,}include:\s*(.*)$/.exec(line)
    if (include !== null && current !== null && current.include === '') current.include = inlineList(include[1])
  }
  return out
}

/** The services a slot can name, from a lane's `devlanes status --json` units (cx-env unitOptions). */
export function unitOptions(units: unknown[]): SlotOptions['units'] {
  return units
    .map((u) => (typeof u === 'object' && u !== null ? (u as Record<string, unknown>) : {}))
    .filter((u) => u.kind === 'service' && !u.hidden && typeof u.name === 'string')
    .map((u) => ({
      name: String(u.name),
      label: typeof u.display_name === 'string' ? u.display_name : String(u.name),
      tags: Array.isArray(u.tags) ? u.tags.map(String) : [],
      optional: u.autostart === false,
    }))
}
