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

/**
 * A session's name on its card: the member's own name for it (`names`, pref `sessions.names`), else the task it was
 * opened for, else its job type and directory.
 */
export const sessionTitle = (s: SessionJson, names: SessionNames = {}) =>
  names[s.id] ?? s.task ?? `${s.jobType} · ${cwdTail(s.cwd)}`

// --- The member's arrangement of the list (P5-T30, cx-env Terminais): names, order, sections and dismissed tabs. ---
// Kept as member prefs (P5-T11), so they follow the member to every device; the server's sessions stay as they are.

/** Pref `sessions.names`: session id -> the name the member gave it. */
export type SessionNames = Record<string, string>

/**
 * A member's section of the list. A routine section is a saved set of sessions the member opens again together each
 * day ("Open routine" starts a fresh session with each one's inputs, POST /sessions/:id/again).
 */
export type SessionSection = { id: string; name: string; sessions: string[]; routine?: boolean; autoOpen?: boolean }

/** Pref `sessions.layout`: card order (top-level ids), sections, and ended sessions dismissed from the list. */
export type SessionLayout = { order: string[]; sections: SessionSection[]; dismissed: string[] }

export const EMPTY_LAYOUT: SessionLayout = { order: [], sections: [], dismissed: [] }

type Row = { session: SessionJson; child: boolean }

/** The rows of one group: a parent with its children right under it, as sessionRows nests them. */
export type SessionGroup = { section: SessionSection | null; rows: Row[] }

/**
 * `rows` (sessionRows' output) split into the member's sections, then the unsectioned rest. A parent carries its
 * children; dismissed parents leave the list with them. In each group, sessions the member has placed keep that order
 * and new ones come first, newest first as the server lists them, so a fresh session is never buried at the bottom.
 * A routine section stays listed when its sessions are filtered out, so it can still be opened.
 */
export function groupSessions(rows: Row[], layout: SessionLayout): SessionGroup[] {
  const dismissed = new Set(layout.dismissed)
  const blocks: Row[][] = []
  for (const row of rows) {
    if (!row.child) blocks.push([row])
    else blocks.at(-1)?.push(row)
  }
  const kept = blocks.filter((b) => !dismissed.has(b[0].session.id))
  const rank = new Map(layout.order.map((id, i) => [id, i]))
  const ordered = (list: Row[][]) =>
    [...list].sort((a, b) => (rank.get(a[0].session.id) ?? -1) - (rank.get(b[0].session.id) ?? -1))
  const sectionOf = new Map<string, string>()
  for (const section of layout.sections) for (const id of section.sessions) sectionOf.set(id, section.id)
  const groups: SessionGroup[] = layout.sections.map((section) => ({
    section,
    rows: ordered(kept.filter((b) => sectionOf.get(b[0].session.id) === section.id)).flat(),
  }))
  const rest = ordered(kept.filter((b) => !sectionOf.has(b[0].session.id))).flat()
  return [
    ...groups.filter((g) => g.rows.length > 0 || g.section?.routine),
    ...(rest.length > 0 ? [{ section: null, rows: rest }] : []),
  ]
}

/**
 * The layout after the member dragged group `sectionId`'s top-level sessions into order `ids`: those ids take the
 * places they held in the full order, so the other groups' order is left as it was.
 */
export function reorderLayout(layout: SessionLayout, ids: string[]): SessionLayout {
  const moved = new Set(ids)
  const order = layout.order.filter((id) => !moved.has(id))
  const first = layout.order.findIndex((id) => moved.has(id))
  order.splice(first < 0 ? 0 : Math.min(first, order.length), 0, ...ids)
  return { ...layout, order }
}

/** Session `id` moved into section `to` (null: out of every section). */
export function moveToSection(layout: SessionLayout, id: string, to: string | null): SessionLayout {
  return {
    ...layout,
    sections: layout.sections.map((s) => ({
      ...s,
      sessions: s.id === to ? [...s.sessions.filter((x) => x !== id), id] : s.sessions.filter((x) => x !== id),
    })),
  }
}

/**
 * The layout with each session of `replaced` (old id -> the fresh session opened in its place) taking the old one's
 * place in its section and in the card order. A routine section keeps its size and position: its sessions are the
 * routine, so adding the new ones beside the old would double it at every opening.
 */
export function replaceSessions(layout: SessionLayout, replaced: ReadonlyMap<string, string>): SessionLayout {
  const swap = (ids: string[]) => ids.map((id) => replaced.get(id) ?? id)
  return {
    ...layout,
    order: swap(layout.order),
    sections: layout.sections.map((s) => ({ ...s, sessions: swap(s.sessions) })),
  }
}

/** The names with session `id` renamed to `name`; a blank name goes back to the default title. */
export function renamed(names: SessionNames, id: string, name: string): SessionNames {
  const next = { ...names }
  const trimmed = name.trim()
  if (trimmed === '') delete next[id]
  else next[id] = trimmed.slice(0, 120)
  return next
}

/**
 * The text the composer adds for an attached file: its name and the command the agent runs on its machine to get it
 * (`devrounds session file`, sessions/attachments.ts), because the file is stored on the control plane.
 */
export const attachmentLine = (sessionId: string, file: { id: string; name: string }) =>
  `[attached file "${file.name}": run \`devrounds session file ${sessionId} ${file.id}\` to get it]`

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
