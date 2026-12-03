import type { SessionJson } from '../../data/contract.ts'
import { ago, baseName, money, pct, plural } from '../../ui/v2/format.ts'
import { lastReportText } from './sessions.ts'

// How a DevRounds session reads on the cx-env V2 Terminais grid (page-v2.html @7d69dd2 `taskState`, `taskTitle`,
// `cardOf`): the panel's words and dot colors, from the session's state, its last hook report and its children.

/** The V2 state class: `ok` running (green dot), `warn` waiting on the person (blue glow), `info` idle. */
export type V2Tone = '' | 'ok' | 'warn' | 'info'

/** Pref `sessions.seen`: session id -> the `stateAt` of the answer the member already opened (cx-env seenAnswers). */
export type SeenAnswers = Record<string, string>

/** A child session still running: the panel's "subagentes em segundo plano". */
const runningChild = (s: SessionJson) => s.state === 'working' || s.state === 'stalled'

/** What still works after the turn ended: the runtime's own subagents (P5-T47 telemetry) and child sessions. */
export const v2Agents = (s: SessionJson, children: SessionJson[]) =>
  (s.subagents?.running ?? 0) + children.filter(runningChild).length

/**
 * The card's state word and class, as cx-env's taskState: Offline once ended; running while the agent works (a stalled
 * one still is, its panel offers the unstick); "Em segundo plano" while only its subagents run; "Aguardando" when it
 * asks a question, or its turn ended with an answer the member has not opened yet; otherwise "Ociosa".
 */
export function v2State(s: SessionJson, children: SessionJson[], seen: SeenAnswers): [string, V2Tone] {
  if (s.state === 'ended') return ['Offline', '']
  if (s.state === 'working' || s.state === 'stalled') return ['Rodando', 'ok']
  const agents = v2Agents(s, children)
  if (agents > 0) return [`Em segundo plano · ${plural(agents, 'subagente', 'subagentes')}`, 'ok']
  if (s.state === 'question' || unseenAnswer(s, seen)) return ['Aguardando', 'warn']
  return ['Ociosa', 'info']
}

/** Its turn ended (Stop hook) after the member last opened it: the answer waits to be read. */
export function unseenAnswer(s: SessionJson, seen: SeenAnswers): boolean {
  const report = s.lastReport as { event?: string } | null
  return s.state === 'waiting_input' && report?.event === 'stop' && seen[s.id] !== s.stateAt
}

/** The card's title, as cx-env's taskTitle: the member's name for it, the task, then the folder and a short id. */
export const v2Title = (s: SessionJson, names: Record<string, string>) =>
  names[s.id] ?? s.task ?? `${baseName(s.cwd) || 'sessão'} · ${s.id.slice(0, 8)}`

/**
 * The footer's meta line, as cx-env's `parts`: the folder when the grid mixes several, how full the context is, what it
 * spent, and when an ended one was last seen ("–" with nothing to say).
 */
export function v2Footer(s: SessionJson, multiFolder = false): string {
  const parts = [
    multiFolder ? baseName(s.cwd) : null,
    s.context ? `ctx ${pct(s.context.percent)}` : null,
    s.costUsd !== null ? money(s.costUsd) : null,
    s.state === 'ended' ? `visto ${ago(s.endedAt ?? s.stateAt)}` : null,
  ]
  return parts.filter(Boolean).join(' · ') || s.taskTitle || '–'
}

/** The task's criteria done, in percent, for the card's edge bar; null without a task. */
export const v2Progress = (s: SessionJson) =>
  s.progress && s.progress.total > 0 ? (s.progress.done / s.progress.total) * 100 : null

/** What the agent last said through its hooks, when it said something (a bare event is not a message). */
export const v2Said = (s: SessionJson) =>
  (s.lastReport as { message?: string } | null)?.message ? lastReportText(s) : null

/**
 * The card's line over the answer (cx-env terminalPreview): `você: <last prompt>`, or `aviso: <summary>` when the
 * prompt was a background task's notice, never its raw XML. Null before the first stored prompt.
 */
export function v2Asked(s: SessionJson): string | null {
  const asked = s.lastExchange?.prompt
  if (!asked) return null
  if (!asked.startsWith('<task-notification>')) return `você: ${asked}`
  const summary = /<summary>([\s\S]*?)(?:<\/summary>|$)/.exec(asked)?.[1] ?? 'tarefa em segundo plano'
  return `aviso: ${summary.replace(/&amp;/g, '&').trim()}`
}

/** The answer under it: the stored turn's, or the hooks' last message for a session from before turns were kept. */
export const v2Answer = (s: SessionJson) => s.lastExchange?.answer ?? (s.lastExchange?.prompt ? null : v2Said(s))

/** Top-level sessions in the member's order: placed ones keep it, new ones first, newest first (P5-T30). */
export function v2Ordered(sessions: SessionJson[], order: string[]): SessionJson[] {
  const rank = new Map(order.map((id, i) => [id, i]))
  return sessions
    .map((s, i) => ({ s, i }))
    .sort((a, b) => (rank.get(a.s.id) ?? -1) - (rank.get(b.s.id) ?? -1) || a.i - b.i)
    .map(({ s }) => s)
}
