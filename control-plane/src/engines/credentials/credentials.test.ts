import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { DevRoundsError } from '../../errors/error.ts'
import type { Ctx } from '../../planning/resolve.ts'
import { kekFromBytes } from '../../secrets/kek.ts'
import { grantSecret, listSecrets, setSecret, storeManagedSecret } from '../../secrets/service.ts'
import { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { type TestDb, testDb } from '../../test-support/db.ts'
import { listProviders, setProvider } from '../hub/settings.ts'
import { CredentialLoop } from './loop.ts'
import { pollUserLogin, startUserLogin } from './service.ts'

// The user login end to end against a fake code host speaking GitHub's device flow and refresh grant: what lands in
// the vault, what never leaves the control plane, and how the refresh loop keeps the token alive.

const tenantWide = { project: null, environment: 'default' }
const CLIENT_SECRET = 'dr-test-client-secret-77aa'

let t: TestDb
const vault = new Vault(kekFromBytes(randomBytes(32)))
const servers: Server[] = []

before(async () => {
  t = await testDb()
})

after(() => {
  for (const s of servers) s.close()
})

const code = (expected: string) => (err: unknown) => err instanceof DevRoundsError && err.code === expected

const readJson = async (req: IncomingMessage) => {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return chunks.length === 0 ? {} : (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
}

// The code host: the device poll answers from `polls` in order, each refresh rotates both tokens. `seen` keeps every
// request body, so a test can say which credential went where.
type Host = {
  url: string
  polls: Record<string, unknown>[]
  seen: { path: string; body: Record<string, unknown>; auth: string | undefined }[]
  refreshAnswer: (n: number) => Record<string, unknown>
  // Runs before a refresh is answered: what else happens while the request is in flight.
  onRefresh?: () => Promise<void>
  userFails?: boolean
}

async function fakeHost(): Promise<Host> {
  let refreshes = 0
  const host: Host = {
    url: '',
    polls: [],
    seen: [],
    refreshAnswer: (n) => ({
      access_token: `ghu_refreshed_token_${n}`,
      expires_in: 28_800,
      refresh_token: `ghr_rotated_refresh_${n}`,
      refresh_token_expires_in: 15_811_200,
    }),
  }
  const server = createServer(async (req, res) => {
    const body = await readJson(req)
    const path = new URL(req.url ?? '/', 'http://host').pathname
    host.seen.push({ path, body, auth: req.headers.authorization })
    let answer: unknown = { message: 'Not Found' }
    let status = 200
    if (path === '/login/device/code') {
      answer = {
        device_code: 'dr-device-code-secret-0001',
        user_code: 'WDJB-MJHT',
        verification_uri: 'https://example.test/login/device',
        expires_in: 900,
        interval: 5,
      }
    } else if (path === '/login/oauth/access_token' && body.grant_type === 'refresh_token') {
      refreshes += 1
      await host.onRefresh?.()
      answer = host.refreshAnswer(refreshes)
    } else if (path === '/login/oauth/access_token') {
      answer = host.polls.shift() ?? { error: 'authorization_pending' }
    } else if (path === '/user' && host.userFails) {
      status = 500
    } else if (path === '/user') {
      answer = { login: 'octo-human' }
    } else {
      status = 404
    }
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(answer))
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  host.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return host
}

async function setup() {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const agent: Ctx = { ...human, actor: { id: tenant.agent.id, kind: 'agent' } }
  const host = await fakeHost()
  await setProvider(human, 'vcs', 'github', { config: { url: host.url, oauth_url: host.url, client_id: 'Iv23test' } })
  return { tenant, human, agent, host }
}

const granted = (token: string, expiresIn: number) => ({
  access_token: token,
  expires_in: expiresIn,
  refresh_token: 'ghr_first_refresh_token_01',
  refresh_token_expires_in: 15_811_200,
  token_type: 'bearer',
})

test('a human logs in by device flow: the token and refresh token land in the vault, the device code never leaves', async () => {
  const s = await setup()
  await assert.rejects(startUserLogin(s.agent, vault, 'github'), code('DR453'))
  await assert.rejects(startUserLogin(s.human, vault, 'gitlab'), code('DR101'))

  const now = Date.now()
  const started = await startUserLogin(s.human, vault, 'github', now)
  assert.equal(started.userCode, 'WDJB-MJHT')
  assert.equal(started.intervalS, 5)
  assert.match(started.login, /^drl_[A-Za-z0-9_-]{22}$/)
  assert.doesNotMatch(JSON.stringify(started), /dr-device-code-secret/)
  assert.deepEqual(s.host.seen.at(-1)?.body, { client_id: 'Iv23test' })

  // Before the interval nothing is asked; then pending, slow_down (interval + 5 s), then the grant.
  const asked = s.host.seen.length
  assert.deepEqual(await pollUserLogin(s.human, vault, started.login, now + 1000), { status: 'pending', intervalS: 5 })
  assert.equal(s.host.seen.length, asked)
  s.host.polls.push({ error: 'authorization_pending' }, { error: 'slow_down' }, granted('ghu_login_token_0001', 3600))
  assert.deepEqual(await pollUserLogin(s.human, vault, started.login, now + 5000), { status: 'pending', intervalS: 5 })
  assert.deepEqual(await pollUserLogin(s.human, vault, started.login, now + 10_000), {
    status: 'pending',
    intervalS: 10,
  })
  // Only its member polls a login: a human of another tenant gets not found, an agent is refused as one.
  const other = await t.newTenant()
  const stranger: Ctx = { db: t.db, tenantId: other.tenantId, actor: { id: other.human.id, kind: 'human' } }
  await assert.rejects(pollUserLogin(stranger, vault, started.login, now + 20_000), code('DR201'))
  await assert.rejects(pollUserLogin(s.agent, vault, started.login, now + 20_000), code('DR453'))

  const done = await pollUserLogin(s.human, vault, started.login, now + 20_000)
  assert.equal(done.status, 'done')
  assert.deepEqual(
    { ...done, expiresAt: undefined },
    {
      status: 'done',
      provider: 'github',
      account: 'octo-human',
      secret: 'github-user',
      expiresAt: undefined,
    },
  )
  const poll = s.host.seen.filter((r) => r.path === '/login/oauth/access_token').at(-1)
  assert.deepEqual(poll?.body, {
    client_id: 'Iv23test',
    device_code: 'dr-device-code-secret-0001',
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  })
  assert.equal(s.host.seen.at(-1)?.auth, 'Bearer ghu_login_token_0001')
  // The login's secrets are optional to the provider: a tenant without them is not shown short of them.
  const github = (await listProviders(s.human)).find((p) => p.provider === 'github')
  assert.ok(github?.secrets.includes('github-app-client-secret'))
  assert.equal(github?.missingSecrets.includes('github-app-client-secret'), false)

  const secrets = await listSecrets(s.human)
  const token = secrets.find((x) => x.name === 'github-user')
  const refresh = secrets.find((x) => x.name === 'github-user-refresh')
  assert.equal(token?.managedBy, 'github')
  assert.ok(token?.expiresAt && Date.parse(token.expiresAt) > Date.now() + 3500_000)
  // The token is granted by a human to the job types that need it; the refresh token only to the provider.
  assert.deepEqual(token?.grants, [])
  assert.deepEqual(
    refresh?.grants.map((g) => `${g.kind} ${g.subject}`),
    ['provider github'],
  )
  // The login is spent: polling it again is not found.
  await assert.rejects(pollUserLogin(s.human, vault, started.login, now + 30_000), code('DR201'))
})

test('a denied or expired login ends with DR321; an approved one survives a failed account lookup', async () => {
  const s = await setup()
  const now = Date.now()
  const denied = await startUserLogin(s.human, vault, 'github', now)
  s.host.polls.push({ error: 'access_denied', error_description: 'The user has denied your application access.' })
  await assert.rejects(pollUserLogin(s.human, vault, denied.login, now + 5000), code('DR321'))
  const late = await startUserLogin(s.human, vault, 'github', now)
  await assert.rejects(pollUserLogin(s.human, vault, late.login, now + 901_000), code('DR321'))
  assert.equal((await listSecrets(s.human)).length, 0)

  // The device code is spent once approved: a failed account lookup must not lose the login.
  s.host.userFails = true
  const approved = await startUserLogin(s.human, vault, 'github', now)
  s.host.polls.push(granted('ghu_login_token_0003', 28_800))
  const done = await pollUserLogin(s.human, vault, approved.login, now + 5000)
  assert.equal(done.status === 'done' ? done.account : 'pending', null)
  assert.deepEqual((await listSecrets(s.human)).map((x) => x.name).sort(), ['github-user', 'github-user-refresh'])
})

test('the refresh loop rotates a token close to its end; a hand-set value or a dead refresh token is left alone', async () => {
  const s = await setup()
  const warnings: { data: unknown; message: string }[] = []
  const loop = new CredentialLoop({
    db: t.db,
    vault,
    log: {
      warn: (data, message) => warnings.push({ data, message }),
      error: (data, message) => warnings.push({ data, message }),
    },
  })
  const now = Date.now()
  const started = await startUserLogin(s.human, vault, 'github', now)
  // An hour left: inside the 6 h horizon, so the next pass refreshes it.
  s.host.polls.push(granted('ghu_login_token_0002', 3600))
  await pollUserLogin(s.human, vault, started.login, now + 5000)
  await setSecret(s.human, vault, { name: 'github-app-client-secret', scope: tenantWide, value: CLIENT_SECRET })
  await grantSecret(s.human, 'github-app-client-secret', tenantWide, { provider: 'github' })

  await loop.refreshOnce()
  const refresh = s.host.seen.find((r) => r.body.grant_type === 'refresh_token')
  assert.deepEqual(refresh?.body, {
    client_id: 'Iv23test',
    client_secret: CLIENT_SECRET,
    grant_type: 'refresh_token',
    refresh_token: 'ghr_first_refresh_token_01',
  })
  const versions = async () =>
    Object.fromEntries((await listSecrets(s.human)).map((x) => [x.name, [x.version, x.managedBy, x.expiresAt]]))
  const after1 = await versions()
  assert.equal(after1['github-user'][0], 2)
  assert.equal(after1['github-user-refresh'][0], 2)
  assert.ok(Date.parse(String(after1['github-user'][2])) > Date.now() + 7 * 3600_000)

  // Eight hours left: not due, so the next pass sends nothing for this tenant.
  const sent = s.host.seen.length
  await loop.refreshOnce()
  assert.equal(s.host.seen.length, sent)

  // The second refresh needs the rotated refresh token; a refused one (revoked) is logged without any value.
  await loop.refreshOnce(Date.now() + 3 * 3600_000)
  assert.equal(s.host.seen.at(-1)?.body.refresh_token, 'ghr_rotated_refresh_1')
  s.host.refreshAnswer = () => ({ error: 'bad_refresh_token', error_description: 'The refresh token is invalid.' })
  await loop.refreshOnce(Date.now() + 9 * 3600_000)
  const failed = warnings.filter(
    (w) => w.message === 'user token refresh failed' && (w.data as { tenant: string }).tenant === s.tenant.tenantId,
  )
  assert.ok(failed.length > 0)
  assert.doesNotMatch(JSON.stringify(failed), /ghr_|ghu_|dr-test-client-secret/)
  assert.equal((await versions())['github-user'][0], 3)

  // A value set by hand is nobody's to refresh: it loses its end and its provider, and the loop skips it.
  await setSecret(s.human, vault, { name: 'github-user', scope: tenantWide, value: 'ghp_hand_set_token_0001' })
  const hand = await versions()
  assert.deepEqual(hand['github-user'], [4, null, null])
  const before = s.host.seen.length
  await loop.refreshOnce(Date.now() + 9 * 3600_000)
  assert.equal(s.host.seen.length, before)
  await loop.stop()
})

// GitHub rotates the refresh token on use, so the vault must end with a live one whatever lands during the request.
test('a login completing during a refresh wins; a token set by hand meanwhile keeps the rotated refresh token', async () => {
  const s = await setup()
  const loop = new CredentialLoop({ db: t.db, vault, log: { warn: () => {}, error: () => {} }, writeRetryMs: [] })
  const now = Date.now()
  const started = await startUserLogin(s.human, vault, 'github', now)
  s.host.polls.push(granted('ghu_login_token_0004', 3600))
  await pollUserLogin(s.human, vault, started.login, now + 5000)
  await setSecret(s.human, vault, { name: 'github-app-client-secret', scope: tenantWide, value: CLIENT_SECRET })
  await grantSecret(s.human, 'github-app-client-secret', tenantWide, { provider: 'github' })

  // While the refresh is in flight, the human logs in again (as storeGrant writes it): a new pair, also due soon.
  s.host.onRefresh = async () => {
    await withTenant(t.db, s.tenant.tenantId, async (trx) => {
      const managed = { managedBy: 'github', memberId: s.tenant.human.id }
      const expiresAt = new Date(Date.now() + 3600_000)
      await storeManagedSecret(trx, vault, s.tenant.tenantId, {
        ...managed,
        name: 'github-user',
        value: 'ghu_relogin_token_0005',
        expiresAt,
      })
      await storeManagedSecret(trx, vault, s.tenant.tenantId, {
        ...managed,
        name: 'github-user-refresh',
        value: 'ghr_relogin_refresh_0005',
        expiresAt: null,
        grantProvider: true,
      })
    })
  }
  await loop.refreshOnce()
  const versions = async () => Object.fromEntries((await listSecrets(s.human)).map((x) => [x.name, x.version]))
  // Only the login's writes: the rotated pair of the older grant was dropped.
  assert.deepEqual(await versions(), { 'github-app-client-secret': 1, 'github-user': 2, 'github-user-refresh': 2 })

  s.host.onRefresh = undefined
  await loop.refreshOnce()
  assert.equal(s.host.seen.at(-1)?.body.refresh_token, 'ghr_relogin_refresh_0005')
  assert.deepEqual(await versions(), { 'github-app-client-secret': 1, 'github-user': 3, 'github-user-refresh': 3 })

  // A token set by hand during the refresh stays as set, but the rotated refresh token is kept: the vault's old one
  // died with the rotation.
  const before = await versions()
  s.host.onRefresh = () =>
    setSecret(s.human, vault, { name: 'github-user', scope: tenantWide, value: 'ghp_hand_set_token_0006' }).then(
      () => {},
    )
  await loop.refreshOnce(Date.now() + 3 * 3600_000)
  const hand = await versions()
  assert.equal(hand['github-user'], before['github-user'] + 1)
  assert.equal(hand['github-user-refresh'], before['github-user-refresh'] + 1)
  await loop.stop()
})
