import { endpoints } from './contract.ts'
import { urlOf } from './http.ts'

// A session's terminal (P4-T08 relay; api/session-routes.ts GET /sessions/:id/pty). The control plane relays the
// run's pseudo console from the executor's pty-host, already redacted with the run's secrets, so this file only speaks
// the socket's protocol:
//   server -> page  text `{"type":"attached",run,canWrite}` first; `{"type":"reset"}` before a snapshot (the screen
//                   starts over); `{"type":"error","code":"DR456"}` once when input is refused; binary = output bytes.
//   page -> server  binary = keystrokes and pastes; text `{"type":"resize",cols,rows}`.
// A refusal closes the socket with 4000 + the code's number and the code as the reason (4201 DR201, 4355 DR355);
// 1000 means the run ended. The browser sends the session cookie and its Origin on the upgrade, and the server takes
// a cookie attach only from the web view's own origin (DR402), so no write header is needed here.

export type TerminalSize = { cols: number; rows: number }

// What the server accepts (session-routes.ts querystring and parseControl); a size outside is ignored there.
const LIMITS = { cols: [20, 1000], rows: [5, 500] } as const
// The server drops an input frame above 64 KiB; a long paste goes in pieces below it.
const INPUT_CHUNK = 32 * 1024

export function clampSize({ cols, rows }: TerminalSize): TerminalSize {
  const clamp = (n: number, [min, max]: readonly [number, number]) => Math.min(max, Math.max(min, Math.floor(n)))
  return { cols: clamp(cols, LIMITS.cols), rows: clamp(rows, LIMITS.rows) }
}

/**
 * Why a terminal socket closed: null when the run ended, the server's DR code for a refusal,
 * or `disconnected` when the connection dropped (also an upgrade refused before the route ran, such as DR401: the
 * browser does not expose the status of a failed upgrade).
 */
export function closeReason(code: number, reason: string): string | null {
  if (code === 1000) return null
  if (code >= 4000 && code < 5000)
    return /^DR\d{3}$/.test(reason) ? reason : `DR${String(code - 4000).padStart(3, '0')}`
  return 'disconnected'
}

export type TerminalEvents = {
  attached(info: { run: string; canWrite: boolean }): void
  reset(): void
  output(data: Uint8Array): void
  refused(code: string): void
  closed(reason: string | null): void
}

export type TerminalConnection = {
  type(data: Uint8Array): void
  resize(size: TerminalSize): void
  /** Closes the socket, silently; the server detaches this viewer and closes the relay once nobody watches. */
  detach(): void
}

/** Attaches to session `sessionId`'s terminal at `size`; `events` hear everything until it closes. */
export function attachTerminal(sessionId: string, size: TerminalSize, events: TerminalEvents): TerminalConnection {
  const { cols, rows } = clampSize(size)
  const path = urlOf(endpoints.sessionPty, { id: sessionId }, new URLSearchParams({ cols: `${cols}`, rows: `${rows}` }))
  const url = new URL(path, location.href)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(url)
  socket.binaryType = 'arraybuffer'

  socket.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
    if (typeof event.data !== 'string') {
      events.output(new Uint8Array(event.data))
      return
    }
    const message = JSON.parse(event.data) as { type: string; run?: string; canWrite?: boolean; code?: string }
    if (message.type === 'attached') events.attached({ run: message.run ?? '', canWrite: message.canWrite === true })
    else if (message.type === 'reset') events.reset()
    else if (message.type === 'error') events.refused(message.code ?? 'DR501')
  }
  socket.onclose = (event) => events.closed(closeReason(event.code, event.reason))

  const open = () => socket.readyState === WebSocket.OPEN
  return {
    type(data) {
      if (!open()) return
      for (let at = 0; at < data.length; at += INPUT_CHUNK) socket.send(data.subarray(at, at + INPUT_CHUNK))
    },
    resize(next) {
      if (open()) socket.send(JSON.stringify({ type: 'resize', ...clampSize(next) }))
    },
    detach() {
      // The caller is gone (an unmounted panel): nothing is reported after this.
      socket.onmessage = null
      socket.onclose = null
      socket.close(1000, 'detached')
    },
  }
}
