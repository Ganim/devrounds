import type { DrawerHost } from '../engines/browser/drawer-host.ts'

// The hub's socket to the control plane for the browser drawer (api/browser-routes.ts GET /api/hub/browser/drawer),
// authenticated with this hub run's own token. The hub opens it, not the control plane: the machine may sit behind a
// NAT and the control plane cannot reach it, as with the executor's own session. It stays open while the hub runs; an
// idle one costs a socket and a ping, nothing in the browser. A refused or dropped socket is retried with a backoff,
// so a control plane that restarts, or one from before the drawer (DR202 at the upgrade), costs a try every
// MAX_RETRY_MS at most.

const FIRST_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000

export type DrawerChannel = { close(): void }

// Node's WebSocket (undici) takes request headers, so the token never goes into the URL; the DOM typing that the
// default lib brings in does not know that second argument.
const NodeWebSocket = WebSocket as unknown as new (url: URL, init: { headers: Record<string, string> }) => WebSocket

export function connectDrawerChannel(controlPlane: string, token: string, host: DrawerHost): DrawerChannel {
  const url = new URL(`${controlPlane.replace(/\/+$/, '')}/api/hub/browser/drawer`)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  let closed = false
  let retryMs = FIRST_RETRY_MS
  let socket: WebSocket | null = null
  let timer: NodeJS.Timeout | null = null

  const connect = () => {
    timer = null
    if (closed) return
    const ws = new NodeWebSocket(url, { headers: { authorization: `Bearer ${token}` } })
    ws.binaryType = 'arraybuffer'
    socket = ws
    ws.onopen = () => {
      retryMs = FIRST_RETRY_MS
      host.attach((data) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(data)
      })
    }
    ws.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
      const binary = typeof event.data !== 'string'
      host.message(binary ? Buffer.from(event.data as ArrayBuffer) : Buffer.from(event.data as string), binary)
    }
    ws.onerror = () => undefined
    ws.onclose = () => {
      if (socket !== ws) return
      socket = null
      host.detach()
      if (closed) return
      timer = setTimeout(connect, retryMs)
      timer.unref()
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS)
    }
  }
  connect()

  return {
    close() {
      closed = true
      if (timer) clearTimeout(timer)
      socket?.close(1000, 'hub stopping')
    },
  }
}
