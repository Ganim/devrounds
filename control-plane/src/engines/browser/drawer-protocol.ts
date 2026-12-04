import { type Static, type TProperties, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { ERROR_CODES } from '../../errors/codes.ts'
import { MAX_EXPRESSION_LENGTH, MAX_NODES } from './devtools.ts'
import { STREAM_MODES } from './stream-tuning.ts'

// The browser drawer's wire (P5-T22; P4 design §3.D "Screencast for the P5 drawer"): a person's own browser on a
// machine, streamed to the web view and driven from it. Two sockets meet in the control plane (drawer.ts):
// - viewer <-> control plane, GET /api/projects/:key/browser/drawer: text frames are the JSON messages below; binary
//   frames go one way, control plane -> viewer, each one picture (cx-env's v2 framing, browser-screencast.ts).
// - hub <-> control plane, GET /api/hub/browser/drawer, opened by the machine's hub with its own run's token: the same
//   messages with the drawer session `s` added, and binary frames prefixed with that session's 16 bytes, so one socket
//   carries every drawer of the machine.

/** A picture: `[format u8][seq u32][width u16][height u16][image]`, width and height in CSS px of the page's viewport. */
export const FRAME_HEADER_BYTES = 9
export const FRAME_FORMAT_JPEG = 1
/** The lossless still of a page at rest (P5-T39, drawer-stream.ts); a still too big for PNG goes as JPEG. */
export const FRAME_FORMAT_PNG = 3
/** A drawer session id (a uuid) as the 16 bytes in front of a hub's binary frame. */
export const SESSION_BYTES = 16

export function encodeFrame(
  seq: number,
  width: number,
  height: number,
  image: Buffer,
  format: number = FRAME_FORMAT_JPEG,
): Buffer {
  const header = Buffer.alloc(FRAME_HEADER_BYTES)
  header[0] = format
  header.writeUInt32BE(seq >>> 0, 1)
  header.writeUInt16BE(Math.min(65535, Math.max(0, Math.round(width))), 5)
  header.writeUInt16BE(Math.min(65535, Math.max(0, Math.round(height))), 7)
  return Buffer.concat([header, image])
}

export const sessionBytes = (session: string): Buffer => Buffer.from(session.replaceAll('-', ''), 'hex')

export function sessionOf(bytes: Buffer): string | null {
  if (bytes.length < SESSION_BYTES) return null
  const hex = bytes.subarray(0, SESSION_BYTES).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

// The window sizes a drawer may ask for: from a small phone to a wide desktop, in CSS px (cx-env's custom size goes
// to 3840×2160).
export const VIEWPORT_LIMITS = { min: 240, max: 3840 } as const
const Side = Type.Integer({ minimum: VIEWPORT_LIMITS.min, maximum: VIEWPORT_LIMITS.max })
export const USER_AGENT_KINDS = ['iphone', 'android'] as const
export const DrawerViewport = Type.Object(
  {
    width: Side,
    height: Side,
    mobile: Type.Boolean(),
    // The pixel ratio the page renders at (P5-T39): the still of a page at rest honours it, so text reads as sharp as
    // the viewer's screen; the moving picture stays in CSS px. 1 when absent.
    dpr: Type.Optional(Type.Number({ minimum: 1, maximum: 3 })),
    // A phone's user agent for the phone presets, so a site lays out as it would there.
    userAgent: Type.Optional(Type.Union([...USER_AGENT_KINDS.map((k) => Type.Literal(k)), Type.Null()])),
  },
  { additionalProperties: false },
)
export type DrawerViewport = Static<typeof DrawerViewport>

// The viewer's quality choice (P5-T39, stream-tuning.ts MODES); the hub adapts inside it.
const Mode = Type.Union(STREAM_MODES.map((m) => Type.Literal(m)))

const Coordinate = Type.Number({ minimum: 0, maximum: VIEWPORT_LIMITS.max })
// CDP's modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8.
const Modifiers = Type.Optional(Type.Integer({ minimum: 0, maximum: 15 }))
const Delta = Type.Number({ minimum: -10_000, maximum: 10_000 })

/** What a viewer sends. Coordinates are CSS px of the page's viewport (the frame header's size), never of the screen. */
export const ViewerMessage = Type.Union([
  // The viewer painted picture `seq`: the hub sends the next one (drawer-host.ts FramePump).
  Type.Object({ t: Type.Literal('ack'), seq: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
  Type.Object(
    { t: Type.Literal('navigate'), url: Type.String({ minLength: 1, maxLength: 2048 }) },
    { additionalProperties: false },
  ),
  Type.Object(
    { t: Type.Union([Type.Literal('back'), Type.Literal('forward'), Type.Literal('reload')]) },
    { additionalProperties: false },
  ),
  Type.Object({ t: Type.Literal('viewport'), viewport: DrawerViewport }, { additionalProperties: false }),
  Type.Object(
    {
      t: Type.Literal('mouse'),
      kind: Type.Union([Type.Literal('down'), Type.Literal('up'), Type.Literal('move'), Type.Literal('wheel')]),
      x: Coordinate,
      y: Coordinate,
      button: Type.Optional(Type.Union([Type.Literal('left'), Type.Literal('middle'), Type.Literal('right')])),
      clicks: Type.Optional(Type.Integer({ minimum: 0, maximum: 3 })),
      dx: Type.Optional(Delta),
      dy: Type.Optional(Delta),
      modifiers: Modifiers,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      t: Type.Literal('key'),
      kind: Type.Union([Type.Literal('down'), Type.Literal('up')]),
      key: Type.String({ minLength: 1, maxLength: 32 }),
      code: Type.String({ maxLength: 32 }),
      modifiers: Modifiers,
    },
    { additionalProperties: false },
  ),
  // Text a phone keyboard or a paste typed, inserted as it is.
  Type.Object(
    { t: Type.Literal('text'), text: Type.String({ minLength: 1, maxLength: 4000 }) },
    { additionalProperties: false },
  ),
  // A hidden tab stops the pictures; nothing is drawn, so nothing is sent.
  Type.Object({ t: Type.Literal('visibility'), visible: Type.Boolean() }, { additionalProperties: false }),
  // Applies granted login `name` to the page shown; the control plane resolves it, the viewer never sees its value.
  Type.Object(
    { t: Type.Literal('login'), name: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' }) },
    { additionalProperties: false },
  ),
  // P5-T39: the quality the picture adapts inside; DevTools on or off (nothing is read from the page while off); one
  // expression run in the page; the element tree read once; one element outlined in the picture (null clears it).
  Type.Object({ t: Type.Literal('tune'), mode: Mode }, { additionalProperties: false }),
  Type.Object({ t: Type.Literal('devtools'), on: Type.Boolean() }, { additionalProperties: false }),
  Type.Object(
    { t: Type.Literal('dt_eval'), expression: Type.String({ minLength: 1, maxLength: MAX_EXPRESSION_LENGTH }) },
    { additionalProperties: false },
  ),
  Type.Object({ t: Type.Literal('dt_elements') }, { additionalProperties: false }),
  Type.Object(
    { t: Type.Literal('dt_highlight'), node: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]) },
    { additionalProperties: false },
  ),
])
export type ViewerMessage = Static<typeof ViewerMessage>

/** The viewer message in `text`, or null for anything else (a bad message is dropped, never relayed). */
export function parseViewerMessage(text: string): ViewerMessage | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  return Value.Check(ViewerMessage, value) ? value : null
}

const Session = Type.String({ pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' })
const Code = Type.String({ pattern: '^DR[0-9]{3}$' })
const Text = (max: number) => Type.String({ maxLength: max })
const Count = Type.Integer({ minimum: 0 })
const OrNull = <T extends Parameters<typeof Type.Union>[0][number]>(t: T) => Type.Union([t, Type.Null()])
const Headers = Type.Array(Type.Object({ name: Text(100), value: Text(1000) }, { additionalProperties: false }), {
  maxItems: 40,
})
const Dt = <K extends string, F extends TProperties>(k: K, fields: F) =>
  Type.Object({ t: Type.Literal('dt'), s: Session, k: Type.Literal(k), ...fields }, { additionalProperties: false })

// What the drawer's DevTools carry (devtools.ts DevToolsMessage), every string redacted by the hub.
const DevToolsMessage = Type.Union([
  Dt('console', { level: Text(16), text: Text(1000), at: Type.Number() }),
  Dt('error', { text: Text(1000), at: Type.Number() }),
  Dt('net', {
    id: Text(64),
    method: Text(16),
    url: Text(400),
    type: Text(32),
    status: OrNull(Type.Integer()),
    mime: Text(100),
    ms: OrNull(Type.Number({ minimum: 0 })),
    bytes: OrNull(Type.Number({ minimum: 0 })),
    failed: OrNull(Text(200)),
    requestHeaders: Headers,
    responseHeaders: Headers,
  }),
  Dt('eval', { ok: Type.Boolean(), text: Text(1000) }),
  Dt('elements', {
    nodes: Type.Array(
      Type.Object(
        {
          id: Count,
          depth: Count,
          kind: Type.Union([
            Type.Literal('element'),
            Type.Literal('text'),
            Type.Literal('comment'),
            Type.Literal('doctype'),
          ]),
          name: Text(64),
          attrs: Type.Array(Type.Object({ name: Text(64), value: Text(400) }, { additionalProperties: false }), {
            maxItems: 24,
          }),
          text: OrNull(Text(400)),
          children: Count,
        },
        { additionalProperties: false },
      ),
      { maxItems: MAX_NODES },
    ),
    truncated: Type.Boolean(),
  }),
  Dt('state', { on: Type.Boolean() }),
])

/** What the hub says about a drawer session; relayed to its viewer without `s`. */
export const HubMessage = Type.Union([
  // The page the drawer shows; its strings are redacted of every login the hub applied to it.
  Type.Object(
    {
      t: Type.Literal('state'),
      s: Session,
      url: Type.String({ maxLength: 16_384 }),
      title: Type.String({ maxLength: 4096 }),
      loading: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      t: Type.Literal('login'),
      s: Session,
      name: Type.String({ maxLength: 64 }),
      filled: Type.Array(Type.String({ maxLength: 64 }), { maxItems: 16 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { t: Type.Literal('error'), s: Session, code: Code, data: Type.Record(Type.String(), Type.Unknown()) },
    { additionalProperties: false },
  ),
  // The hub closed the session: its browser failed (`code`) or another tab of the same person took it over (null).
  Type.Object(
    { t: Type.Literal('closed'), s: Session, code: Type.Union([Code, Type.Null()]) },
    { additionalProperties: false },
  ),
  // Once a second while pictures flow (P5-T39, drawer-stream.ts): what the link carried and the ladder step in force.
  Type.Object(
    {
      t: Type.Literal('stats'),
      s: Session,
      fps: Count,
      kbps: Count,
      rttMs: OrNull(Count),
      dropped: Count,
      quality: Count,
      maxWidth: Count,
      fpsCap: Count,
      window: Count,
      mode: Mode,
      vw: Count,
      vh: Count,
      dpr: Type.Number({ minimum: 1, maximum: 3 }),
      refined: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
  DevToolsMessage,
])
export type HubMessage = Static<typeof HubMessage>

/**
 * The hub message in `text`, or null for anything else. A code the control plane does not know becomes DR501, as the
 * viewer's words and its socket's close code are built from it.
 */
export function parseHubMessage(text: string): HubMessage | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  if (!Value.Check(HubMessage, value)) return null
  if (
    (value.t === 'error' || value.t === 'closed') &&
    value.code !== null &&
    !(ERROR_CODES as readonly string[]).includes(value.code)
  ) {
    return { ...value, code: 'DR501' }
  }
  return value
}

/** What the control plane sends the hub: a session opens or closes, a viewer's message, or a resolved login. */
export type ControlMessage =
  | { t: 'open'; s: string; member: string; viewport: DrawerViewport; url: string | null }
  | { t: 'close'; s: string }
  | ({ s: string } & Exclude<ViewerMessage, { t: 'login' }>)
  | { t: 'login'; s: string; name: string; login: unknown }

/**
 * Why the drawer may not open `url`, or null. Only web pages: a `file:` address would show the machine's own disk, and
 * `javascript:`, `chrome:` or `view-source:` reach past the page. The page itself can still link anywhere a web page
 * may, which Chromium already keeps off `file:`.
 */
export function drawerUrlProblem(url: string): string | null {
  if (url === 'about:blank') return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return 'is not an address'
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? null : 'must be an http or https address'
}
