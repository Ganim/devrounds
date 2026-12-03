import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { createToken } from '../auth/tokens.ts'
import { listHubCalls } from '../engines/hub/calls.ts'
import { setProvider } from '../engines/hub/settings.ts'
import type { Ctx } from '../planning/resolve.ts'
import { kekFromBytes } from '../secrets/kek.ts'
import { grantSecret, setSecret } from '../secrets/service.ts'
import { Vault } from '../secrets/vault.ts'
import { type TestDb, testDb } from '../test-support/db.ts'
import { buildServer } from './server.ts'

// Why: these routes hold a person's whole mailbox. A consent callback that took a forged or replayed state would bind
// someone else's account to the tenant; an agent token that got through would send mail as the person; a refresh
// that broke or leaked (or one tenant reading with another's token) fails silently until the screen is empty. Google
// here is a local fake: nothing reaches google.com, no real mail is read or sent.

const CANARY = 'dr-canary-google-7c2e9b41d0a3'
const CLIENT_SECRET = `cs-${CANARY}`
const CLIENT_ID = 'devrounds-test.apps.googleusercontent.com'
const ALL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/meetings.space.readonly',
]
const THREAD = 't1abcdef01'
const tenantWide = { project: null, environment: 'default' }

let t: TestDb
const vault = new Vault(kekFromBytes(randomBytes(32)))
let app: ReturnType<typeof buildServer>
let fake: Server
let base: string
// What the fake received; the scenario rides in every code and token, so each test's tenant gets its own account.
const seen: { scenario: string; method: string; path: string; auth: string; body: Record<string, string> }[] = []
// The PKCE challenge of each consent's code, as the fake's authorization page would have kept it.
const challenges = new Map<string, string>()
// Access tokens handed out per scenario.
const issued = new Map<string, number>()
const answers: string[] = []

const json = (status: number, body: unknown) => ({ status, body })
const scenarioOf = (value: string) => value.split('-').at(-1) ?? ''

function token(scenario: string): string {
  const n = (issued.get(scenario) ?? 0) + 1
  issued.set(scenario, n)
  return `at-${n}-${scenario}`
}

function google(method: string, path: string, auth: string, body: Record<string, string>) {
  if (path === '/oauth/token') {
    if (body.client_secret !== CLIENT_SECRET) return json(401, { error: 'invalid_client' })
    if (body.grant_type === 'authorization_code') {
      const scenario = scenarioOf(body.code ?? '')
      const challenge = createHash('sha256')
        .update(body.code_verifier ?? '')
        .digest('base64url')
      if (challenges.get(body.code ?? '') !== challenge) return json(400, { error: 'invalid_grant' })
      return json(200, {
        access_token: token(scenario),
        // An access token already inside the engine's margin: the first read refreshes it.
        expires_in: scenario === 'short' || scenario === 'revoked' ? 30 : 3600,
        ...(scenario === 'norefresh' ? {} : { refresh_token: `rt-${CANARY}-${scenario}` }),
        scope: (scenario === 'noscope' ? ALL_SCOPES.slice(0, 1) : ALL_SCOPES).join(' '),
      })
    }
    const scenario = scenarioOf(body.refresh_token ?? '')
    if (scenario === 'revoked') {
      return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' })
    }
    return json(200, { access_token: token(scenario), expires_in: 3600, scope: ALL_SCOPES.join(' ') })
  }
  const scenario = scenarioOf(auth)
  // The first token of `stale` is refused by the mail API (after the consent read the profile) as if revoked behind
  // the engine's back.
  const stale = auth === 'Bearer at-1-stale' && path !== '/gmail/profile'
  if (stale || !auth.startsWith('Bearer at-')) return json(401, { error: { message: 'bad' } })
  const message = (id: string, from: string, labels: string[], text: string) => ({
    id,
    threadId: THREAD,
    labelIds: labels,
    internalDate: '1764583200000',
    snippet: text,
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'From', value: from },
        { name: 'To', value: `${scenario}@example.com, Caio <caio@example.com>` },
        { name: 'Subject', value: 'Quarterly numbers' },
        { name: 'Message-ID', value: `<${id}@mail.example.com>` },
      ],
      parts: [{ mimeType: 'text/plain', body: { data: Buffer.from(text).toString('base64url') } }],
    },
  })
  if (method === 'GET' && path === '/gmail/profile') return json(200, { emailAddress: `${scenario}@example.com` })
  if (method === 'GET' && path === '/gmail/labels') {
    return json(200, {
      labels: [
        { id: 'INBOX', type: 'system' },
        { id: 'Label_7', name: 'Clients', type: 'user' },
      ],
    })
  }
  if (method === 'GET' && path === '/gmail/threads') {
    return json(200, { threads: [{ id: THREAD }], resultSizeEstimate: 1 })
  }
  if (method === 'GET' && path === `/gmail/threads/${THREAD}`) {
    return json(200, {
      id: THREAD,
      messages: [
        message('m1', 'Bia Souza <bia@example.com>', ['INBOX', 'UNREAD'], 'Numbers attached.'),
        message('m2', `Me <${scenario}@example.com>`, ['SENT'], 'Thanks!'),
      ],
    })
  }
  if (method === 'POST' && path === `/gmail/threads/${THREAD}/modify`) return json(200, { id: THREAD })
  if (method === 'POST' && path === '/gmail/messages/send') return json(200, { id: 'sent1', threadId: THREAD })
  if (method === 'GET' && path === '/calendar/calendars/primary/events') return json(200, { items: [] })
  return json(404, { error: { message: `no route ${method} ${path}` } })
}

