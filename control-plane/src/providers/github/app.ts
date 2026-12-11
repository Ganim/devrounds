import { createHash, createPrivateKey, sign } from 'node:crypto'
import type { HubIo } from '../../engines/hub/contract.ts'
import { statusReason } from '../http-errors.ts'

// The DevRounds GitHub App (P4 design §2.G 34): least privilege, one installation per repository. The App's private
// key is vault secret `github-app-private-key` granted to provider `github`, used only here, in the control plane, to
// sign the App's JWT and mint installation tokens. The key never leaves the control plane; the only token sent to a
// machine is a workspace checkout's, read-only and for one repository, in a variable of the fetch alone (workspace.ts).
//
// APP_PERMISSIONS and APP_EVENTS are the whole grant. app.test.ts pins them to the design's list, so widening one is a
// reviewed change of the test too. Every installation token is minted for one repository and asks for exactly
// APP_PERMISSIONS, so even an installation a person granted more (in GitHub's settings) yields a token with no more.
// `actions: write` (CI reruns) is deliberately absent: it comes with P4-T17 as its own manifest change.

export const APP_PERMISSIONS: Readonly<Record<string, 'read' | 'write'>> = Object.freeze({
  metadata: 'read',
  // Write only for contents.ts: the first commit of an empty repository and `devrounds/*` branches (P7 design §2.A 5).
  contents: 'write',
  pull_requests: 'write',
  // Labels and the ready label swap go through the issues API.
  issues: 'write',
  checks: 'read',
  statuses: 'read',
  actions: 'read',
})

export const APP_EVENTS: readonly string[] = Object.freeze([
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
  'pull_request_review_thread',
  'check_suite',
  'check_run',
  // Every push reaches the App; triggers keep the default branch's (conflicts, conventions verify).
  'push',
])

export const PRIVATE_KEY_SECRET = 'github-app-private-key'
export const DEFAULT_API_URL = 'https://api.github.com'

/**
 * The App manifest for GitHub's "register an App from a manifest" flow, with the webhook pointed at the relay. Private
 * (only the owner's account installs it) and without OAuth on install.
 */
export function appManifest(opts: { name: string; url: string; webhookUrl: string }) {
  return {
    name: opts.name,
    url: opts.url,
    hook_attributes: { url: opts.webhookUrl, active: true },
    public: false,
    request_oauth_on_install: false,
    default_permissions: { ...APP_PERMISSIONS },
    default_events: [...APP_EVENTS],
  }
}

const rank = (level: string | undefined) => (level === 'write' || level === 'admin' ? 2 : level === 'read' ? 1 : 0)

/**
 * APP_PERMISSIONS cut to what the installation granted. GitHub answers 422 to a token that asks for more than the
 * installation holds, and a permission the App gained after a person installed it stays ungranted until that person
 * approves it: asking for the whole manifest then lost every token, reads included (F-0106). The calls that need the
 * missing permission fail on their own, with GitHub's 403.
 */
export function grantedPermissions(granted: Record<string, string> | undefined): Record<string, string> {
  if (!granted) return { ...APP_PERMISSIONS }
  const out: Record<string, string> = {}
  for (const [name, level] of Object.entries(APP_PERMISSIONS)) {
    const held = rank(granted[name])
    if (held === 0) continue
    out[name] = held >= rank(level) ? level : 'read'
  }
  return out
}

// `only` cut to the permissions the App has: a narrowed token never asks for one the manifest lacks.
function narrowed(only: Readonly<Record<string, 'read'>>): Record<string, string> {
  return Object.fromEntries(Object.entries(only).filter(([name]) => rank(APP_PERMISSIONS[name]) > 0))
}

/** Where a set of permissions differs from APP_PERMISSIONS: what it adds or raises, and what it lacks. */
export function permissionDrift(permissions: Record<string, string>): { extra: string[]; missing: string[] } {
  const extra = Object.entries(permissions)
    .filter(([name, level]) => rank(level) > rank(APP_PERMISSIONS[name]))
    .map(([name, level]) => `${name}:${level}`)
  const missing = Object.entries(APP_PERMISSIONS)
    .filter(([name, level]) => rank(permissions[name]) < rank(level))
    .map(([name, level]) => `${name}:${level}`)
  return { extra: extra.sort(), missing: missing.sort() }
}

const base64url = (data: Buffer | string) => Buffer.from(data).toString('base64url')

/**
 * The App's JWT (RS256), valid 9 minutes from 60 s ago: GitHub allows at most 10 and the clocks of two machines
 * differ. DR506 through `io.failure` when the stored key is not an RSA private key.
 */
