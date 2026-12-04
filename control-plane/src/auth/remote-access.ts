import { createPublicKey, type KeyObject, verify } from 'node:crypto'
import { access, appendFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Remote access (P5-T125, cx-env src/ui/access.ts @44fc265): the web view reached from the phone through a Cloudflare
// Tunnel behind Cloudflare Access.
//
// `cloudflared` forwards to 127.0.0.1, so at the socket a remote request looks local. Only the Host header tells them
// apart: a request whose Host is one of `publicHosts` must carry a valid `Cf-Access-Jwt-Assertion` (RS256, signed by
// the team's JWKS, issuer, audience, time window, an allowed e-mail), whatever else it sends. Loopback and the local
// https host never need one. Everything fails closed, and `Cf-Connecting-Ip` and friends are never read: only the
// signed token is trusted. The Access identity is a second lock in front of the member's own sign-in, not a
// replacement: the routes still want a session cookie or an API token.
//
// Config: the `access` block of ~/.devrounds/server.json, read once at start:
// `{ "access": { "teamDomain": "<team>.cloudflareaccess.com", "audience": "<AUD tag>",
//                "publicHosts": ["devrounds.example.com"], "allowedEmails": ["me@example.com"] } }`
// The live control is the kill switch, the file ~/.devrounds/remote-off (`devrounds-admin remote off|on`): while it
// exists every public-host request gets DR507, without a restart.

export type AccessConfig = {
  teamDomain: string
  audience: string
  publicHosts: string[]
  allowedEmails: string[]
  // False when a field is missing or malformed: public hosts are still recognized, and every request on them refused.
  complete: boolean
}

export const KILL_SWITCH_FILE = 'remote-off'
export const AUDIT_FILE = 'remote-audit.log'
const JWKS_TTL_MS = 60 * 60_000
// An unknown `kid` forces a refresh, at most this often, so an anonymous caller cannot turn DevRounds into a request
// flood against Cloudflare.
const JWKS_MIN_REFETCH_MS = 30_000
const JWKS_TIMEOUT_MS = 5_000

function stringList(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') return null
    out.push(item.trim().toLowerCase())
  }
  return out
}

/** The `access` block. `null`: no block, remote access off. A broken block still yields a config, marked incomplete. */
export function parseAccessConfig(raw: unknown): AccessConfig | null {
  if (raw === undefined || raw === null) return null
  const obj = typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const hosts = stringList(obj.publicHosts)
  const emails = stringList(obj.allowedEmails)
  const teamDomain = typeof obj.teamDomain === 'string' ? obj.teamDomain.trim().toLowerCase() : ''
  const audience = typeof obj.audience === 'string' ? obj.audience.trim() : ''
  const complete =
    hosts !== null &&
    emails !== null &&
    hosts.length > 0 &&
    emails.length > 0 &&
    /^[a-z0-9.-]+$/.test(teamDomain) &&
    teamDomain.includes('.') &&
    audience !== ''
  return { teamDomain, audience, publicHosts: hosts ?? [], allowedEmails: emails ?? [], complete }
}

type Jwk = { kid?: string; kty?: string; [key: string]: unknown }

export type RemoteAccessOptions = {
  config: AccessConfig
  // ~/.devrounds: the kill switch file sits here and the audit log in its logs/.
  home: string
  clock?: () => number
  // Test seams: the JWKS fetch and its URL (default https://<teamDomain>/cdn-cgi/access/certs).
  fetchJson?: (url: string) => Promise<unknown>
  jwksUrl?: string
}

/** One request on a public host: DR507 is the kill switch (checked first, reveals nothing), DR405 anything else. */
export type Admission = { ok: true; email: string } | { ok: false; code: 'DR405' | 'DR507' }

