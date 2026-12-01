import type { SessionDetailJson, SessionJobTypeJson, SessionJson } from '../../data/contract.ts'
import { rankMatches } from '../../lib/rank.ts'

// The sessions page's pure rules (P5-T16): how a session's state reads, how the list nests children under their
// parent, and what the composer's slash list offers for the text typed so far.

// The state words and the last report are shared with the work board's conversation (lib/sessions.ts).
export { lastReportText, stateOf } from '../../lib/sessions.ts'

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
