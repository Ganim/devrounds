import type { WorktreeJson } from '../../data/contract.ts'
import type { Tone } from '../../lib/tones.ts'

// Lane and unit states are the provider's words (environments/provider.ts keeps them as given), so the common ones map
// to a tone and any other reads neutral.
const LANE: Record<string, Tone> = {
  ready: 'ok',
  running: 'ok',
  healthy: 'ok',
  starting: 'info',
  waiting: 'info',
  degraded: 'warn',
  failed: 'danger',
  crashed: 'danger',
  stopped: 'idle',
  idle: 'idle',
}
export const laneTone = (state: string): Tone => LANE[state] ?? 'neutral'

const GATE: Record<string, Tone> = { running: 'info', passed: 'ok', failed: 'danger', cancelled: 'idle' }
export const gateTone = (state: string): Tone => GATE[state] ?? 'neutral'

/**
 * A unit URL as a link target, or null to show it as text. URLs come from the probe's output on the machine, so only
 * http(s) becomes a link: a `javascript:` URL in a lane's status would otherwise run in the page.
 */
export function safeUrl(url: string): string | null {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null
  } catch {
    return null
  }
}

/** Worktrees by machine, machines in the order their first worktree comes (the server lists live and recent first). */
export function byMachine(worktrees: WorktreeJson[]): { machine: string; worktrees: WorktreeJson[] }[] {
  const groups = new Map<string, { machine: string; worktrees: WorktreeJson[] }>()
  for (const w of worktrees) {
    const group = groups.get(w.machineId) ?? { machine: w.machine, worktrees: [] }
    group.worktrees.push(w)
    groups.set(w.machineId, group)
  }
  return [...groups.values()]
}
