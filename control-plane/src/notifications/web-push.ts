import {
  createCipheriv,
  createECDH,
  createHash,
  createPrivateKey,
  generateKeyPair,
  hkdf,
  randomBytes,
  sign,
} from 'node:crypto'
import { promisify } from 'node:util'

// Web Push with node:crypto only, ported from cx-env (src/alerts/webpush.ts): the browser's own push service relays
// the message, and we need just two standards.
// - VAPID (RFC 8292): an ES256 JWT signed with the install's key pair, so the push service knows the sender is the one
//   the device subscribed to (the web passes the public key to `pushManager.subscribe`).
// - aes128gcm payload encryption (RFC 8291 over RFC 8188): only the device, holding its private key and auth secret,
//   reads the message; the push service sees ciphertext.
//
// Why no library: the whole protocol is the ~100 lines below, a library would pull several packages for it, and this
// way the request goes through a `fetch` the caller chooses (the push loop's, a test's fake) with a timeout and no
// redirects. The async crypto calls keep the event loop free (no-sync.test.ts).

const hkdfAsync = promisify(hkdf)
const generateKeyPairAsync = promisify(generateKeyPair)
const signAsync = promisify(sign)

export type VapidKeys = {
  /** Uncompressed P-256 point (65 bytes), base64url: what `applicationServerKey` takes. */
  publicKey: string
  privateJwk: { kty: 'EC'; crv: 'P-256'; d: string; x: string; y: string }
}

export const b64url = (buf: Uint8Array): string => Buffer.from(buf).toString('base64url')
const fromB64url = (s: string): Buffer => Buffer.from(s, 'base64url')

export async function generateVapid(): Promise<VapidKeys> {
  const { privateKey } = await generateKeyPairAsync('ec', { namedCurve: 'prime256v1' })
  const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string; y: string }
  return {
    publicKey: b64url(Buffer.concat([Buffer.from([4]), fromB64url(jwk.x), fromB64url(jwk.y)])),
    privateJwk: { kty: 'EC', crv: 'P-256', d: jwk.d, x: jwk.x, y: jwk.y },
  }
}

/** The keys as stored (one vault value), or null when `text` is not a key pair this module wrote. */
export function parseVapid(text: string): VapidKeys | null {
  try {
    const parsed = JSON.parse(text) as VapidKeys
    if (typeof parsed.publicKey === 'string' && typeof parsed.privateJwk?.d === 'string') return parsed
  } catch {
    // Not JSON: someone set the secret by hand.
  }
  return null
}

/** The `Authorization` header of a push request: `vapid t=<JWT>, k=<public key>`, the JWT valid 12 h. */
export async function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  subject: string,
  now: number,
): Promise<string> {
  const aud = new URL(endpoint).origin
  const header = b64url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  const payload = b64url(Buffer.from(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })))
  const key = createPrivateKey({ key: keys.privateJwk, format: 'jwk' })
  const signature = await signAsync('sha256', Buffer.from(`${header}.${payload}`), { key, dsaEncoding: 'ieee-p1363' })
  return `vapid t=${header}.${payload}.${b64url(signature)}, k=${keys.publicKey}`
}

const RECORD_SIZE = 4096

/**
 * RFC 8291 §3.4 + RFC 8188: one record (payloads here are far under 4 KB), padding delimiter 0x02. Null when the
 * device keys are not ones a browser produces, or the payload does not fit one record.
 */
export async function encryptPayload(plaintext: Uint8Array, p256dh: string, auth: string): Promise<Buffer | null> {
  const uaPublic = fromB64url(p256dh)
  const authSecret = fromB64url(auth)
  if (uaPublic.length !== 65 || uaPublic[0] !== 4 || authSecret.length < 16) return null
  if (plaintext.length + 1 + 16 > RECORD_SIZE) return null
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const asPublic = ecdh.getPublicKey()
  const salt = randomBytes(16)
  let shared: Buffer
  try {
    shared = ecdh.computeSecret(uaPublic)
  } catch {
    // A point not on the curve.
    return null
  }
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic])
  const ikm = Buffer.from(await hkdfAsync('sha256', shared, authSecret, keyInfo, 32))
  const cek = Buffer.from(await hkdfAsync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
  const nonce = Buffer.from(await hkdfAsync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const body = Buffer.concat([
    cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ])
  const header = Buffer.alloc(21)
  salt.copy(header, 0)
  header.writeUInt32BE(RECORD_SIZE, 16)
  header.writeUInt8(asPublic.length, 20)
  return Buffer.concat([header, asPublic, body])
}

// The push services of the browsers in use (Chromium browsers and Android, Firefox, Safari and iOS, Edge on Windows).
// A subscription is input from a browser: only these hosts are ever sent to, so the control plane cannot be made to
// POST anywhere else.
const PUSH_HOSTS = [
  'fcm.googleapis.com',
  'android.googleapis.com',
  'push.services.mozilla.com',
  'push.apple.com',
  'notify.windows.com',
]

/** Whether `endpoint` is an https address of a known push service (no credentials, default port). */
export function endpointAllowed(endpoint: string): boolean {
  const url = URL.parse(endpoint)
  if (!url || url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return false
  const host = url.hostname.toLowerCase()
  return PUSH_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))
}

export type PushTarget = { endpoint: string; p256dh: string; auth: string }

/** What a notification shows; `url` is a hash of the web view, opened on a tap; one `tag` replaces the previous one. */
export type PushMessage = { title: string; body: string; url: string; tag: string }

export type PushOutcome = { kind: 'ok' } | { kind: 'gone'; status: number } | { kind: 'failed'; error: string }

export type PushFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: Uint8Array; redirect: 'error'; signal: AbortSignal },
) => Promise<{ status: number }>

/** The real push services, through the platform's fetch (the body copied into the array type fetch takes). */
export const platformPushFetch: PushFetch = (url, init) => fetch(url, { ...init, body: new Uint8Array(init.body) })

const PUSH_TIMEOUT_MS = 10_000
// A notification nobody's device fetched within a day is stale.
const TTL_S = 24 * 3600

/**
 * Sends one push. 404/410 mean the subscription is gone (unsubscribed, browser data cleared): the caller deletes it.
 * The `Topic` header (from the tag) lets the push service replace an undelivered message of the same topic.
 */
export async function sendPush(
  target: PushTarget,
  message: PushMessage,
  opts: { keys: VapidKeys; subject: string; now: number; fetch: PushFetch },
): Promise<PushOutcome> {
  if (!endpointAllowed(target.endpoint)) return { kind: 'gone', status: 0 }
  const body = await encryptPayload(Buffer.from(JSON.stringify(message)), target.p256dh, target.auth)
  // Keys no browser could have produced: the subscription is unusable.
  if (body === null) return { kind: 'gone', status: 0 }
  const headers: Record<string, string> = {
    authorization: await vapidAuthorization(target.endpoint, opts.keys, opts.subject, opts.now),
    'content-encoding': 'aes128gcm',
    'content-type': 'application/octet-stream',
    ttl: String(TTL_S),
    urgency: 'high',
    topic: createHash('sha256').update(message.tag).digest('base64url').slice(0, 32),
  }
  try {
    const res = await opts.fetch(target.endpoint, {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    })
    if (res.status >= 200 && res.status < 300) return { kind: 'ok' }
    if (res.status === 404 || res.status === 410) return { kind: 'gone', status: res.status }
    return { kind: 'failed', error: `HTTP ${res.status}` }
  } catch (err) {
    return { kind: 'failed', error: (err as Error).name === 'TimeoutError' ? 'timeout' : 'network error' }
  }
}
