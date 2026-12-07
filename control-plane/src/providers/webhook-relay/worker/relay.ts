// The webhook relay (P4 design §2.G 35): the one internet-facing piece, so the control plane never is. GitHub posts
// deliveries here; the control plane pulls them over outbound HTTPS and acknowledges what it stored. This file is the
// relay's whole behaviour, written against Web APIs only (Request, Response, crypto.subtle), so it runs unchanged in
// a Cloudflare Worker (index.ts gives it a Durable Object's SQLite as the store) and in a test under Node with an
// in-memory store. It imports nothing.
//
// Protocol:
// - `POST /hooks/github`: a GitHub delivery. Refused 401 unless `X-Hub-Signature-256` signs the raw body with
//   WEBHOOK_SECRET (the noise of the internet never reaches the queue), 413 over MAX_BODY_BYTES, 400 without a
//   delivery id. Stored once per delivery id: a redelivery of one still queued changes nothing.
// - `GET /deliveries?limit=N`: the oldest N (at most MAX_PULL) not yet acknowledged, body in base64. Bearer
//   RELAY_TOKEN.
// - `POST /deliveries/ack` `{ids}`: forgets those. Bearer RELAY_TOKEN.
// Deliveries older than RETENTION_MS are dropped on the next write: the control plane's reconciliation covers a relay
// nobody pulled for a week.
//
// The relay is not trusted by the control plane: it verifies the signature again with its own copy of the secret.

export const MAX_BODY_BYTES = 1024 * 1024
export const MAX_PULL = 100
export const RETENTION_MS = 7 * 24 * 3600 * 1000

// Headers kept with a delivery: what the control plane needs to verify and read it, nothing about the sender's
// network.
const KEPT_HEADERS = [
  'content-type',
  'x-github-delivery',
  'x-github-event',
  'x-github-hook-id',
  'x-github-hook-installation-target-id',
  'x-github-hook-installation-target-type',
  'x-hub-signature-256',
]

export type StoredDelivery = {
  id: string
  source: string
  received_at: string
  headers: Record<string, string>
  body: string
}

export interface RelayStore {
  // False when a delivery of that id is already queued.
  put(delivery: StoredDelivery): Promise<boolean>
  // Oldest first.
  list(limit: number): Promise<StoredDelivery[]>
  remove(ids: string[]): Promise<number>
  // Drops deliveries received before `before` (ISO time).
  prune(before: string): Promise<void>
}

export type RelayEnv = { WEBHOOK_SECRET: string; RELAY_TOKEN: string }

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const encoder = new TextEncoder()

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function base64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

// Equal by their SHA-256 digests: the comparison's time then says nothing about where two values first differ.
async function sameSecret(given: string, expected: string): Promise<boolean> {
  if (expected === '') return false
  const [a, b] = await Promise.all(
    [given, expected].map(async (value) => hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)))),
  )
  return a === b
}

async function signatureOk(body: Uint8Array<ArrayBuffer>, signature: string, secret: string): Promise<boolean> {
  if (!/^sha256=[0-9a-f]{64}$/.test(signature) || secret === '') return false
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ])
  const expected = `sha256=${hex(await crypto.subtle.sign('HMAC', key, body))}`
  return sameSecret(signature, expected)
}

async function readCapped(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = request.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_BODY_BYTES) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

async function receive(request: Request, env: RelayEnv, store: RelayStore, now: Date): Promise<Response> {
  const body = await readCapped(request)
  if (body === null) return json(413, { error: 'body too large' })
  if (!(await signatureOk(body, request.headers.get('x-hub-signature-256') ?? '', env.WEBHOOK_SECRET))) {
    return json(401, { error: 'bad signature' })
  }
  const delivery = request.headers.get('x-github-delivery') ?? ''
  if (!/^[A-Za-z0-9-]{1,100}$/.test(delivery)) return json(400, { error: 'no delivery id' })
  const headers: Record<string, string> = {}
  for (const name of KEPT_HEADERS) {
    const value = request.headers.get(name)
    if (value !== null) headers[name] = value
  }
  await store.prune(new Date(now.getTime() - RETENTION_MS).toISOString())
  const stored = await store.put({
    id: `github:${delivery}`,
    source: 'github',
    received_at: now.toISOString(),
    headers,
    body: base64(body),
  })
  return json(202, { stored })
}

async function authorized(request: Request, env: RelayEnv): Promise<boolean> {
  const header = request.headers.get('authorization') ?? ''
  return header.startsWith('Bearer ') && (await sameSecret(header.slice(7), env.RELAY_TOKEN))
}

// The control plane refuses an answer over 4 MiB (engines/hub/http.ts), and 100 pull request deliveries of ~50 KiB
// base64 pass it: the pull then failed forever on the same backlog (F-0106). An answer stops at this many body bytes,
// always holding the oldest delivery (one is at most MAX_BODY_BYTES, so about 1.4 MiB encoded).
export const MAX_PULL_BYTES = 2 * 1024 * 1024

function withinBudget(rows: StoredDelivery[]): StoredDelivery[] {
  let size = 0
  const kept: StoredDelivery[] = []
  for (const row of rows) {
    size += row.body.length
    if (kept.length > 0 && size > MAX_PULL_BYTES) break
    kept.push(row)
  }
  return kept
}

/** The relay's answer to `request`. */
export async function handleRelay(
  request: Request,
  env: RelayEnv,
  store: RelayStore,
  now = new Date(),
): Promise<Response> {
  const url = new URL(request.url)
  if (request.method === 'POST' && url.pathname === '/hooks/github') return receive(request, env, store, now)
  if (url.pathname !== '/deliveries' && url.pathname !== '/deliveries/ack') return json(404, { error: 'not found' })
  if (!(await authorized(request, env))) return json(401, { error: 'unauthorized' })
  if (request.method === 'GET' && url.pathname === '/deliveries') {
    const asked = Number(url.searchParams.get('limit') ?? MAX_PULL)
    const limit = Number.isInteger(asked) && asked >= 1 ? Math.min(asked, MAX_PULL) : MAX_PULL
    return json(200, { deliveries: withinBudget(await store.list(limit)) })
  }
  if (request.method === 'POST' && url.pathname === '/deliveries/ack') {
    let ids: unknown
    try {
      ids = ((await request.json()) as { ids?: unknown }).ids
    } catch {
      return json(400, { error: 'body must be JSON' })
    }
    if (!Array.isArray(ids) || ids.length > MAX_PULL || !ids.every((id) => typeof id === 'string')) {
      return json(400, { error: `ids must be a list of at most ${MAX_PULL} strings` })
    }
    return json(200, { acked: await store.remove(ids as string[]) })
  }
  return json(405, { error: 'method not allowed' })
}

/** A store in memory, for tests and a local relay. */
export class MemoryRelayStore implements RelayStore {
  readonly #rows = new Map<string, StoredDelivery>()

  async put(delivery: StoredDelivery): Promise<boolean> {
    if (this.#rows.has(delivery.id)) return false
    this.#rows.set(delivery.id, delivery)
    return true
  }

  async list(limit: number): Promise<StoredDelivery[]> {
    return [...this.#rows.values()].sort((a, b) => a.received_at.localeCompare(b.received_at)).slice(0, limit)
  }

  async remove(ids: string[]): Promise<number> {
    return ids.filter((id) => this.#rows.delete(id)).length
  }

  async prune(before: string): Promise<void> {
    for (const [id, row] of this.#rows) if (row.received_at < before) this.#rows.delete(id)
  }

  get size(): number {
    return this.#rows.size
  }
}
