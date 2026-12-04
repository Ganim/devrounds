// The drawer's DevTools (P5-T39), from cx-env 44fc265 hub/integrations/devtools.ts: the console, the network requests
// and the elements of the page the drawer shows, carried to its viewer over the drawer's own socket.
//
// Why not the browser's own DevTools front end: it needs the remote debugging port, which speaks the whole protocol with
// no authentication of its own to anything that reaches it, so it would hand out every cookie and login of the drawer
// browser. The provider launches its browser over a pipe so no such port exists. This view exposes only what is built
// here, nothing generic.
//
// What it never carries: cookies or any header value that can authenticate (redactHeaders), query values that look like
// credentials (redactUrl), request or response bodies, or the raw cookie headers (the provider does not subscribe to the
// events that hold them). Every string also goes through the drawer's own redactor, which hides the exact values of
// the logins applied to this browser (drawer-host.ts), and the elements view drops what a form field holds.

import { FILLED_ATTRIBUTE } from './snapshot.ts'

const SENSITIVE_NAME =
  /(cookie|authorization|auth|token|secret|session|password|passwd|pwd|credential|api[-_]?key|apikey|csrf|xsrf|signature|sig|jwt|bearer|otp|code)/i
const MAX_TEXT = 600
const MAX_URL = 300
const MAX_HEADERS = 40
const REDACTED = '[redacted]'

/** True for a header or query parameter whose value may authenticate someone. */
export const isSensitiveName = (name: string) => SENSITIVE_NAME.test(name)

const looksOpaque = (value: string) => /^[A-Za-z0-9+/_=-]{32,}$/.test(value)

/** Free text (console lines, evaluation results): credentials in common shapes are replaced. Best effort by design. */
export function redactText(text: string): string {
  return text
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{3,}/g, '[jwt]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`)
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, `Basic ${REDACTED}`)
    .replace(
      // Not after `[`: the hub's own `[secret:name]` marker is already a redaction.
      /(\b(?<!\[)(?:sid|pass(?:word|wd)?|pwd|secret|token|api[_-]?key|authorization|cookie|session(?:id)?|csrf|xsrf|credential)["']?\s*[:=]\s*["']?)([^\s"',;&}{]{3,})/gi,
      `$1${REDACTED}`,
    )
    .replace(/[A-Za-z0-9+_-]{40,}={0,2}/g, REDACTED)
}

/** The URL without credentials, without a token-looking fragment, with sensitive query values replaced. */
export function redactUrl(raw: string): string {
  if (raw.startsWith('data:')) {
    const comma = raw.indexOf(',')
    return `${raw.slice(0, comma > 0 ? comma : 40).slice(0, 60)},…`
  }
  if (raw.startsWith('blob:')) return 'blob:…'
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return redactText(raw).slice(0, MAX_URL)
  }
  url.username = ''
  url.password = ''
  for (const [key, value] of [...url.searchParams]) {
    if (isSensitiveName(key) || looksOpaque(value)) url.searchParams.set(key, REDACTED)
  }
  if (url.hash.includes('=') || url.hash.length > 40) url.hash = ''
  return url.toString().replaceAll('%5Bredacted%5D', REDACTED).slice(0, MAX_URL)
}

export type RedactedHeader = { name: string; value: string }

/** Headers for display: names stay, values of anything sensitive are replaced, the rest is cut short. */
export function redactHeaders(headers: Record<string, unknown>): RedactedHeader[] {
  return Object.entries(headers)
    .slice(0, MAX_HEADERS)
    .map(([name, value]) => ({
      name: name.slice(0, 100),
      value: isSensitiveName(name) ? REDACTED : redactText(String(value)).slice(0, 200),
    }))
}

const clip = (text: string, max = MAX_TEXT) => (text.length > max ? `${text.slice(0, max)}…` : text)

/** What the page did, as the provider reports it (providers/playwright/drawer-driver.ts); nothing redacted yet. */
export type PageEvent =
  | { k: 'console'; level: string; args: string[] }
  | { k: 'exception'; text: string; url: string | null; line: number | null }
  | { k: 'request'; id: string; method: string; url: string; type: string; headers: Record<string, unknown> }
  | { k: 'response'; id: string; status: number | null; mime: string; headers: Record<string, unknown> }
  | { k: 'finished'; id: string; bytes: number | null }
  | { k: 'failed'; id: string; error: string }

/** One node of the page's element tree, depth first, as the provider reads it; nothing redacted yet. */
export type PageNode = {
  id: number
  depth: number
  kind: 'element' | 'text' | 'comment' | 'doctype'
  // Tag name in lower case for an element, the doctype's name, '' otherwise.
  name: string
  // Attribute name, value, name, value…
  attrs: string[]
  // A text or comment node's text.
  text: string | null
  // Child nodes the page has under it, read or not.
  children: number
}

export type NetRow = {
  id: string
  method: string
  url: string
  type: string
  status: number | null
  mime: string
  ms: number | null
  bytes: number | null
  failed: string | null
  requestHeaders: RedactedHeader[]
  responseHeaders: RedactedHeader[]
}

export type ElementRow = {
  id: number
  depth: number
  kind: PageNode['kind']
  name: string
  attrs: { name: string; value: string }[]
  text: string | null
  children: number
}

/** What the viewer is sent (`t: 'dt'`), each string already redacted. */
export type DevToolsMessage =
  | { t: 'dt'; k: 'console'; level: string; text: string; at: number }
  | { t: 'dt'; k: 'error'; text: string; at: number }
  | ({ t: 'dt'; k: 'net' } & NetRow)
  | { t: 'dt'; k: 'eval'; ok: boolean; text: string }
  | { t: 'dt'; k: 'elements'; nodes: ElementRow[]; truncated: boolean }
  | { t: 'dt'; k: 'state'; on: boolean }

