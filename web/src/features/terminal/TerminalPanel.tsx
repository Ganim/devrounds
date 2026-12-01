import { lazy, Suspense, useState } from 'react'
import type { Tone } from '../../lib/tones.ts'
import { Badge, Button, Spinner, Text } from '../../ui/index.ts'
import '@xterm/xterm/css/xterm.css'
import './TerminalPanel.css'

// A session's terminal in the browser (P5-T17): the run's hidden console as its pty-host holds it, live, through the
// control plane's relay (data/terminal.ts). Any member of the tenant watches; a human member also types and resizes;
// leaving the panel detaches. Mounted by the route table (`#/terminal/<session>`), so a sessions or run screen links
// to it instead of importing it.

export type TerminalStatus =
  | { kind: 'connecting' }
  | { kind: 'attached'; run: string; canWrite: boolean }
  // reason: null when the run ended, else a DR code of the attach route or `disconnected`.
  | { kind: 'closed'; reason: string | null }

// xterm.js is most of the weight and only this panel uses it, so it loads on first open (P5 design §3 call 13).
const TerminalScreen = lazy(() => import('./TerminalScreen.tsx'))

// The closes the attach route answers (api/session-routes.ts), said for this panel; docs/errors.md has the full words.
const CLOSED: Record<string, string> = {
  DR201: 'No such session in this project.',
  DR355: 'The session has no live terminal: it is parked or ended, or its machine is offline.',
  DR402: "Refused: this page is not on the web view's own address.",
  DR559: "The run's terminal host failed; read the run's log.",
  disconnected: 'The connection dropped.',
}

function shown(status: TerminalStatus): { tone: Tone; label: string; note: string | null } {
  if (status.kind === 'connecting') return { tone: 'neutral', label: 'connecting', note: null }
  if (status.kind === 'attached') {
    return status.canWrite
      ? { tone: 'ok', label: 'live', note: null }
      : { tone: 'warn', label: 'read-only', note: 'Only a human member types into a session.' }
  }
  if (status.reason === null) return { tone: 'idle', label: 'ended', note: 'The run ended.' }
  return { tone: 'danger', label: status.reason, note: CLOSED[status.reason] ?? 'The terminal closed.' }
}

/**
 * Session `sessionId`'s terminal, attached while mounted. `onDetach` gets the session's run once known, so the caller
 * can go back to it; unmounting detaches as well.
 */
export function TerminalPanel({ sessionId, onDetach }: { sessionId: string; onDetach: (run: string | null) => void }) {
  const [status, setStatus] = useState<TerminalStatus>({ kind: 'connecting' })
  const [run, setRun] = useState<string | null>(null)
  // A new key mounts a new screen: a reconnect is a fresh attach, starting from the host's snapshot.
  const [attempt, setAttempt] = useState(0)
  const onStatus = (next: TerminalStatus) => {
    setStatus(next)
    if (next.kind === 'attached') setRun(next.run)
  }
  const { tone, label, note } = shown(status)
  return (
    <div className="term-panel">
      <div className="term-panel__bar">
        <Badge tone={tone} dot>
          {label}
        </Badge>
        {note ? (
          <Text as="span" muted small>
            {note}
          </Text>
        ) : null}
        <div className="term-panel__actions">
          {status.kind === 'closed' ? (
            <Button size="sm" icon="rotate-cw" onClick={() => setAttempt((n) => n + 1)}>
              Reconnect
            </Button>
          ) : null}
          <Button size="sm" variant="ghost" icon="log-out" onClick={() => onDetach(run)}>
            Detach
          </Button>
        </div>
      </div>
      <div className="term-panel__screen">
        <Suspense fallback={<Spinner label="Loading the terminal..." showLabel />}>
          <TerminalScreen key={attempt} sessionId={sessionId} onStatus={onStatus} />
        </Suspense>
      </div>
    </div>
  )
}