function b64urlJson(part: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export class RemoteAccess {
  private readonly config: AccessConfig
  private readonly home: string
  private readonly clock: () => number
  private readonly fetchJson: (url: string) => Promise<unknown>
  private readonly jwksUrl: string
  private keys = new Map<string, KeyObject>()
  private fetchedAt = Number.NEGATIVE_INFINITY
  private attemptedAt = Number.NEGATIVE_INFINITY
  private refreshing: Promise<void> | null = null

  constructor(opts: RemoteAccessOptions) {
    this.config = opts.config
    this.home = opts.home
    this.clock = opts.clock ?? Date.now
    this.jwksUrl = opts.jwksUrl ?? `https://${opts.config.teamDomain}/cdn-cgi/access/certs`
    this.fetchJson =
      opts.fetchJson ??
      (async (url) => {
        const res = await fetch(url, { signal: AbortSignal.timeout(JWKS_TIMEOUT_MS) })
        if (!res.ok) throw new Error(`JWKS HTTP ${res.status}`)
        return res.json() as Promise<unknown>
      })
  }

  isPublicHost(host: string | undefined): boolean {
    return host !== undefined && this.config.publicHosts.includes(host.toLowerCase())
  }

  killSwitchOn(): Promise<boolean> {
    return killSwitchOn(this.home)
  }

  async admit(assertion: string | string[] | undefined): Promise<Admission> {
    if (await this.killSwitchOn()) return { ok: false, code: 'DR507' }
    if (!this.config.complete || typeof assertion !== 'string' || assertion === '') return { ok: false, code: 'DR405' }
    try {
      const email = await this.verifyJwt(assertion)
      return email === null ? { ok: false, code: 'DR405' } : { ok: true, email }
    } catch {
      return { ok: false, code: 'DR405' }
    }
  }

  /** Signature, issuer, audience, time window and e-mail: the verified e-mail, or null. */
  async verifyJwt(token: string): Promise<string | null> {
    const parts = token.split('.')
    if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return null
    const header = b64urlJson(parts[0])
    const claims = b64urlJson(parts[1])
    if (header === null || claims === null) return null
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid === '') return null
    const key = await this.keyFor(header.kid)
    if (key === null) return null
    if (!verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'))) {
      return null
    }
    const now = Math.floor(this.clock() / 1000)
    const { exp, nbf, iss, aud, email } = claims
    if (typeof exp !== 'number' || exp <= now) return null
    if (nbf !== undefined && (typeof nbf !== 'number' || nbf > now)) return null
    if (iss !== `https://${this.config.teamDomain}`) return null
    const audiences = typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud : []
    if (!audiences.includes(this.config.audience)) return null
    if (typeof email !== 'string' || !this.config.allowedEmails.includes(email.toLowerCase())) return null
    return email.toLowerCase()
  }

  private async keyFor(kid: string): Promise<KeyObject | null> {
    const fresh = this.clock() - this.fetchedAt < JWKS_TTL_MS
    const known = fresh ? this.keys.get(kid) : undefined
    if (known !== undefined) return known
    // A stale cache or an unknown kid refreshes (rate-limited); a key past the TTL is never used.
    if (!fresh || this.clock() - this.attemptedAt >= JWKS_MIN_REFETCH_MS) await this.refresh()
    return this.clock() - this.fetchedAt < JWKS_TTL_MS ? (this.keys.get(kid) ?? null) : null
  }

  private refresh(): Promise<void> {
    if (this.refreshing !== null) return this.refreshing
    const run = (async () => {
      this.attemptedAt = this.clock()
      try {
        const list = ((await this.fetchJson(this.jwksUrl)) as { keys?: unknown } | null)?.keys
        if (!Array.isArray(list)) throw new Error('malformed JWKS')
        const next = new Map<string, KeyObject>()
        for (const jwk of list as Jwk[]) {
          if (jwk?.kty !== 'RSA' || typeof jwk.kid !== 'string') continue
          try {
            next.set(jwk.kid, createPublicKey({ key: jwk as never, format: 'jwk' }))
          } catch {
            // One unusable key must not poison the others.
          }
        }
        this.keys = next
        this.fetchedAt = this.clock()
      } catch {
        // Fail closed: the old fetchedAt stays, so an expired cache stays expired.
      }
    })()
    this.refreshing = run
    void run.then(() => {
      this.refreshing = null
    })
    return run
  }

  /** One JSON line per write or opened stream (a WebSocket upgrade) that came in through a public host. */
  async audit(email: string, method: string, path: string): Promise<void> {
    try {
      const dir = join(this.home, 'logs')
      await mkdir(dir, { recursive: true })
      const line = JSON.stringify({ at: new Date(this.clock()).toISOString(), email, method, path })
      await appendFile(join(dir, AUDIT_FILE), `${line}\n`)
    } catch {
      // Best effort: auditing must never turn a write into a crash.
    }
  }
}

/** The kill switch from `devrounds-admin remote off|on`: the file's presence is the whole state. */
export async function killSwitchOn(home: string): Promise<boolean> {
  try {
    await access(join(home, KILL_SWITCH_FILE))
    return true
  } catch {
    return false
  }
}

export async function setKillSwitch(home: string, on: boolean, now = new Date()): Promise<void> {
  const file = join(home, KILL_SWITCH_FILE)
  if (on) {
    await mkdir(home, { recursive: true })
    await writeFile(file, `${now.toISOString()}\n`)
  } else {
    await rm(file, { force: true })
  }
}