/** At most this many pushes a second reach the viewer: a page logging in a loop must not drown the picture. */
export const MAX_EVENTS_PER_SECOND = 200
export const MAX_EXPRESSION_LENGTH = 2000
const MAX_ROWS = 400
/** The element tree is cut here; the viewer is told it was. */
export const MAX_NODES = 1500
const MAX_ATTRS = 24

// Attributes whose value is what a field holds or a login filled: shown by name only.
const HELD_VALUE = new Set(['value', 'defaultvalue', FILLED_ATTRIBUTE])

type Row = NetRow & { startedAt: number }

/**
 * Turns page events into viewer messages: redacts every string, keeps the open requests to report their end, and caps
 * the rate. One per drawer browser, alive while its viewer has DevTools on.
 */
export class DevTools {
  readonly #send: (message: DevToolsMessage) => void
  readonly #redact: (text: string) => string
  readonly #now: () => number
  readonly #rows = new Map<string, Row>()
  #window = { start: 0, count: 0 }

  constructor(options: {
    send: (message: DevToolsMessage) => void
    redact: (text: string) => string
    now?: () => number
  }) {
    this.#send = options.send
    this.#redact = options.redact
    this.#now = options.now ?? Date.now
  }

  /** Redacted for the viewer: the drawer's applied logins first, then the shapes credentials take. */
  text(value: string, max = MAX_TEXT): string {
    // The exact pass first: a pattern could split a login's value and leave part of it unmatched.
    return clip(redactText(this.#redact(value)), max)
  }

  url(value: string): string {
    return redactUrl(this.#redact(value))
  }

  event(event: PageEvent): void {
    switch (event.k) {
      case 'console':
        if (this.#allow()) {
          const text = this.text(event.args.slice(0, 8).join(' '))
          this.#send({ t: 'dt', k: 'console', level: event.level.slice(0, 16), text, at: this.#now() })
        }
        return
      case 'exception': {
        if (!this.#allow()) return
        const first = (event.text.split('\n')[0] ?? '').slice(0, MAX_TEXT) || 'Uncaught'
        const where = event.url ? ` (${this.url(event.url).split('?')[0]}:${(event.line ?? 0) + 1})` : ''
        this.#send({ t: 'dt', k: 'error', text: clip(this.text(first) + where), at: this.#now() })
        return
      }
      case 'request': {
        if (event.id === '') return
        if (this.#rows.size >= MAX_ROWS) this.#rows.delete(this.#rows.keys().next().value as string)
        const row: Row = {
          id: event.id.slice(0, 64),
          method: event.method.slice(0, 16),
          url: this.url(event.url),
          type: event.type.slice(0, 32),
          startedAt: this.#now(),
          status: null,
          mime: '',
          ms: null,
          bytes: null,
          failed: null,
          requestHeaders: this.#headers(event.headers),
          responseHeaders: [],
        }
        this.#rows.set(event.id, row)
        this.#emit(row)
        return
      }
      case 'response': {
        const row = this.#rows.get(event.id)
        if (!row) return
        row.status = event.status
        row.mime = event.mime.slice(0, 100)
        row.responseHeaders = this.#headers(event.headers)
        this.#emit(row)
        return
      }
      case 'finished':
      case 'failed': {
        const row = this.#rows.get(event.id)
        if (!row) return
        row.ms = Math.max(0, this.#now() - row.startedAt)
        if (event.k === 'finished') row.bytes = event.bytes ?? row.bytes
        else row.failed = this.text(event.error, 100)
        this.#rows.delete(event.id)
        this.#emit(row)
        return
      }
    }
  }

  /** The element tree for the viewer: values a field holds are dropped, every other string redacted. */
  elements(nodes: PageNode[]): DevToolsMessage {
    const rows = nodes.slice(0, MAX_NODES).map((node) => {
      const attrs: { name: string; value: string }[] = []
      for (let i = 0; i + 1 < node.attrs.length && attrs.length < MAX_ATTRS; i += 2) {
        const name = node.attrs[i].slice(0, 64)
        const lower = name.toLowerCase()
        const held = HELD_VALUE.has(lower) || isSensitiveName(lower)
        attrs.push({ name, value: held ? REDACTED : this.text(node.attrs[i + 1], 200) })
      }
      return {
        id: node.id,
        depth: Math.min(node.depth, 64),
        kind: node.kind,
        name: node.name.slice(0, 64),
        attrs,
        text: node.text === null ? null : this.text(node.text, 200),
        children: node.children,
      }
    })
    return { t: 'dt', k: 'elements', nodes: rows, truncated: nodes.length > MAX_NODES }
  }

  clear(): void {
    this.#rows.clear()
  }

  #headers(headers: Record<string, unknown>): RedactedHeader[] {
    return redactHeaders(headers).map((h) => ({ name: h.name, value: this.#redact(h.value) }))
  }

  // 200 pushes a second is plenty for a person.
  #allow(): boolean {
    const at = this.#now()
    if (at - this.#window.start >= 1000) this.#window = { start: at, count: 0 }
    this.#window.count += 1
    return this.#window.count <= MAX_EVENTS_PER_SECOND
  }

  #emit(row: Row): void {
    if (!this.#allow()) return
    const { startedAt: _, ...net } = row
    this.#send({ t: 'dt', k: 'net', ...net })
  }
}
