import type { DeviceLogin, LoginPoll, UserGrant, UserLoginSource } from '../../engines/credentials/contract.ts'
import type { HubIo } from '../../engines/hub/contract.ts'
import { statusReason } from '../http-errors.ts'
import { apiBase, apiHeaders } from './app.ts'

// The GitHub App's user-to-server token (P4 design §2.G 34): `/ship` drives `gh`, and a pull request it opens must
// be authored by the human, shown "via DevRounds", so the run's GH_TOKEN is a token of the human's login to the App.
// Such a token can do no more than the App's permissions (app.ts APP_PERMISSIONS) on the repositories the App is
// installed on, intersected with what the human may do; an installation token would author the PR as the App's bot.
//
// The login is GitHub's device flow (the App's "Enable Device Flow" setting must be on): config `client_id` is the
// App's client id, which is public. A device-flow login needs no client secret; a refresh does, so vault secret
// `github-app-client-secret` is read only by refreshGrant. With "Expire user authorization tokens" on (GitHub's
// default for an App), the token lives 8 h and the refresh token 6 months, and every refresh rotates both.
//
// Why the device flow rather than the web flow: the control plane is never reachable from the internet (§2.G 35), so
// it cannot receive an OAuth redirect; the device flow needs only outbound requests.

export const USER_TOKEN_SECRET = 'github-user'
export const USER_REFRESH_SECRET = 'github-user-refresh'
export const CLIENT_SECRET = 'github-app-client-secret'
export const DEFAULT_OAUTH_URL = 'https://github.com'

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'

const oauthBase = (io: HubIo) => String(io.config.oauth_url ?? DEFAULT_OAUTH_URL).replace(/\/+$/, '')
const OAUTH_HEADERS = { accept: 'application/json', 'user-agent': 'devrounds' }

type Json = Record<string, unknown>
const seconds = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null)
const at = (now: number, value: unknown) => {
  const s = seconds(value)
  return s === null ? null : new Date(now + s * 1000)
}

async function oauthPost(io: HubIo, path: string, body: Json): Promise<Json> {
  const answer = await io.http({ method: 'POST', url: `${oauthBase(io)}${path}`, headers: OAUTH_HEADERS, body })
  if (answer.status >= 400) io.failure(statusReason(answer.status, answer.body))
  if (typeof answer.body !== 'object' || answer.body === null) io.failure('the answer had no data')
  return answer.body as Json
}

// The token answer of the device-flow poll and of a refresh. GitHub answers an OAuth error with status 200 and an
// `error` field; error_description is GitHub's own words, never a token.
function grantOf(body: Json, io: HubIo, now: number): UserGrant {
  const token = body.access_token
  if (typeof token !== 'string' || token === '') io.failure('no access_token in the answer')
  const refresh = typeof body.refresh_token === 'string' && body.refresh_token !== '' ? body.refresh_token : null
  return {
    token,
    expiresAt: at(now, body.expires_in),
    refreshToken: refresh,
    refreshExpiresAt: refresh === null ? null : at(now, body.refresh_token_expires_in),
  }
}

const oauthError = (body: Json) =>
  typeof body.error === 'string'
    ? `${body.error}${typeof body.error_description === 'string' ? `: ${body.error_description.slice(0, 300)}` : ''}`
    : null

async function start(io: HubIo): Promise<DeviceLogin> {
  const body = await oauthPost(io, '/login/device/code', { client_id: String(io.config.client_id) })
  const error = oauthError(body)
  if (error !== null) io.failure(error)
  const { device_code, user_code, verification_uri } = body
  if (typeof device_code !== 'string' || typeof user_code !== 'string' || typeof verification_uri !== 'string') {
    io.failure('the device code answer lacks a field')
  }
  return {
    deviceCode: device_code,
    userCode: user_code,
    verificationUri: verification_uri,
    intervalS: seconds(body.interval) ?? 5,
    expiresInS: seconds(body.expires_in) ?? 900,
  }
}

async function poll(io: HubIo, deviceCode: string, now = Date.now()): Promise<LoginPoll> {
  const body = await oauthPost(io, '/login/oauth/access_token', {
    client_id: String(io.config.client_id),
    device_code: deviceCode,
    grant_type: DEVICE_GRANT,
  })
  if (body.error === 'authorization_pending') return { status: 'pending' }
  if (body.error === 'slow_down') return { status: 'slow_down' }
  const error = oauthError(body)
  // expired_token, access_denied, device_flow_disabled, incorrect_client_credentials: the login cannot go on.
  if (error !== null) return { status: 'ended', reason: error }
  return { status: 'granted', grant: grantOf(body, io, now) }
}

async function refreshGrant(io: HubIo, refreshToken: string, now = Date.now()): Promise<UserGrant> {
  const body = await oauthPost(io, '/login/oauth/access_token', {
    client_id: String(io.config.client_id),
    client_secret: await io.secret(CLIENT_SECRET),
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  })
  // bad_refresh_token: revoked, expired after 6 months, or already used; only a new login helps.
  const error = oauthError(body)
  if (error !== null) io.failure(error)
  return grantOf(body, io, now)
}

async function whoami(io: HubIo, token: string): Promise<string | null> {
  const answer = await io.http({ method: 'GET', url: `${apiBase(io)}/user`, headers: apiHeaders(token) })
  const login = answer.status < 400 ? (answer.body as { login?: unknown } | null)?.login : null
  return typeof login === 'string' ? login : null
}

export const githubUserLogin: UserLoginSource = {
  id: 'github',
  token: USER_TOKEN_SECRET,
  refresh: USER_REFRESH_SECRET,
  notReady: (config) =>
    config.client_id === undefined
      ? "set the App's client id: devrounds provider set vcs/github --config client_id=<Iv23...>"
      : null,
  start,
  poll: (io, deviceCode) => poll(io, deviceCode),
  refreshGrant: (io, refreshToken) => refreshGrant(io, refreshToken),
  whoami,
}
