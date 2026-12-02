import type { PatrolDocumentJson, PatrolMonitorJson, PatrolReviewJson, RunJson } from '../../data/contract.ts'
import type { Tone } from '../../lib/tones.ts'

// The monitors screen's pure rules (P5-T27): what a compile run came to, how a patrol's state reads, and the rows of
// the confirmation, which must show every field that drives a run (P4-T22 security review): the sweep flow, the act
// flow and each of its inputs, every hold and the budget. Fields this file does not know (a later document or view
// field) still show, as generic rows, so the confirmation never hides one.

export type Level = PatrolDocumentJson['level']

/** Least first, as document.ts LEVELS; `satisfies` fails the build when the server adds or renames one. */
export const LEVELS = ['observe', 'propose', 'fix', 'fix-and-merge'] as const satisfies readonly Level[]

export const LEVEL_TEXT: Record<Level, string> = {
  observe: 'Reports what it finds and opens nothing.',
  propose: 'Opens a finding per item and dispatches nothing.',
  fix: 'Opens findings and starts the act flow on each; a person merges.',
  'fix-and-merge': 'Like fix, and may merge changes outside the held classes.',
}

export type CompileStatus =
  | { kind: 'waiting'; state: string }
  | { kind: 'compiled'; patrol: string; version: number }
  | { kind: 'unclear'; reason: string }
  | { kind: 'failed'; summary: string }

/** What a patrol-compiler run came to (job type patrol-compiler: done `compiled`, park `unclear`). */
export function compileStatus(run: RunJson): CompileStatus {
  const result = run.agent?.result ?? null
  const data = (result?.data ?? {}) as Record<string, unknown>
  if (result?.label === 'compiled' && typeof data.patrol === 'string' && Number.isInteger(data.version)) {
    return { kind: 'compiled', patrol: data.patrol, version: data.version as number }
  }
  if (result?.label === 'unclear') {
    return { kind: 'unclear', reason: typeof data.reason === 'string' ? data.reason : 'The request is not a patrol.' }
  }
  if (run.state === 'finished' || run.state === 'failed' || run.state === 'stopped' || run.state === 'orphaned') {
    return { kind: 'failed', summary: run.outcome.failureSummary ?? `The compiler run ${run.state} with no result.` }
  }
  return { kind: 'waiting', state: run.state }
}

/**
 * `hash` with the compile run to follow set (`?compile=<run id>`) or removed (null). The run lives in the query, so a
 * reload or a phone switching apps comes back to the same confirmation, and an open patrol stays open beside it.
 */