before(async () => {
  t = await testDb()
  app = buildServer({ db: t.db, logger: false, vault })
  await app.ready()
  fake = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake')
      const form = (req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')
      const body: Record<string, string> =
        raw === ''
          ? {}
          : form
            ? Object.fromEntries(new URLSearchParams(raw))
            : (JSON.parse(raw) as Record<string, string>)
      const auth = req.headers.authorization ?? ''
      const scenario = scenarioOf(auth || body.code || body.refresh_token || '')
      seen.push({ scenario, method: req.method ?? '', path: url.pathname, auth, body })
      const answer = google(req.method ?? '', url.pathname, auth, body)
      res.writeHead(answer.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(answer.body))
    })
  })
  await new Promise<void>((done) => fake.listen(0, '127.0.0.1', done))
  base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
})

after(async () => {
  for (const answer of answers) assert.ok(!answer.includes(CANARY), 'a route answered with a Google credential')
  for (const answer of answers) assert.ok(!/at-\d+-/.test(answer), 'a route answered with an access token')
  await app.close()
  fake.close()
})

const settings = () => ({
  client_id: CLIENT_ID,
  auth_url: `${base}/auth`,
  oauth_url: `${base}/oauth`,
  gmail_url: `${base}/gmail`,
  calendar_url: `${base}/calendar`,
})

async function setup(opts: { configure?: boolean } = {}) {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const bearer = async (kind: 'human' | 'agent') => `Bearer ${await createToken(t.admin, tenant.tenantId, kind, kind)}`
  if (opts.configure !== false) {
    await setProvider(human, 'mail-calendar', 'google', { config: settings() })
    await setSecret(human, vault, { name: 'google-client-secret', scope: tenantWide, value: CLIENT_SECRET })
    await grantSecret(human, 'google-client-secret', tenantWide, { provider: 'google' })
  }
  const member = await bearer('human')
  const agent = await bearer('agent')
  const call = async (authorization: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) => {
    const res = await app.inject({
      method,
      url: `/api/mail-calendar${url}`,
      headers: { authorization, ...(method === 'GET' ? {} : { 'x-devrounds-action': 'test' }) },
      ...(payload ? { payload } : {}),
    })
    answers.push(res.body)
    return res
  }
  /** The consent as the browser does it: start, Google's page (the fake keeps the challenge), the callback. */
  const connect = async (scenario: string) => {
    const start = await call(member, 'POST', '/consent')
    assert.equal(start.statusCode, 200, start.body)
    const url = new URL(start.json().url)
    const state = url.searchParams.get('state') ?? ''
    challenges.set(`code-${scenario}`, url.searchParams.get('code_challenge') ?? '')
    const back = await callback(state, `code-${scenario}`)
    return { url, state, back }
  }
  return { human, member, agent, call, connect }
}

async function callback(state: string, code: string) {
  const res = await app.inject({
    method: 'GET',
    url: `/api/mail-calendar/consent/callback?${new URLSearchParams({ state, code, scope: ALL_SCOPES.join(' ') })}`,
  })
  answers.push(res.body)
  return res
}

const sent = (scenario: string) => seen.filter((s) => s.scenario === scenario)
const refreshes = (scenario: string) => sent(scenario).filter((s) => s.body.grant_type === 'refresh_token')

