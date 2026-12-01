import type { SessionDetailJson, SessionJobTypeJson, SessionJson } from '../../data/contract.ts'
import { rankMatches } from '../../lib/rank.ts'
import type { Tone } from '../../lib/tones.ts'

// The sessions page's pure rules (P5-T16): how a session's state reads, how the list nests children under their
// parent, and what the composer's slash list offers for the text typed so far.

type State = SessionJson['state']

const STATE: Record<State, { tone: Tone; label: string }> = {
  working: { tone: 'info', label: 'working' },
  // Idle and ready for the next instruction: it needs someone, as cx-env's amber "aguardando".
  waiting_input: { tone: 'warn', label: 'waiting for input' },
  question: { tone: 'danger', label: 'question' },
  // Working with no hook since its run started (sessions/service.ts viewState): stuck before the agent came up.
  stalled: { tone: 'danger', label: 'stalled' },
  parked: { tone: 'idle', label: 'parked' },
  ended: { tone: 'neutral', label: 'ended' },
}

export const stateOf = (state: State) => STATE[state] ?? { tone: 'neutral' as Tone, label: state }

/** A session a member can still steer: not ended (a parked one resumes on its next instruction). */
export const isOpen = (s: SessionJson) => s.state !== 'ended'

/** The list filter, cx-env's all/active/offline: open sessions, ended ones, or every one. */
export type SessionFilter = 'open' | 'ended' | 'all'

/**
 * The sessions `filter` keeps, each child right under its parent (one level: children cannot have children, P4 design
 * §2.F 30), in the server's order, newest first. A child whose parent is filtered out stands alone.
 */
export function sessionRows(
  sessions: SessionJson[],
  filter: SessionFilter,
): { session: SessionJson; child: boolean }[] {
  const kept = sessions.filter((s) => filter === 'all' || (filter === 'open') === isOpen(s))
  const ids = new Set(kept.map((s) => s.id))
  const rows: { session: SessionJson; child: boolean }[] = []
  for (const s of kept) {
    if (s.parent !== null && ids.has(s.parent)) continue
    rows.push({ session: s, child: false })
    for (const c of kept) if (c.parent === s.id) rows.push({ session: c, child: true })
  }
  return rows
}

/** What the agent last said through its hooks, in words: the hook's message when it sent one. */
export function lastReportText(s: Pick<SessionJson, 'lastReport' | 'state'>): string | null {
  const report = s.lastReport as { event?: string; message?: string } | null
  if (report?.message) return report.message
  const EVENT: Record<string, string> = {
    start: 'agent started',
    prompt: 'turn started',
    stop: 'turn ended',
    notification: 'notified',
  }
  return report?.event ? (EVENT[report.event] ?? report.event) : null
}

/** The last segment of a working directory, for a card title (`C:\work\api` -> `api`). */
export const cwdTail = (cwd: string) =>
  cwd
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .at(-1) || cwd

/** A session's name on its card: the task it was opened for, else its job type and directory. */
export const sessionTitle = (s: SessionJson) => s.task ?? `${s.jobType} · ${cwdTail(s.cwd)}`

/**
 * The slash list's filter for the composer's `text`: what follows a leading `/` while it is still one word, else null
 * (no list). Once a space follows the command name, the person is typing its arguments.
 */
export function slashQuery(text: string): string | null {
  const found = /^\/(\S*)$/.exec(text)
  return found ? found[1] : null
}

/** The commands matching `query`, names that start with it first, then those that contain it (lib/rank.ts). */
export const slashMatches = (commands: SessionJobTypeJson['commands'], query: string) =>
  rankMatches(commands, query, (c) => c.name)

/** The instruction that switches a running session to model `id`, or null when its runtime has no such command. */
export const modelInstruction = (jobType: SessionJobTypeJson | undefined, id: string): string | null =>
  jobType?.modelCommand ? `/${jobType.modelCommand} ${id}` : null

/**
 * The model the session last asked for: the newest `/model <id>` instruction sent to it, else its job type's model
 * (null: the runtime's default). Only what was sent; the agent switches when it runs the command.
 */
export function currentModel(detail: SessionDetailJson | null, jobType: SessionJobTypeJson | undefined): string | null {
  const prefix = jobType?.modelCommand ? `/${jobType.modelCommand} ` : null
  const sent = prefix ? detail?.instructions.find((i) => i.body.startsWith(prefix)) : undefined
  return sent ? sent.body.slice(prefix?.length ?? 0).trim() : (jobType?.model ?? null)
}
