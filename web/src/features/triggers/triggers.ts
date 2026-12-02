import type { TriggerFireJson, TriggerJson } from '../../data/contract.ts'
import { when } from '../../lib/format.ts'
import type { Tone } from '../../lib/tones.ts'

// What the triggers page says about a trigger and its fires (engines/webhooks/triggers.ts). A fire is one match of an
// event, whatever came of it: only `started` started a flow run; `pending` waits for its debounce or for a live run of
// the flow to end, and the newest pending fire of a flow and subject supersedes the older ones.

const OUTCOME: Record<string, Tone> = {
  started: 'ok',
  running: 'info',
  pending: 'info',
  throttled: 'warn',
  failed: 'danger',
  no_task: 'idle',
  superseded: 'idle',
}

export const outcomeTone = (outcome: string): Tone => OUTCOME[outcome] ?? 'neutral'

const OUTCOME_LABEL: Record<string, string> = {
  no_task: 'no task',
  // History: before 0044 a fire that met a live run was recorded so; it now waits pending.
  running: 'met a live run',
}

export const outcomeLabel = (outcome: string): string => OUTCOME_LABEL[outcome] ?? outcome

/** A pending fire's state: due later (the debounce), or due and held by a live run of the flow for its subject. */
export function pendingText(fire: Pick<TriggerFireJson, 'outcome' | 'dueAt'>, now: number): string | null {
  if (fire.outcome !== 'pending' || fire.dueAt === null) return null
  return Date.parse(fire.dueAt) > now
    ? `starts ${when(fire.dueAt)} unless a newer event replaces it`
    : 'waits for the live run to end'
}

/** The events a trigger matches: provider, event, actions and field values (`github check_suite.completed`). */
export function matchText(t: Pick<TriggerJson, 'on'>): string {
  const actions = t.on.actions && t.on.actions.length > 0 ? `.${t.on.actions.join('|')}` : ''
  const where = Object.entries(t.on.where ?? {})
    .map(([name, value]) => `${name}=${Array.isArray(value) ? value.join('|') : value}`)
    .join(' ')
  return `${t.on.provider} ${t.on.event}${actions}${where ? ` where ${where}` : ''}`
}

/** The task a fire runs for, as `task` names it. */
export function taskText(task: string): string {
  if (task === 'linked') return "the pull request's task"
  if (task === 'finding') return "the pull request's task, else a new finding"
  return task
}

/** The list's status: paused, waiting fires, the last fire's failure, else active. */
export function triggerStatus(t: TriggerJson): { tone: Tone; live: boolean; label: string } {
  if (!t.enabled) return { tone: 'idle', live: false, label: 'paused' }
  if (t.pending > 0) return { tone: 'info', live: true, label: `${t.pending} pending` }
  if (t.lastFire?.outcome === 'failed') return { tone: 'danger', live: false, label: 'last fire failed' }
  return { tone: 'ok', live: false, label: 'active' }
}

// Flow run states as the pull requests view shows them (features/pulls); a feature never imports another.
const FLOW_RUN: Record<string, Tone> = { running: 'info', done: 'ok', parked: 'warn', cancelled: 'idle' }

export const flowRunTone = (state: string): Tone => FLOW_RUN[state] ?? 'neutral'

export const flowHref = (flow: string, run?: string): string => {
  const query = new URLSearchParams({ flow })
  if (run) {
    query.set('mode', 'observe')
    query.set('run', run)
  }
  return `#/flows?${query}`
}

export const STATES = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'paused', label: 'Paused' },
] as const

/** Whether `t` passes the list filters: state, `provider event` and free text over key, flow and fields. */
export function matchesFilters(t: TriggerJson, state: string, event: string, q: string): boolean {
  if (state === 'active' && !t.enabled) return false
  if (state === 'paused' && t.enabled) return false
  if (event !== '' && eventOf(t) !== event) return false
  const term = q.trim().toLowerCase()
  return term === '' || [t.key, t.flow, t.task, matchText(t)].some((value) => value.toLowerCase().includes(term))
}

export const eventOf = (t: Pick<TriggerJson, 'on'>): string => `${t.on.provider} ${t.on.event}`