export function hashWithCompile(hash: string, run: string | null): string {
  const [path, search = ''] = (hash.replace(/^#/, '') || '/monitors').split('?', 2)
  const query = new URLSearchParams(search)
  if (run === null) query.delete('compile')
  else query.set('compile', run)
  return `#${path}${query.size > 0 ? `?${query}` : ''}`
}

/** The request a change-by-text sends: the patrol's key first, so the compiler stores a version of that patrol. */
export const changeRequest = (patrol: string, text: string) => `Change patrol ${patrol}: ${text.trim()}`

/**
 * A patrol's state on its card: armed, armed with a newer version to read, or not armed (paused, or a version an
 * agent stored, from the compiler or a session, that no person armed yet).
 */
export function patrolState(p: Pick<PatrolMonitorJson, 'armedVersion' | 'pending'>): {
  tone: Tone
  label: string
} {
  if (p.armedVersion === null) return { tone: 'idle', label: 'not armed' }
  if (p.pending) return { tone: 'warn', label: 'new version to confirm' }
  return { tone: 'ok', label: 'armed' }
}

export function cadenceText(cadence: PatrolDocumentJson['cadence']): string {
  if (cadence.daily_at !== undefined) return `daily at ${cadence.daily_at}`
  const s = cadence.every_s ?? 0
  return s % 3600 === 0 ? `every ${s / 3600} h` : s % 60 === 0 ? `every ${s / 60} min` : `every ${s} s`
}

export const spendText = (usd: number | null) => (usd === null ? 'no spend' : `$${usd.toFixed(2)}`)

/** Any JSON value as one line: arrays joined, objects as `key: value`. */
export function valueText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(valueText).join(', ')
  if (typeof value === 'object') {
    return Object.entries(value)
      .map(([k, v]) => `${k}: ${valueText(v)}`)
      .join('; ')
  }
  return String(value)
}

type PatrolFlows = PatrolReviewJson['flows']
type FlowVersion = PatrolFlows['sweep']

const flowText = (f: FlowVersion) =>
  f.version === null ? `${f.flow} (no such flow)` : `${f.flow} version ${f.version}`

/**
 * What arming sends with the version and sha: the sweep and act flow versions the sheet showed (P4-T22 round 2: the
 * arm pins them, DR330 when either is no longer the latest). Null when a flow is missing, so nothing can be armed.
 */
export function armFlows(flows: PatrolFlows): { flowVersion: number; actFlowVersion?: number } | null {
  if (flows.sweep.version === null || (flows.act !== null && flows.act.version === null)) return null
  return { flowVersion: flows.sweep.version, ...(flows.act ? { actFlowVersion: flows.act.version as number } : {}) }
}

/**
 * True when the armed patrol is pinned to other flow versions than the latest ones: its sweeps and act runs are
 * refused (DR330) until a person reads the new versions and arms again.
 */
export function flowsChanged(review: Pick<PatrolReviewJson, 'flows' | 'armedFlows'>): boolean {
  const pinned = review.armedFlows
  if (pinned === null) return false
  const same = (a: FlowVersion | null, b: FlowVersion | null) =>
    a === null || b === null ? a === b : a.flow === b.flow && a.version === b.version
  return !same(pinned.sweep, review.flows.sweep) || !same(pinned.act, review.flows.act)
}

export type SheetRow = { key: string; label: string; value: string; mono?: boolean }

// The document fields the rows below lay out; any other one gets a generic row.
const DOCUMENT_FIELDS = new Set([
  'key',
  'title',
  'flow',
  'scope',
  'source',
  'cadence',
  'level',
  'act',
  'holds',
  'lift',
  'budget',
])

/**
 * The confirmation's rows for one version: every field that drives a run, with the defaults the server resolved, then
 * any document field this screen does not know yet.
 */
export function sheetRows(review: PatrolReviewJson): SheetRow[] {
  const doc = review.document
  const rows: SheetRow[] = [
    { key: 'patrol', label: 'Patrol', value: `${doc.key} · ${doc.title}` },
    { key: 'version', label: 'Version', value: `v${review.version}` },
    { key: 'sha', label: 'Document sha', value: review.sha, mono: true },
    { key: 'source', label: 'Source', value: valueText(doc.source) },
    { key: 'cadence', label: 'Cadence', value: cadenceText(doc.cadence) },
    { key: 'level', label: 'Level', value: `${doc.level}: ${LEVEL_TEXT[doc.level] ?? ''}` },
    { key: 'flow', label: 'Sweep flow', value: flowText(review.flows.sweep), mono: true },
  ]
  for (const [name, value] of Object.entries(doc.scope ?? {})) {
    rows.push({ key: `scope.${name}`, label: `Scope ${name.replace(/_/g, ' ')}`, value: valueText(value) })
  }
  rows.push({
    key: 'act',
    label: 'Act flow',
    value: review.flows.act ? flowText(review.flows.act) : 'none',
    mono: review.flows.act !== null,
  })
  for (const [name, value] of Object.entries(doc.act?.input ?? {})) {
    rows.push({ key: `act.input.${name}`, label: `Act input ${name}`, value, mono: true })
  }
  for (const [name, value] of Object.entries((doc.act ?? {}) as Record<string, unknown>)) {
    if (name !== 'flow' && name !== 'input')
      rows.push({ key: `act.${name}`, label: `Act ${name}`, value: valueText(value) })
  }
  rows.push({
    key: 'held',
    label: 'Held classes',
    value: review.resolved.heldClasses.length > 0 ? review.resolved.heldClasses.join(', ') : 'none',
  })
  for (const [name, globs] of Object.entries(doc.holds ?? {})) {
    rows.push({ key: `holds.${name}`, label: `Holds ${name}`, value: globs.join(', '), mono: true })
  }
  if (doc.lift && doc.lift.length > 0) rows.push({ key: 'lift', label: 'Lifted', value: doc.lift.join(', ') })
  const { maxFindings, maxDispatchesPerDay } = review.resolved.budget
  rows.push({
    key: 'budget',
    label: 'Budget',
    value: `${maxFindings} new findings per sweep · ${maxDispatchesPerDay} dispatches a day`,
  })
  for (const [name, value] of Object.entries((doc.budget ?? {}) as Record<string, unknown>)) {
    if (name !== 'max_findings' && name !== 'max_dispatches_per_day') {
      rows.push({ key: `budget.${name}`, label: `Budget ${name.replace(/_/g, ' ')}`, value: valueText(value) })
    }
  }
  for (const [name, value] of Object.entries(doc as Record<string, unknown>)) {
    if (DOCUMENT_FIELDS.has(name)) continue
    rows.push({ key: `doc.${name}`, label: name, value: valueText(value), mono: true })
  }
  const pinned = review.armedFlows
  if (pinned !== null && flowsChanged(review)) {
    rows.push({
      key: 'armedFlows',
      label: 'Pinned while armed',
      value: [flowText(pinned.sweep), ...(pinned.act ? [flowText(pinned.act)] : [])].join(' · '),
      mono: true,
    })
  }
  return rows
}

// The view fields the screen lays out elsewhere (sheet, history, findings, sweeps); any other one is listed with the
// sheet, so a field the server adds to `patrol show` (pinned flow versions) shows before anyone arms.
const VIEW_FIELDS = new Set([
  'key',
  'version',
  'sha',
  'created',
  'request',
  'createdAt',
  'document',
  'armedVersion',
  'armedAt',
  'versions',
  'task',
  'schedule',
  'sweeps',
  'findings',
  'resolved',
  'flows',
  'armedFlows',
])

export function extraViewRows(review: PatrolReviewJson): SheetRow[] {
  return Object.entries(review as Record<string, unknown>)
    .filter(([name]) => !VIEW_FIELDS.has(name))
    .map(([name, value]) => ({ key: `view.${name}`, label: name, value: valueText(value), mono: true }))
}

/** One sweep's counts as the patrol node recorded them (patrols/sweep.ts): arrays count their items. */
export function sweepCounts(data: Record<string, unknown>): string {
  const count = (name: string) => {
    const v = data[name]
    return Array.isArray(v) ? v.length : typeof v === 'number' ? v : 0
  }
  const parts = (['found', 'opened', 'seen', 'dispatched', 'held', 'waiting', 'failed', 'deferred'] as const)
    .map((name) => [name, count(name)] as const)
    .filter(([, n]) => n > 0)
    .map(([name, n]) => `${n} ${name}`)
  return parts.join(' · ') || 'nothing found'
}