test('the status names each missing piece with its fix before a consent can start, asking Google nothing', async () => {
  const s = await setup({ configure: false })
  const asked = seen.length
  const status = async () => (await s.call(s.member, 'GET', '/')).json()
  assert.equal((await status()).state, 'unconfigured')
  assert.match((await status()).reason, /client id.*provider set mail-calendar\/google --config client_id=/)
  await setProvider(s.human, 'mail-calendar', 'google', { config: settings() })
  assert.match((await status()).reason, /google-client-secret is not set or not granted to provider google/)
  assert.equal((await s.call(s.member, 'POST', '/consent')).json().code, 'DR315')
  await setSecret(s.human, vault, { name: 'google-client-secret', scope: tenantWide, value: CLIENT_SECRET })
  await grantSecret(s.human, 'google-client-secret', tenantWide, { provider: 'google' })
  const ready = await status()
  assert.deepEqual([ready.state, ready.ready], ['disconnected', false])
  assert.match(ready.reason, /no account is connected/)
  assert.equal((await s.call(s.member, 'GET', '/mail/boxes')).json().code, 'DR315')
  // A redirect over plain http to another machine would carry the code in clear.
  await assert.rejects(
    async () =>
      setProvider(s.human, 'mail-calendar', 'google', {
        config: { ...settings(), redirect_uri: 'http://devrounds.example.com/cb' },
      }),
    { code: 'DR101' },
  )
  assert.equal(seen.length, asked)
})

test('the consent is a human click, sends PKCE S256, and its state works once; a forged state does nothing', async () => {
  const s = await setup()
  assert.equal((await s.call(s.agent, 'POST', '/consent')).json().code, 'DR453')

  const forged = await callback('not-a-state', 'code-pkce')
  assert.equal(forged.json().code, 'DR201', forged.body)
  assert.equal(sent('pkce').length, 0)

  const { url, state, back } = await s.connect('pkce')
  assert.equal(url.origin + url.pathname, `${base}/auth`)
  assert.deepEqual(
    ['client_id', 'response_type', 'code_challenge_method', 'access_type', 'prompt'].map((k) =>
      url.searchParams.get(k),
    ),
    [CLIENT_ID, 'code', 'S256', 'offline', 'consent'],
  )
  assert.deepEqual(url.searchParams.get('scope')?.split(' '), ALL_SCOPES)
  assert.equal(back.statusCode, 303, back.body)
  assert.equal(back.headers.location, '/#/mail')
  // The fake checked sha256(verifier) against the challenge; the verifier went in the form, never in the URL.
  const exchange = sent('pkce').find((x) => x.body.grant_type === 'authorization_code')
  assert.ok(exchange && /^[\w-]{43,128}$/.test(exchange.body.code_verifier ?? ''))
  assert.ok(!url.toString().includes(exchange.body.code_verifier ?? '?'))

  const status = (await s.call(s.member, 'GET', '/')).json()
  assert.deepEqual([status.state, status.account, status.consentError], ['connected', 'pkce@example.com', null])

  const replayed = await callback(state, 'code-pkce')
  assert.equal(replayed.json().code, 'DR201')
  assert.equal(sent('pkce').filter((x) => x.body.grant_type === 'authorization_code').length, 1)
})

test('a grant missing a scope or a refresh token is not kept, and the screen says why', async () => {
  for (const [scenario, why] of [
    ['noscope', /left out https:\/\/www.googleapis.com\/auth\/calendar.readonly/],
    ['norefresh', /no refresh token/],
  ] as const) {
    const s = await setup()
    const { back } = await s.connect(scenario)
    assert.equal(back.statusCode, 303, back.body)
    const status = (await s.call(s.member, 'GET', '/')).json()
    assert.equal(status.state, 'disconnected', scenario)
    assert.match(status.consentError, why)
  }
})

test('an ending access token is refreshed once, a refused one retried once, and a revoked login stops at DR315', async () => {
  const short = await setup()
  await short.connect('short')
  for (let i = 0; i < 2; i++) {
    const boxes = await short.call(short.member, 'GET', '/mail/boxes')
    assert.equal(boxes.statusCode, 200, boxes.body)
    assert.deepEqual(
      boxes.json().boxes.map((b: { id: string }) => b.id),
      ['inbox', 'unread', 'starred', 'primary', 'sent', 'all', 'Label_7'],
    )
  }
  assert.equal(refreshes('short').length, 1)
  assert.equal(refreshes('short')[0]?.body.refresh_token, `rt-${CANARY}-short`)

  const stale = await setup()
  await stale.connect('stale')
  const page = await stale.call(stale.member, 'GET', `/mail/threads?box=inbox`)
  assert.equal(page.statusCode, 200, page.body)
  assert.equal(page.json().threads[0].subject, 'Quarterly numbers')
  assert.equal(refreshes('stale').length, 1)
  assert.ok(sent('stale').some((x) => x.auth === 'Bearer at-2-stale'))

  const revoked = await setup()
  await revoked.connect('revoked')
  const refused = await revoked.call(revoked.member, 'GET', '/mail/boxes')
  assert.equal(refused.json().code, 'DR315', refused.body)
  const status = (await revoked.call(revoked.member, 'GET', '/')).json()
  assert.equal(status.state, 'rejected')
  assert.match(status.reason, /invalid_grant.*connects the account again/)
  const before = sent('revoked').length
  assert.equal((await revoked.call(revoked.member, 'GET', '/calendar/events?from=0&to=86400000')).json().code, 'DR315')
  assert.equal(sent('revoked').length, before)
})

