import type { ReactNode } from 'react'
import { Time } from '../primitives/Time.tsx'
import { Bubble, Thread } from './Thread.tsx'

/** One instruction sent to an agent session, as GET /sessions/:id lists it (sessions/service.ts getSession). */
export type SessionInstruction = {
  id: string
  kind: string
  body: string
  by_run_id: string | null
  created_at: string
  delivered_at: string | null
  delivered_via: string | null
}

const VIA: Record<string, string> = { hook: 'delivered at the end of a turn', typed: 'typed', launch: 'sent at start' }

/**
 * An agent session's conversation (P5-T16 sessions page, P5-T28 board-task modal): what was sent to it, oldest
 * first, and what it last reported. The transcript stays on the machine (sessions keep the hook's message, never the
 * conversation), so the agent's side is its last report. `instructions` newest first, as the server lists them.
 */
export function SessionThread({
  instructions,
  report,
  label = 'Instructions',
  waitingActions,
}: {
  instructions: SessionInstruction[]
  /** The agent's last report in words, with its state (`waiting for input: turn ended`); null when none yet. */
  report: string | null
  label?: string
  /** Controls under an instruction still waiting (the sessions page's queue: cancel, merge, send now). */
  waitingActions?: (instruction: SessionInstruction) => ReactNode
}) {
  const sent = [...instructions].reverse()
  return (
    <Thread label={label} empty="Nothing sent to this session yet.">
      {sent.map((i) => (
        <Bubble
          key={i.id}
          from="me"
          pending={i.delivered_at === null}
          meta={
            <>
              {i.by_run_id ? 'parent session' : 'member'}
              {i.kind === 'answer' ? ' · answer' : ''} · <Time at={i.created_at} /> ·{' '}
              {i.delivered_via ? (VIA[i.delivered_via] ?? i.delivered_via) : 'waiting'}
            </>
          }
        >
          {i.body}
          {waitingActions && i.delivered_at === null ? (
            <div className="dr-bubble__actions">{waitingActions(i)}</div>
          ) : null}
        </Bubble>
      ))}
      {report ? <Bubble from="system">{report}</Bubble> : null}
    </Thread>
  )
}