export function appJwt(io: HubIo, appId: string, privateKeyPem: string, nowS = Math.floor(Date.now() / 1000)): string {
  let key: ReturnType<typeof createPrivateKey>
  try {
    key = createPrivateKey(privateKeyPem)
  } catch {
    return io.failure(`${PRIVATE_KEY_SECRET} is not a PEM private key`)
  }
  if (key.asymmetricKeyType !== 'rsa') io.failure(`${PRIVATE_KEY_SECRET} is not an RSA key`)
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = base64url(JSON.stringify({ iat: nowS - 60, exp: nowS + 540, iss: appId }))
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), key)
  return `${header}.${payload}.${base64url(signature)}`
}

export function apiHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'devrounds',
  }
}

export const apiBase = (io: HubIo) => String(io.config.url ?? DEFAULT_API_URL).replace(/\/+$/, '')

type Cached = { token: string; expiresAt: number }
// Installation tokens live an hour; one is reused until 5 minutes before it ends. Keyed by a digest of the private
// key with the App, API and repository, so a tenant that names another tenant's App id without holding its key never
// reaches that tenant's token. Bounded: the oldest goes first.
const TOKEN_MARGIN_MS = 5 * 60 * 1000
const MAX_CACHED = 512
const tokens = new Map<string, Cached>()

/**
 * An installation token for `repo` (owner/name) from the App `config.app_id`: found through the repository's
 * installation, minted for that one repository with APP_PERMISSIONS cut to what the installation granted. A GitHub
 * refusal is DR506 naming its status, e.g. 404 when the App is not installed on the repository. `only` asks for those
 * permissions instead (a workspace checkout's contents read, providers/github/workspace.ts), never more than the App's.
 */
export async function installationToken(
  io: HubIo,
  repo: string,
  now = Date.now(),
  only?: Readonly<Record<string, 'read'>>,
): Promise<string> {
  const appId = String(io.config.app_id)
  const pem = await io.secret(PRIVATE_KEY_SECRET)
  const base = apiBase(io)
  const cacheKey = createHash('sha256')
    .update(`${pem}\0${appId}\0${base}\0${repo}\0${JSON.stringify(only ?? null)}`)
    .digest('hex')
  const cached = tokens.get(cacheKey)
  if (cached && cached.expiresAt - TOKEN_MARGIN_MS > now) return cached.token
  const jwt = appJwt(io, appId, pem, Math.floor(now / 1000))
  const found = await io.http({ method: 'GET', url: `${base}/repos/${repo}/installation`, headers: apiHeaders(jwt) })
  if (found.status >= 400) io.failure(`installation of ${repo}: ${statusReason(found.status, found.body)}`)
  const { id: installation, permissions: granted } = (found.body ?? {}) as { id?: unknown; permissions?: unknown }
  if (typeof installation !== 'number') io.failure(`installation of ${repo}: no id in the answer`)
  const minted = await io.http({
    method: 'POST',
    url: `${base}/app/installations/${installation}/access_tokens`,
    headers: apiHeaders(jwt),
    body: {
      repositories: [repo.split('/')[1]],
      permissions:
        only === undefined
          ? grantedPermissions(
              typeof granted === 'object' && granted !== null ? (granted as Record<string, string>) : undefined,
            )
          : narrowed(only),
    },
  })
  if (minted.status >= 400) io.failure(`token for ${repo}: ${statusReason(minted.status, minted.body)}`)
  const { token, expires_at } = (minted.body ?? {}) as { token?: unknown; expires_at?: unknown }
  if (typeof token !== 'string' || token === '') io.failure(`token for ${repo}: no token in the answer`)
  const expiresAt = typeof expires_at === 'string' ? Date.parse(expires_at) : Number.NaN
  tokens.delete(cacheKey)
  tokens.set(cacheKey, { token, expiresAt: Number.isFinite(expiresAt) ? expiresAt : now + 50 * 60 * 1000 })
  if (tokens.size > MAX_CACHED) tokens.delete(tokens.keys().next().value as string)
  return token
}

/** The App as GitHub registered it, for comparing with the manifest (`devrounds vcs app`). */
export async function registeredApp(
  io: HubIo,
): Promise<{ slug: string; permissions: Record<string, string>; events: string[] }> {
  const pem = await io.secret(PRIVATE_KEY_SECRET)
  const answer = await io.http({
    method: 'GET',
    url: `${apiBase(io)}/app`,
    headers: apiHeaders(appJwt(io, String(io.config.app_id), pem)),
  })
  if (answer.status >= 400) io.failure(`the App: ${statusReason(answer.status, answer.body)}`)
  const body = (answer.body ?? {}) as { slug?: unknown; permissions?: unknown; events?: unknown }
  return {
    slug: typeof body.slug === 'string' ? body.slug : '',
    permissions: (body.permissions as Record<string, string> | undefined) ?? {},
    events: Array.isArray(body.events) ? body.events.map(String) : [],
  }
}
