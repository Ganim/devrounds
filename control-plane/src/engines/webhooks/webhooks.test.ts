import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { sql } from 'kysely'
import { buildServer } from '../../api/server.ts'
import { createToken } from '../../auth/tokens.ts'
import { putFlow } from '../../flows/service.ts'
import type { Ctx } from '../../planning/resolve.ts'
import { addTask, createProject } from '../../planning/service.ts'
import { signBody } from '../../providers/github/webhooks.ts'
import { handleRelay, MemoryRelayStore, type RelayEnv } from '../../providers/webhook-relay/worker/relay.ts'
import { kekFromBytes } from '../../secrets/kek.ts'
import { grantSecret, setSecret } from '../../secrets/service.ts'
import { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { type TestDb, testDb } from '../../test-support/db.ts'
import { setProvider } from '../hub/settings.ts'
import { WebhookLoop } from './loop.ts'
import { linkRepo, webhookStatus } from './service.ts'
import { putTrigger } from './triggers.ts'

// The intake end to end with fakes only: the real relay handler (the Worker's) behind a local server, signed fake
// deliveries, a fake code host API for the reconciliation. The control plane opens no route for deliveries; it pulls.

const WEBHOOK_SECRET = 'dr-test-webhook-secret-3f1a'
const RELAY_TOKEN = 'dr-test-relay-token-9b2c'
const tenantWide = { project: null, environment: 'default' }
const REPO = 'acme/app'

const listen = async (server: Server) => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
const readBody = async (req: IncomingMessage) => {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

let t: TestDb
const vault = new Vault(kekFromBytes(randomBytes(32)))
const servers: Server[] = []
const warnings: string[] = []
const loop = () =>
  new WebhookLoop({
    db: t.db,
    vault,
    log: { warn: (_data, message) => warnings.push(message), error: (_data, message) => warnings.push(message) },
  })

before(async () => {
  t = await testDb()
})

after(() => {
  for (const s of servers) s.close()
})

// The fake code host: open pull requests, single pull requests and check suites per sha, all mutable by a test.
type FakeHost = {
  open: Record<string, unknown>[]
  pulls: Record<number, Record<string, unknown>>
  suites: Record<string, { id: number; status: string; conclusion: string | null }[]>
}

// A tenant with project alpha (task T-1), a relay and a code host fake, both providers set up with vault secrets,
// acme/app linked to alpha, a flow that holds its run open, and a trigger on failed CI.
async function setup() {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(human, { key: 'alpha', name: 'Alpha' })
  await addTask(human, { projectKey: 'alpha', key: 'T-1', title: 'ship it' })
  await putFlow(human, 'alpha', {
    key: 'fix-ci',
    start: 'hold',
    nodes: { hold: { kind: 'wait', duration_s: 3600, next: { done: 'end' } }, end: { kind: 'finish' } },
  })

  const store = new MemoryRelayStore()
  const env: RelayEnv = { WEBHOOK_SECRET, RELAY_TOKEN }
  const relay = createServer(async (req, res) => {
    const body = await readBody(req)
    const answer = await handleRelay(
      new Request(`http://relay${req.url}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: req.method === 'GET' ? undefined : body,
      }),
      env,
      store,
    )
    res.writeHead(answer.status, { 'content-type': 'application/json' })
    res.end(Buffer.from(await answer.arrayBuffer()))
  })
  servers.push(relay)
  const relayUrl = await listen(relay)

  const host: FakeHost = { open: [], pulls: {}, suites: {} }
  const hostSeen: string[] = []
  const api = createServer((req, res) => {
    hostSeen.push(`${req.method} ${req.url} ${req.headers.authorization}`)
    const url = new URL(req.url ?? '/', 'http://host')
    const suites = url.pathname.match(/^\/repos\/acme\/app\/commits\/([^/]+)\/check-suites$/)
    const pull = url.pathname.match(/^\/repos\/acme\/app\/pulls\/(\d+)$/)
    const body =
      url.pathname === '/repos/acme/app/pulls'
        ? host.open
        : suites
          ? { check_suites: host.suites[suites[1]] ?? [] }
          : pull
            ? host.pulls[Number(pull[1])]
            : undefined
    res.writeHead(body === undefined ? 404 : 200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body ?? { message: 'Not Found' }))
  })
  servers.push(api)
  const hostUrl = await listen(api)

  await setSecret(human, vault, { name: 'github-webhook-secret', scope: tenantWide, value: WEBHOOK_SECRET })
  await grantSecret(human, 'github-webhook-secret', tenantWide, { provider: 'github' })
  await setSecret(human, vault, { name: 'github-token', scope: tenantWide, value: 'pat-fake-token-0001' })
  await grantSecret(human, 'github-token', tenantWide, { provider: 'github' })
  await setSecret(human, vault, { name: 'webhook-relay-token', scope: tenantWide, value: RELAY_TOKEN })
  await grantSecret(human, 'webhook-relay-token', tenantWide, { provider: 'relay' })
  await setProvider(human, 'webhooks', 'relay', { config: { url: relayUrl } })
  await setProvider(human, 'vcs', 'github', { config: { url: hostUrl } })
  await linkRepo(human, { provider: 'github', repo: REPO, project: 'alpha' })
  await putTrigger(human, 'alpha', {
    key: 'red-ci',
    flow: 'fix-ci',
    on: { provider: 'github', event: 'check_suite', actions: ['completed'], where: { conclusion: 'failure' } },
    task: 'T-1',
    throttle_per_h: 2,
  })

  // What the code host would POST to the relay; `secret` other than the webhook secret is a forgery.
  const deliver = (event: string, payload: unknown, opts: { id?: string; secret?: string } = {}) => {
    const body = JSON.stringify(payload)
    return fetch(`${relayUrl}/hooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-github-delivery': opts.id ?? randomUUID(),
        'x-hub-signature-256': signBody(body, opts.secret ?? WEBHOOK_SECRET),
      },
      body,
    })
  }
  const inTenant = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(t.db, tenant.tenantId, fn)
  return { tenant, human, store, relayUrl, host, hostSeen, deliver, inTenant }
}

const pullJson = (number: number, sha: string, extra: Record<string, unknown> = {}) => ({
  number,
  title: `change ${number}`,
  state: 'open',
  draft: false,
  head: { ref: `feature-${number}`, sha },
  base: { ref: 'main' },
  updated_at: '2026-11-28T10:00:00Z',
  ...extra,
})
const repository = { full_name: REPO }
const suiteEvent = (number: number, sha: string, id: number, conclusion: string) => ({
  action: 'completed',
  repository,
  check_suite: { id, head_sha: sha, status: 'completed', conclusion, pull_requests: [{ number }] },
})

test('deliveries are pulled, verified again, stored once and routed to a flow; the relay is never trusted', async () => {
  const s = await setup()
  // The relay itself refuses a bad signature and an unauthenticated pull.
  assert.equal((await s.deliver('pull_request', { action: 'opened' }, { secret: 'wrong' })).status, 401)
  assert.equal((await fetch(`${s.relayUrl}/deliveries`)).status, 401)

  const opened = randomUUID()
  assert.equal(
    (
      await s.deliver(
        'pull_request',
        { action: 'opened', repository, pull_request: pullJson(7, 'aaa1') },
        { id: opened },
      )
    ).status,
    202,
  )
  assert.equal((await s.deliver('check_suite', suiteEvent(7, 'aaa1', 11, 'failure'))).status, 202)
  await loop().pullOnce()
  assert.equal(s.store.size, 0, 'acknowledged after storing')

  // The relay hands the same delivery again (an ack lost): stored once.
  await s.deliver('pull_request', { action: 'opened', repository, pull_request: pullJson(7, 'aaa1') }, { id: opened })
  // A delivery the relay made up (it does not hold the vault's secret): kept, not applied or routed.
  await s.store.put({
    id: 'github:forged-1',
    source: 'github',
    received_at: new Date().toISOString(),
    headers: {
      'x-github-event': 'check_suite',
      'x-github-delivery': 'forged-1',
      'x-hub-signature-256': signBody('{}', 'relay-only-secret'),
    },
    body: Buffer.from(JSON.stringify(suiteEvent(7, 'aaa1', 12, 'failure'))).toString('base64'),
  })
  await loop().pullOnce()

  const rows = await s.inTenant((trx) =>
    trx
      .selectFrom('webhook_deliveries')
      .select(['delivery_id', 'event', 'signature_ok'])
      .orderBy('pulled_at')
      .execute(),
  )
  assert.equal(rows.length, 3)
  assert.equal(rows.filter((r) => r.delivery_id === opened).length, 1)
  assert.deepEqual(
    rows.find((r) => r.delivery_id === 'forged-1'),
    { delivery_id: 'forged-1', event: 'check_suite', signature_ok: false },
  )
  const pr = await s.inTenant((trx) =>
    trx.selectFrom('pull_requests').selectAll().where('number', '=', 7).executeTakeFirstOrThrow(),
  )
  assert.equal(pr.state, 'open')
  assert.equal(pr.ci, 'failure')
  const fires = await s.inTenant((trx) => trx.selectFrom('trigger_fires').select(['outcome', 'subject']).execute())
  assert.deepEqual(fires, [{ outcome: 'started', subject: `github:${REPO}#7` }])
  const runs = await s.inTenant((trx) => trx.selectFrom('flow_runs').select(['state', 'source_key']).execute())
  assert.deepEqual(runs, [{ state: 'running', source_key: `github:${REPO}#7` }])

  // No route for a code host to deliver to.
  const app = buildServer({ db: t.db, logger: false, vault })
  try {
    const inbound = await app.inject({ method: 'POST', url: '/api/hooks/github', payload: {} })
    assert.equal(inbound.statusCode, 404)
  } finally {
    await app.close()
  }
})

test('a trigger fires at most throttle_per_h times an hour per pull request; a live run is not started again', async () => {
  const s = await setup()
  await s.deliver('pull_request', { action: 'opened', repository, pull_request: pullJson(9, 'bbb1') })
  for (const id of [21, 22, 23]) await s.deliver('check_suite', suiteEvent(9, 'bbb1', id, 'failure'))
  await loop().pullOnce()
  const fires = await s.inTenant((trx) =>
    trx.selectFrom('trigger_fires').select('outcome').orderBy('at').orderBy('id').execute(),
  )
  assert.deepEqual(
    fires.map((f) => f.outcome),
    ['started', 'running', 'throttled'],
  )
})

test('reconciliation makes up a dropped CI result and a dropped close', async () => {
  const s = await setup()
  // Known: #7 and #8 open, no CI result yet, from their opened deliveries.
  await s.deliver('pull_request', { action: 'opened', repository, pull_request: pullJson(7, 'c7') })
  await s.deliver('pull_request', { action: 'opened', repository, pull_request: pullJson(8, 'c8') })
  await loop().pullOnce()
  // Then, with every delivery lost: #7 merged, #8's CI failed.
  s.host.open = [pullJson(8, 'c8')]
  s.host.pulls[7] = pullJson(7, 'c7', { state: 'closed', merged: true, updated_at: '2026-11-28T11:00:00Z' })
  s.host.suites.c8 = [{ id: 81, status: 'completed', conclusion: 'failure' }]
  await loop().reconcileOnce()

  const prs = await s.inTenant((trx) =>
    trx.selectFrom('pull_requests').select(['number', 'state', 'ci']).orderBy('number').execute(),
  )
  assert.deepEqual(prs, [
    { number: 7, state: 'merged', ci: null },
    { number: 8, state: 'open', ci: 'failure' },
  ])
  const fires = await s.inTenant((trx) => trx.selectFrom('trigger_fires').select(['outcome', 'subject']).execute())
  assert.deepEqual(fires, [{ outcome: 'started', subject: `github:${REPO}#8` }])
  assert.ok(s.hostSeen.every((line) => line.endsWith('Bearer pat-fake-token-0001')))

  // A second pass over the same state stores nothing new.
  const before = await s.inTenant((trx) => trx.selectFrom('webhook_deliveries').select('id').execute())
  await loop().reconcileOnce()
  const after = await s.inTenant((trx) => trx.selectFrom('webhook_deliveries').select('id').execute())
  assert.equal(after.length, before.length)
})

// Why: the pull requests view (P5-T19) reads only this route, so a fact the intake stops storing, a flow run it stops
// finding or another tenant's pull request it shows would go unnoticed on the page.
test('GET /pull-requests shows labels, behind, page, checks and flow runs, by state and repository, per tenant', async () => {
  const s = await setup()
  const other = await setup()
  await linkRepo(s.human, { provider: 'github', repo: 'acme/lib', project: 'alpha' })
  const url = 'https://github.com/acme/app/pull/7'
  const behind = { labels: [{ name: 'ready' }, { name: 'area: api' }], mergeable_state: 'behind', html_url: url }
  await s.deliver('pull_request', { action: 'opened', repository, pull_request: pullJson(7, 'd1', behind) })
  await s.deliver('check_suite', suiteEvent(7, 'd1', 71, 'failure'))
  await s.deliver('pull_request', {
    action: 'opened',
    repository: { full_name: 'acme/lib' },
    pull_request: pullJson(3, 'e1'),
  })
  await loop().pullOnce()
  await other.deliver('pull_request', { action: 'opened', repository, pull_request: pullJson(7, 'f1') })
  await loop().pullOnce()

  const app = buildServer({ db: t.db, logger: false, vault })
  try {
    const token = await createToken(t.admin, s.tenant.tenantId, 'human', 'human')
    const get = async (path: string, as = token) => {
      const res = await app.inject({ method: 'GET', url: path, headers: { authorization: `Bearer ${as}` } })
      return { status: res.statusCode, body: res.json() }
    }
    const list = await get('/api/projects/alpha/pull-requests?repo=acme/app')
    assert.equal(list.status, 200)
    assert.equal(list.body.pullRequests.length, 1)
    const pr = list.body.pullRequests[0]
    assert.deepEqual(
      {
        number: pr.number,
        labels: pr.labels,
        behind: pr.behind,
        url: pr.url,
        ci: pr.ci,
        checks: pr.checks,
        lastEvent: pr.lastEvent,
        flowRuns: pr.flowRuns.map((f: { flow: string; state: string }) => [f.flow, f.state]),
      },
      {
        number: 7,
        labels: ['ready', 'area: api'],
        behind: true,
        url,
        ci: 'failure',
        checks: { success: 0, failure: 1, pending: 0 },
        lastEvent: { event: 'check_suite', action: 'completed', origin: 'relay' },
        flowRuns: [['fix-ci', 'running']],
      },
    )
    assert.deepEqual(
      (await get('/api/projects/alpha/pull-requests?state=all')).body.pullRequests.map(
        (p: { repo: string; number: number }) => `${p.repo}#${p.number}`,
      ),
      ['acme/lib#3', 'acme/app#7'],
    )
    assert.equal((await get('/api/projects/alpha/pull-requests?state=merged')).body.pullRequests.length, 0)

    const detail = await get(`/api/projects/alpha/pull-requests/${pr.id}`)
    assert.equal(detail.status, 200)
    assert.deepEqual(detail.body.pullRequest, pr)
    // Another tenant's own pull request #7 of the same repository is not this one: not found, never forbidden.
    const otherToken = await createToken(t.admin, other.tenant.tenantId, 'human', 'human')
    const crossed = await get(`/api/projects/alpha/pull-requests/${pr.id}`, otherToken)
    assert.equal(crossed.status, 404)
    assert.equal(crossed.body.code, 'DR201')
    assert.equal((await get('/api/projects/alpha/pull-requests/not-a-uuid')).body.code, 'DR201')

    // A new head is how a branch takes its base: "behind" is unknown again until the host says.
    await s.deliver('pull_request', {
      action: 'synchronize',
      repository,
      pull_request: pullJson(7, 'd2', { ...behind, mergeable_state: 'unknown', updated_at: '2026-11-28T12:00:00Z' }),
    })
    await loop().pullOnce()
    const moved = (await get(`/api/projects/alpha/pull-requests/${pr.id}`)).body.pullRequest
    assert.equal(moved.behind, null)
    assert.equal(moved.ci, null)
  } finally {
    await app.close()
  }
})

test('the timer reconciles a tenant whose last pass is a period old, even right after a restart; status shows a stop', async () => {
  const s = await setup()
  const ctx = { db: t.db, tenantId: s.tenant.tenantId }
  const passes = () => s.hostSeen.filter((line) => line.startsWith('GET /repos/acme/app/pulls?')).length
  // Never reconciled: due on the first check of a fresh loop, without waiting a period.
  await loop().reconcileDue()
  assert.equal(passes(), 1)
  assert.equal((await webhookStatus(ctx)).reconcile.overdue, false)
  // Just reconciled: a new loop (serve restarted) does not reconcile again.
  await loop().reconcileDue()
  assert.equal(passes(), 1)
  // Last pass 25 min ago: due, and two periods late reads as overdue until it runs.
  await s.inTenant((trx) =>
    trx.updateTable('webhook_status').set({ last_reconcile_at: sql<Date>`now() - interval '25 minutes'` }).execute(),
  )
  assert.equal((await webhookStatus(ctx)).reconcile.overdue, true)
  await loop().reconcileDue()
  assert.equal(passes(), 2)
  assert.equal((await webhookStatus(ctx)).reconcile.overdue, false)
})
