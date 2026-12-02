import type { SystemMachineJson } from '../../data/contract.ts'
import type { Tone } from '../../lib/tones.ts'

// How the System page reads a machine's health checks (machines/system-health.ts) and its disk scan
// (executor/crates/executor/src/disk.rs).

type Health = SystemMachineJson['health']
export type Verdict = Health['verdict']
type DiskJson = NonNullable<SystemMachineJson['disk']>
export type DiskWorktreeJson = DiskJson['worktrees'][number]

const VERDICT: Record<Verdict, { tone: Tone; label: string }> = {
  ok: { tone: 'ok', label: 'ok' },
  warn: { tone: 'warn', label: 'attention' },
  bad: { tone: 'danger', label: 'failing' },
  unknown: { tone: 'idle', label: 'unknown' },
}
export const verdictTone = (verdict: Verdict): Tone => VERDICT[verdict].tone
export const verdictLabel = (verdict: Verdict): string => VERDICT[verdict].label

const CHECKS: Record<string, string> = {
  report: 'Executor report',
  memory: 'Memory pressure',
  commit: 'Commit charge',
  'disk-scan': 'Disk scan',
}
/** `volume:C:\` reads as "Volume C:\"; a key the page does not know shows as itself. */
export function checkLabel(key: string): string {
  if (key.startsWith('volume:')) return `Volume ${key.slice('volume:'.length)}`
  return CHECKS[key] ?? key
}

/** A size the scan cut short is a lower bound, shown with a trailing "+". */
export const atLeast = (formatted: string, complete: boolean): string => (complete ? formatted : `${formatted}+`)

/** The worktrees no run of the tenant used, and the bytes they hold: the space a cleanup job could reclaim. */
export function unused(disk: DiskJson): { count: number; bytes: number } {
  const idle = disk.worktrees.filter((w) => w.runs === 0)
  return { count: idle.length, bytes: idle.reduce((sum, w) => sum + w.bytes, 0) }
}

/** Shown before "show all": the largest worktrees come first from the server. */
export const WORKTREES_SHOWN = 12
