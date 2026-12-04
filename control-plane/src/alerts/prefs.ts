import { fail } from '../errors/error.ts'

// Per-device alert preferences (F-0059, cx-env src/alerts/prefs.ts @44fc265), stored in push_subscriptions.prefs. They
// only ever REDUCE what the delivery policy (service.ts) pushes to that device:
// - `muted`: rules that never push to it;
// - `digestOnly`: no alert at all (the policy pushes only `high`, so the one floor above it is "none");
// - `quiet`: `HH:MM`–`HH:MM` (crossing midnight allowed) in the tenant's timezone, where cx-env reads the daemon's
//   local time: an alert in the window is not pushed to the device, it stays listed (`notify = 'quiet'` when no device
//   got it);
// - `wakeForHealth`: a `high` `daemon.health` alert still pushes in the quiet window. It never lifts a mute.
// The test push ignores them. The dock's parked-run push (notifications/loop.ts) is `run.attention` here.

export type DevicePrefs = {
  muted: string[]
  digestOnly: boolean
  quiet: { from: string; to: string } | null
  wakeForHealth: boolean
}

export const DEFAULT_PREFS: DevicePrefs = { muted: [], digestOnly: false, quiet: null, wakeForHealth: false }

/** The rules a device may mute: those that push (high severity). web flow-format.ts FLOW_PUSH_RULES lists the same. */
export const MUTABLE_RULES = [
  'run.attention',
  'agent.killed',
  'agent.budget',
  'queue.alert',
  'queue.stall',
  'daemon.health',
] as const

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/

const minutesOf = (hhmm: string): number => {
  const m = HHMM.exec(hhmm) as RegExpExecArray
  return Number(m[1]) * 60 + Number(m[2])
}

const invalid = (path: string, reason: string): never => fail('DR101', { path, reason })

/** What the panel sends, validated (DR101). */
export function parsePrefs(raw: unknown): DevicePrefs {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return invalid('/prefs', 'must be an object')
  const p = raw as Record<string, unknown>
  for (const key of Object.keys(p))
    if (!['muted', 'digestOnly', 'quiet', 'wakeForHealth'].includes(key))
      invalid(`/prefs/${key}`, 'is not a preference')
  const muted = p.muted ?? []
  if (
    !Array.isArray(muted) ||
    muted.some((r) => typeof r !== 'string' || !(MUTABLE_RULES as readonly string[]).includes(r))
  ) {
    invalid('/prefs/muted', `must list rules among ${MUTABLE_RULES.join(', ')}`)
  }
  const bool = (key: 'digestOnly' | 'wakeForHealth'): boolean => {
    if (p[key] === undefined) return false
    if (typeof p[key] !== 'boolean') invalid(`/prefs/${key}`, 'must be a boolean')
    return p[key] as boolean
  }
  let quiet: DevicePrefs['quiet'] = null
  if (p.quiet !== undefined && p.quiet !== null) {
    const q = p.quiet as Record<string, unknown>
    if (
      typeof q !== 'object' ||
      typeof q.from !== 'string' ||
      typeof q.to !== 'string' ||
      !HHMM.test(q.from) ||
      !HHMM.test(q.to)
    ) {
      invalid('/prefs/quiet', 'must be {from: "HH:MM", to: "HH:MM"}')
    }
    if (q.from === q.to) invalid('/prefs/quiet', 'from and to must differ')
    quiet = { from: q.from as string, to: q.to as string }
  }
  return {
    muted: [...new Set(muted as string[])].sort(),
    digestOnly: bool('digestOnly'),
    quiet,
    wakeForHealth: bool('wakeForHealth'),
  }
}

/** What is stored: null or anything unreadable reads as the defaults, never as "push differently". */
export function readPrefs(stored: unknown): DevicePrefs {
  if (stored === null || stored === undefined) return DEFAULT_PREFS
  try {
    return parsePrefs(stored)
  } catch {
    return DEFAULT_PREFS
  }
}

/** Null for the defaults, so the panel reads "todos os alertas" (cx-env sends null for a device never set). */
export const prefsView = (stored: unknown): DevicePrefs | null => (stored === null ? null : readPrefs(stored))

/** True when `at` falls inside the window in `timeZone`; `to` is exclusive. */
export function inQuietHours(quiet: DevicePrefs['quiet'], at: number, timeZone: string): boolean {
  if (quiet === null) return false
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(at))
      .map((x) => [x.type, x.value]),
  )
  const now = Number(parts.hour) * 60 + Number(parts.minute)
  const from = minutesOf(quiet.from)
  const to = minutesOf(quiet.to)
  return from < to ? now >= from && now < to : now >= from || now < to
}

export type DeviceDecision = 'send' | 'muted' | 'quiet'

/** Whether one alert the policy decided to push goes to this device: this only removes devices from its answer. */
export function deviceDecision(
  prefs: DevicePrefs,
  alert: { rule: string; severity: 'high' | 'low' },
  at: number,
  timeZone: string,
): DeviceDecision {
  if (prefs.digestOnly || prefs.muted.includes(alert.rule)) return 'muted'
  if (!inQuietHours(prefs.quiet, at, timeZone)) return 'send'
  return prefs.wakeForHealth && alert.rule === 'daemon.health' && alert.severity === 'high' ? 'send' : 'quiet'
}
