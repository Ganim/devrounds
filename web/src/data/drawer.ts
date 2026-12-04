import {
  type DevToolsMessage,
  type DrawerViewport,
  endpoints,
  type StreamStats,
  type ViewerMessage,
} from './contract.ts'
import { urlOf } from './http.ts'
import { closeReason } from './terminal.ts'

// The browser drawer's socket (P5-T22; engines/browser/drawer-protocol.ts is the wire, api/browser-routes.ts the
// route). The control plane relays a person's own browser on a machine's hub:
//   server -> page  text `{"t":"opened",machine}` first; `{"t":"state",url,title,loading}` when the page moves;
//                   `{"t":"login",name,filled}` after a login was applied (field names, never values);
//                   `{"t":"error",code,text,hint}` for a refused action; `{"t":"stats",...}` once a second and
//                   `{"t":"dt",k,...}` DevTools rows (P5-T39); binary = one picture,
//                   `[format u8][seq u32][width u16][height u16][jpeg|png]`, width and height in CSS px of the page.
//   page -> server  ViewerMessage JSON; `ack` after a picture is painted, so the hub sends the next one.
// A refusal closes the socket with 4000 + the code's number (4358 no hub, 4359 too many drawers, 4453 not a human);
// 1000 means another tab of the same person took the browser over. As for a terminal, the session cookie and the
// Origin go on the upgrade and the server takes a cookie attach only from the web view's own origin (DR402).

const HEADER_BYTES = 9

export type DrawerPicture = { seq: number; width: number; height: number; image: Blob }
export type DrawerState = { url: string; title: string; loading: boolean }
export type DrawerError = { code: string; text: string; hint: string }

/** The picture in a binary frame, or null for a frame too short to hold one. */
export function decodePicture(data: ArrayBuffer): DrawerPicture | null {
  if (data.byteLength <= HEADER_BYTES) return null
  const view = new DataView(data)
  // 1 JPEG (the moving picture), 3 PNG (the lossless still of a page at rest, P5-T39).
  const type = view.getUint8(0) === 3 ? 'image/png' : 'image/jpeg'
  return {
    seq: view.getUint32(1),
    width: view.getUint16(5),
    height: view.getUint16(7),
    image: new Blob([data.slice(HEADER_BYTES)], { type }),
  }
}

export type DrawerStats = Omit<StreamStats, 't'>

export type DrawerEvents = {
  opened(machine: string): void
  picture(picture: DrawerPicture): void
  state(state: DrawerState): void
  login(info: { name: string; filled: string[] }): void
  error(error: DrawerError): void
  /** Once a second while pictures flow: what the link carried and the quality in force. */
  stats?(stats: DrawerStats): void
  /** The page's console, network and elements while DevTools are on, redacted by the hub. */
  devtools?(message: DevToolsMessage): void
  // null when another tab took the browser over, else the DR code or `disconnected`.
  closed(reason: string | null): void
}

export type DrawerConnection = {
  send(message: ViewerMessage): void
  /** Closes the socket, silently; the hub stops the pictures and keeps the browser for the next visit. */
  detach(): void
}

/** Opens the drawer on `machine` at `viewport`, at `url` when given; `events` hear everything until it closes. */
export function openDrawer(
  machine: string,
  viewport: DrawerViewport,
  url: string | null,
  events: DrawerEvents,
): DrawerConnection {
  const query = new URLSearchParams({
    machine,
    width: `${viewport.width}`,
    height: `${viewport.height}`,
    mobile: `${viewport.mobile}`,
  })
  if (url) query.set('url', url)
  const address = new URL(urlOf(endpoints.browserDrawer, {}, query), location.href)
  address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new WebSocket(address)
  socket.binaryType = 'arraybuffer'

  socket.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
    if (typeof event.data !== 'string') {
      const picture = decodePicture(event.data)
      if (picture) events.picture(picture)
      return
    }
    const message = JSON.parse(event.data) as Record<string, unknown>
    if (message.t === 'opened') events.opened(String(message.machine ?? machine))
    else if (message.t === 'state') {
      events.state({ url: String(message.url ?? ''), title: String(message.title ?? ''), loading: !!message.loading })
    } else if (message.t === 'stats') {
      events.stats?.(message as unknown as DrawerStats)
    } else if (message.t === 'dt') {
      events.devtools?.(message as unknown as DevToolsMessage)
    } else if (message.t === 'login') {
      events.login({ name: String(message.name ?? ''), filled: (message.filled as string[] | undefined) ?? [] })
    } else if (message.t === 'error') {
      events.error({
        code: String(message.code ?? 'DR501'),
        text: String(message.text ?? ''),
        hint: String(message.hint ?? ''),
      })
    }
  }
  socket.onclose = (event) => events.closed(closeReason(event.code, event.reason))

  return {
    send(message) {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
    },
    detach() {
      socket.onmessage = null
      socket.onclose = null
      socket.close(1000, 'detached')
    },
  }
}