test('only a human changes mail or replies; each is audited and the reply threads into the conversation', async () => {
  const s = await setup()
  await s.connect('writes')
  const before = sent('writes').length
  for (const [method, url, body] of [
    ['POST', `/mail/threads/${THREAD}/changes`, { change: 'archive' }],
    ['POST', `/mail/threads/${THREAD}/replies`, { text: 'hi' }],
    ['DELETE', '/consent', undefined],
  ] as const) {
    const refused = await s.call(s.agent, method, url, body)
    assert.equal(refused.json().code, 'DR453', `${url}: ${refused.body}`)
  }
  assert.equal(sent('writes').length, before)

  const thread = await s.call(s.agent, 'GET', `/mail/threads/${THREAD}`)
  assert.equal(thread.statusCode, 200, thread.body)
  assert.deepEqual(
    thread.json().messages.map((m: { from: string; text: string }) => [m.from, m.text]),
    [
      ['Bia Souza', 'Numbers attached.'],
      ['Me', 'Thanks!'],
    ],
  )

  const archived = await s.call(s.member, 'POST', `/mail/threads/${THREAD}/changes`, { change: 'archive' })
  assert.equal(archived.statusCode, 200, archived.body)
  const modify = sent('writes').find((x) => x.path.endsWith('/modify'))
  assert.deepEqual(modify?.body, { removeLabelIds: ['INBOX'] })

  const replied = await s.call(s.member, 'POST', `/mail/threads/${THREAD}/replies`, {
    text: 'Olá, obrigado',
    all: true,
  })
  assert.equal(replied.statusCode, 200, replied.body)
  const send = sent('writes').find((x) => x.path === '/gmail/messages/send')
  assert.equal(send?.body.threadId, THREAD)
  const mime = Buffer.from(send?.body.raw ?? '', 'base64url').toString('utf8')
  // To the last message someone else sent; reply-all adds the others but never the account itself.
  assert.match(mime, /^To: Bia Souza <bia@example.com>\r\n/)
  assert.match(mime, /\r\nCc: Caio <caio@example.com>\r\n/)
  assert.match(mime, /\r\nSubject: Re: Quarterly numbers\r\n/)
  assert.match(mime, /\r\nIn-Reply-To: <m1@mail.example.com>\r\n/)
  assert.ok(mime.includes(Buffer.from('Olá, obrigado').toString('base64')))

  // The agent's attempts were refused before the engine was asked; the consent and each write are one row each.
  const calls = await listHubCalls(s.human, { limit: 20 })
  assert.deepEqual(calls.map((c) => [c.tool, c.risk, c.outcome, c.member]).reverse(), [
    ['google_connect', 'write-internal', 'ok', 'human'],
    ['google_mail_modify', 'write-internal', 'ok', 'human'],
    ['google_mail_reply', 'publish-external', 'ok', 'human'],
  ])
  assert.ok(!JSON.stringify(calls).includes('obrigado'))
})

test('tenants never share a login: each reads with its own token and a consent connects only its own tenant', async () => {
  const a = await setup()
  const b = await setup()
  await a.connect('tenanta')
  assert.equal((await b.call(b.member, 'GET', '/')).json().state, 'disconnected')
  assert.equal((await b.call(b.member, 'GET', '/mail/boxes')).json().code, 'DR315')
  await b.connect('tenantb')
  assert.equal((await a.call(a.member, 'GET', '/mail/boxes')).json().account, 'tenanta@example.com')
  assert.equal((await b.call(b.member, 'GET', '/mail/boxes')).json().account, 'tenantb@example.com')
  assert.ok(
    sent('tenantb').every((x) => !x.auth.includes('tenanta') && !(x.body.refresh_token ?? '').includes('tenanta')),
  )
})
