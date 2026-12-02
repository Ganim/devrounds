import type { SystemMachineJson } from '../../data/contract.ts'
import type { Tone } from '../../lib/tones.ts'

// How the System page reads a machine's memory: the executor's categories (executor/crates/executor/src/memory.rs),
// then what processes do not explain, then free memory, so the rows add up to the machine's total.

export type MemoryRow = { key: string; label: string; bytes: number; processes: number | null; tone: Tone }

// The four tree categories plus the keys of the executor's embedded rules (memory-categories.json). A key from a
// machine's own rules file shows as itself.
const LABELS: Record<string, string> = {
  executor: 'DevRounds executor',
  runs: 'Runs',
  system: 'Windows and services',
  apps: 'Other apps',
  agents: 'Agent sessions',
  lanes: 'Dev lanes',
  containers: 'Containers and VMs',
  browsers: 'Browsers',
  node: 'Node tooling',
  editors: 'Editors and terminals',
}

// No palette for series yet (the final design brings one): related categories share a tone and the legend names
// each row.
const TONES: Record<string, Tone> = {
  executor: 'info',
  runs: 'info',
  agents: 'ok',
  lanes: 'ok',
  node: 'warn',
  containers: 'warn',
  browsers: 'danger',
  editors: 'danger',
}

/** cx-env's ring thresholds (`level()` in page-v2.html): warn from 75 %, danger from 90 %. */
export const levelTone = (share: number): Tone | undefined =>
  share >= 0.9 ? 'danger' : share >= 0.75 ? 'warn' : undefined

export const categoryLabel = (key: string): string => LABELS[key] ?? key
export const categoryTone = (key: string): Tone => TONES[key] ?? 'neutral'

export const OUTSIDE = 'outside'
export const FREE = 'free'

/**
 * The rows of one machine's memory bar, null without a reading. `outside` is memory in use that no process's private
 * working set holds: the kernel, drivers, shared pages and the file cache in use. Task Manager's "In use" is total
 * minus available, the same figure.
 */
export function memoryRows(machine: SystemMachineJson): MemoryRow[] | null {
  const { memory, figures } = machine
  if (memory === null || figures === null) return null
  const rows: MemoryRow[] = memory.categories.map((c) => ({
    key: c.category,
    label: categoryLabel(c.category),
    bytes: c.bytes,
    processes: c.processes,
    tone: categoryTone(c.category),
  }))
  const inUse = figures.totalBytes - figures.availableBytes
  const inProcesses = rows.reduce((sum, r) => sum + r.bytes, 0)
  rows.push({
    key: OUTSIDE,
    label: 'Kernel, drivers and cache',
    bytes: Math.max(0, inUse - inProcesses),
    processes: null,
    tone: 'idle',
  })
  rows.push({ key: FREE, label: 'Available', bytes: figures.availableBytes, processes: null, tone: 'neutral' })
  return rows
}
