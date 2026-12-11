import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { sql } from 'kysely'
import { buildServer } from '../../api/server.ts'
import { createToken } from '../../auth/tokens.ts'
import { wakeDueFlowWaits } from '../../flows/engine.ts'
import { putFlow } from '../../flows/service.ts'
import type { Ctx } from '../../planning/resolve.ts'
import { addTask, createProject } from '../../planning/service.ts'
import { signBody } from '../../providers/github/webhooks.ts'
import { handleRelay, MemoryRelayStore, type RelayEnv } from '../../providers/webhook-relay/worker/relay.ts'
import { kekFromBytes } from '../../secrets/kek.ts'
import { grantSecret, setSecret } from '../../secrets/service.ts'
import { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { isolatedTestDb, type TestDb } from '../../test-support/db.ts'
import { setProvider } from '../hub/settings.ts'
import { WebhookLoop } from './loop.ts'
import { linkRepo, webhookStatus } from './service.ts'
import { fireDueTriggers, putTrigger, setTriggerEnabled } from './triggers.ts'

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
  // Its own database: fireDueTriggers and wakeDueFlowWaits read every tenant and lock each row with skip locked. In
  // the shared database another file's scheduler tick (scheduler.test.ts at now + 31 s) or wake (engine.test.ts at
  // now + 61 s) started this file's debounced fire early, or held its run while the test's own call skipped it (F-0043).
  t = await isolatedTestDb('webhooks')
})

after(() => {
  for (const s of servers) s.close()
})

// The fake code host: open pull requests, single pull requests and check suites per sha, all mutable by a test.
type FakeHost = {
  open: Record<string, unknown>[]
  pulls: Record<number, Record<string, unknown>>
  suites: Record<string, { id: number; status: string; conclusion: string | null }[]>
  // The review graph (GraphQL) of the open pull requests; none answers 404, like a host without it.
  graph?: Record<string, unknown>[]
}

// A tenant with project alpha (task T-1), a relay and a code host fake, both providers set up with vault secrets,
// acme/app linked to alpha, a flow that holds its run open, and a trigger on failed CI. The human holds a token: a
// trigger fires only for an active member (triggers.ts ensureMemberActive).
async function setup() {
  const tenant = await t.newTenant()
  await createToken(t.admin, tenant.tenantId, 'human', 'human')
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
      url.pathname === '/graphql' && host.graph
        ? { data: { repository: { pullRequests: { nodes: host.graph } } } }
        : url.pathname === '/repos/acme/app/pulls'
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

test('a backlog bigger than the answer cap drains in several answers instead of failing the pull forever (F-0106)', async () => {
  const s = await setup()
  // 8 deliveries of ~800 KB: together over the 4 MiB the control plane reads from one answer.
  const body = Buffer.alloc(600_000, 'x').toString('base64')
  for (let i = 0; i < 8; i++) {
    await s.store.put({
      id: `github:big-${i}`,
      source: 'github',
      received_at: new Date(Date.now() + i).toISOString(),
      headers: { 'x-github-event': 'ping', 'x-github-delivery': `big-${i}`, 'x-hub-signature-256': 'sha256=0' },
      body,
    })
  }
  await loop().pullOnce()
  assert.equal(s.store.size, 0)
  const status = await webhookStatus({ db: t.db, tenantId: s.tenant.tenantId })
  assert.equal(status.pull.error, null)
})

test('a trigger fires at most throttle_per_h times an hour per pull request; a live run is not started again', async () => {
  const s = await setup()
  await s.deliver('pull_request', { action: 'opened', repository, pull_request: pullJson(9, 'bbb1') })
  for (const id of [21, 22, 23]) await s.deliver('check_suite', suiteEvent(9, 'bbb1', id, 'failure'))
  await loop().pullOnce()
  const fires = await s.inTenant((trx) =>
    trx.selectFrom('trigger_fires').select('outcome').orderBy('at').orderBy('id').execute(),
  )
  // The second meets the live run and waits for it; it counts toward the throttle.
  assert.deepEqual(
    fires.map((f) => f.outcome),
    ['started', 'pending', 'throttled'],
  )
})

test('a fire over the throttle with nothing pending waits until the hour frees one, so its event is not lost', async () => {
  const s = await setup()
  await putFlow(s.human, 'alpha', { key: 'quick', start: 'end', nodes: { end: { kind: 'finish' } } })
  await putTrigger(s.human, 'alpha', {
    key: 'quick-red',
    flow: 'quick',
    on: { provider: 'github', event: 'check_suite', actions: ['completed'], where: { conclusion: 'failure' } },
    task: 'T-1',
    throttle_per_h: 2,
  })
  await s.deliver('pull_request', { action: 'opened', repository, pull_request: pullJson(7, 'eee1') })
  for (const id of [41, 42, 43]) await s.deliver('check_suite', suiteEvent(7, 'eee1', id, 'failure'))
  await loop().pullOnce()
  const fires = await s.inTenant((trx) =>
    trx
      .selectFrom('trigger_fires as f')
      .innerJoin('triggers as t', 't.id', 'f.trigger_id')
      .select(['f.outcome', 'f.at', 'f.due_at'])
      .where('t.key', '=', 'quick-red')
      .orderBy('f.at')
      .orderBy('f.id')
      .execute(),
  )
  // Each run ends at once, so the third meets no live run and no pending fire: it waits for the first to age out.
  assert.deepEqual(
    fires.map((f) => f.outcome),
    ['started', 'started', 'pending'],
  )
  const waitS = ((fires[2].due_at as Date).getTime() - fires[0].at.getTime()) / 1000
  assert.ok(waitS > 3590 && waitS < 3610, `due ${waitS} s after the first fire`)
})

test('a debounced fire waits, the newest supersedes; a due fire wakes a waiting run and starts once it ends', async () => {
  const s = await setup()
  const tick = (offsetS: number) => new Date(Date.now() + offsetS * 1000)
  const log = { warn() {}, error() {} }
  await putFlow(s.human, 'alpha', {
    key: 'round',
    start: 'recheck',
    nodes: {
      // A webhook-woken wait racing a plain timeout: whichever wakes first wins and the other is cancelled.
      recheck: { kind: 'race', branches: { ci: 'ci', timeout: 'timeout' }, next: { ci: 'end', timeout: 'end' } },
      ci: { kind: 'wait', duration_s: 900, wake_on_fire: true, next: { done: 'recheck', fired: 'recheck' } },
      timeout: { kind: 'wait', duration_s: 3600, next: { done: 'recheck' } },
      end: { kind: 'finish' },
    },
  })
  await putTrigger(s.human, 'alpha', {
    key: 'round-on-red',
    flow: 'round',
    on: { provider: 'github', event: 'check_suite', actions: ['completed'], where: { conclusion: 'failure' } },
    task: 'T-1',
    debounce_s: 5,
  })
  const roundFires = () =>
    s.inTenant((trx) =>
      trx
        .selectFrom('trigger_fires as f')
        .innerJoin('triggers as t', 't.id', 'f.trigger_id')
        .select('f.outcome')
        .where('t.key', '=', 'round-on-red')
        .orderBy('f.at')
        .orderBy('f.id')
        .execute()
        .then((rows) => rows.map((r) => r.outcome)),
    )
  const roundRuns = () =>
    s.inTenant((trx) =>
      trx
        .selectFrom('flow_runs')
        .select(['id', 'state', 'input'])
        .where('flow_key', '=', 'round')
        .orderBy('started_at')
        .execute(),
    )
  const beforeDeliveries = Date.now()
  await s.deliver('pull_request', { action: 'opened', repository, pull_request: pullJson(5, 'ddd1') })
  for (const id of [31, 32]) await s.deliver('check_suite', suiteEvent(5, 'ddd1', id, 'failure'))
  await loop().pullOnce()
  assert.deepEqual(await roundFires(), ['superseded', 'pending'])
  // The web's triggers page reads the debounce state from GET /triggers/:trigger: the pending fire with its due time.
  const app = buildServer({ db: t.db, logger: false, vault })
  try {
    const token = await createToken(t.admin, s.tenant.tenantId, 'human', 'human')
    const res = await app.inject({
      method: 'GET',
      url: '/api/projects/alpha/triggers/round-on-red',
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(res.statusCode, 200)
    const { trigger, fires } = res.json()
    assert.deepEqual([trigger.flowVersion, trigger.debounceS, trigger.pending], [1, 5, 1])
    assert.deepEqual(
      fires.map((f: { outcome: string; dueAt: string | null }) => [f.outcome, f.dueAt !== null]),
      [
        ['pending', true],
        ['superseded', true],
      ],
    )
    assert.equal(fires[0].delivery.event, 'check_suite')
    const missing = await app.inject({
      method: 'GET',
      url: '/api/projects/alpha/triggers/nope',
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(missing.json().code, 'DR201')
  } finally {
    await app.close()
  }
  // From before the deliveries: the debounce runs from each delivery, so this stays inside it however slow the steps
  // above were (11 s on linux-1 with its slice at MemoryMax, where now + 1 s had passed the due time).
  await fireDueTriggers(t.db, new Date(beforeDeliveries + 1000), log)
  assert.deepEqual(await roundRuns(), [], 'not due within the debounce')
  await fireDueTriggers(t.db, tick(10), log)
  assert.deepEqual(await roundFires(), ['superseded', 'started'])
  const [first] = await roundRuns()
  assert.equal(first.state, 'running')
  assert.equal((first.input as Record<string, string>).number, '5')
  assert.equal((first.input as Record<string, string>).ci, 'failure')

  // A new red while the run waits to recheck: the fire wakes the wait, the run ends, the fire starts the next run.
  await s.deliver('check_suite', suiteEvent(5, 'ddd1', 33, 'failure'))
  await loop().pullOnce()
  await wakeDueFlowWaits(t.db, tick(10), log)
  await fireDueTriggers(t.db, tick(10), log)
  assert.deepEqual(await roundFires(), ['superseded', 'started', 'started'])
  assert.deepEqual(
    (await roundRuns()).map((r) => r.state),
    ['done', 'running'],
  )
  const trail = await s.inTenant((trx) =>
    trx
      .selectFrom('flow_node_runs')
      .select(['node', 'outcome'])
      .where('flow_run_id', '=', first.id)
      .orderBy('seq')
      .execute(),
  )
  assert.deepEqual(
    trail.map((n) => `${n.node}:${n.outcome}`),
    ['recheck:ci', 'ci:fired', 'timeout:cancelled', 'end:done'],
  )
})

// Why: "Disparar agora" starts runs from the web in one click. It must replay the newest event for its pull request
// (a fire that started at once kept none), stay a human's, and refuse a paused trigger or one with nothing to replay.
test('"Disparar agora" replays the newest event as a due fire for its pull request; a human\'s, on a live trigger', async () => {
  const s = await setup()
  const app = buildServer({ db: t.db, logger: false, vault })
  try {
    const human = await createToken(t.admin, s.tenant.tenantId, 'human', 'human')
    const agent = await createToken(t.admin, s.tenant.tenantId, 'agent', 'agent')
    const fire = (token: string) =>
      app.inject({
        method: 'POST',
        url: '/api/projects/alpha/triggers/red-ci/fire',
        headers: { authorization: `Bearer ${token}`, 'x-devrounds-action': 'trigger.fire' },
      })
    assert.equal((await fire(human)).json().code, 'DR339')
    await s.deliver('pull_request', { action: 'opened', repository, pull_request: pullJson(9, 'bbb1') })
    await s.deliver('check_suite', suiteEvent(9, 'bbb1', 21, 'failure'))
    await loop().pullOnce()
    assert.equal((await fire(agent)).json().code, 'DR453')
    const fired = await fire(human)
    assert.equal(fired.statusCode, 200)
    const pending = await s.inTenant((trx) =>
      trx
        .selectFrom('trigger_fires')
        .select(['outcome', 'subject', 'pull_request_id', 'due_at'])
        .where('id', '=', fired.json().fire)
        .executeTakeFirstOrThrow(),
    )
    assert.equal(pending.outcome, 'pending')
    assert.equal(pending.subject, fired.json().subject)
    assert.notEqual(pending.pull_request_id, null)
    assert.notEqual(pending.due_at, null)
    // The detail screen's numbers count it: two fires, one started, latency from the delivery to the run.
    const detail = await app.inject({
      method: 'GET',
      url: '/api/projects/alpha/triggers/red-ci?days=7',
      headers: { authorization: `Bearer ${human}` },
    })
    const { stats } = detail.json()
    assert.deepEqual(
      [stats.days, stats.total, stats.occurrences, stats.byOutcome],
      [7, 2, 2, { started: 1, pending: 1 }],
    )
    assert.equal(stats.perDay.length, 7)
    assert.notEqual(stats.latencyP50Ms, null)
    assert.notEqual(stats.lastEventAt, null)
    assert.notEqual(stats.nextDueAt, null)
    const pause = await app.inject({
      method: 'POST',
      url: '/api/projects/alpha/triggers/red-ci/enabled',
      headers: { authorization: `Bearer ${human}`, 'x-devrounds-action': 'trigger.set' },
      payload: { enabled: false },
    })
    assert.equal(pause.statusCode, 200)
    assert.equal((await fire(human)).json().code, 'DR338')
  } finally {
    await app.close()
  }
})

// Why: a trigger's flow runs act as `updated_by`. Pausing must not move them to whoever clicked; resuming starts runs,
// so it is a human's and they then act as that human, never as a member who may have paused it on purpose.
test("pausing keeps the member a trigger's runs act as; resuming is a human's and makes them act as that human", async () => {
  const s = await setup()
  const app = buildServer({ db: t.db, logger: false, vault })
  try {
    const other = await createToken(t.admin, s.tenant.tenantId, 'other-human', 'human')
    const agent = await createToken(t.admin, s.tenant.tenantId, 'agent', 'agent')
    const set = (enabled: boolean, token: string) =>
      app.inject({
        method: 'POST',
        url: '/api/projects/alpha/triggers/red-ci/enabled',
        headers: { authorization: `Bearer ${token}`, 'x-devrounds-action': 'trigger.set' },
        payload: { enabled },
      })
    const actingMember = () =>
      s.inTenant((trx) =>
        trx
          .selectFrom('triggers')
          .select(['updated_by', 'enabled'])
          .where('key', '=', 'red-ci')
          .executeTakeFirstOrThrow(),
      )

    const paused = await set(false, agent)
    assert.equal(paused.statusCode, 200)
    assert.equal(paused.json().enabled, false)
    assert.deepEqual(await actingMember(), { updated_by: s.human.actor.id, enabled: false })
    assert.equal((await set(true, agent)).json().code, 'DR453')
    assert.equal((await set(true, other)).statusCode, 200)
    const resumer = await s.inTenant((trx) =>
      trx.selectFrom('members').select('id').where('name', '=', 'other-human').executeTakeFirstOrThrow(),
    )
    assert.deepEqual(await actingMember(), { updated_by: resumer.id, enabled: true })

    const history = await s.inTenant((trx) =>
      trx
        .selectFrom('plan_events as e')
        .innerJoin('members as m', 'm.id', 'e.actor_id')
        .select(['e.kind', 'm.name'])
        .where('e.kind', 'like', 'trigger_%')
        .orderBy('e.at')
        .execute(),
    )
    assert.deepEqual(history, [
      { kind: 'trigger_paused', name: 'agent' },
      { kind: 'trigger_resumed', name: 'other-human' },
    ])
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/projects/alpha/triggers/nope/enabled',
          headers: { authorization: `Bearer ${other}` },
          payload: { enabled: false },
        })
      ).json().code,
      'DR201',
    )
  } finally {
    await app.close()
  }
})

// Why: a member whose tokens were revoked or whose login was removed must not keep starting runs through a trigger it
// set, nor have one turned back on in its name.
test('a trigger whose member is no longer active fails its fires and cannot be resumed as that member', async () => {
  const s = await setup()
  await t.admin
    .updateTable('api_tokens')
    .set({ revoked_at: sql<Date>`now()` })
    .where('member_id', '=', s.human.actor.id)
    .execute()
  await s.deliver('pull_request', { action: 'opened', repository, pull_request: pullJson(4, 'eee1') })
  await s.deliver('check_suite', suiteEvent(4, 'eee1', 41, 'failure'))
  await loop().pullOnce()
  const fires = await s.inTenant((trx) => trx.selectFrom('trigger_fires').select(['outcome', 'error_code']).execute())
  assert.deepEqual(fires, [{ outcome: 'failed', error_code: 'DR201' }])
  assert.deepEqual(await s.inTenant((trx) => trx.selectFrom('flow_runs').select('id').execute()), [])

  // Paused, it cannot come back on as the removed member; any active human resuming it takes the runs over.
  await setTriggerEnabled(s.human, 'alpha', 'red-ci', false)
  await assert.rejects(setTriggerEnabled(s.human, 'alpha', 'red-ci', true), { code: 'DR201' })
  const other = await createToken(t.admin, s.tenant.tenantId, 'other-human', 'human')
  const app = buildServer({ db: t.db, logger: false, vault })
  try {
    const resumed = await app.inject({
      method: 'POST',
      url: '/api/projects/alpha/triggers/red-ci/enabled',
      headers: { authorization: `Bearer ${other}`, 'x-devrounds-action': 'trigger.resume' },
      payload: { enabled: true },
    })
    assert.equal(resumed.statusCode, 200)
  } finally {
    await app.close()
  }
  await s.deliver('check_suite', suiteEvent(4, 'eee1', 42, 'failure'))
  await loop().pullOnce()
  const runs = await s.inTenant((trx) =>
    trx.selectFrom('flow_runs as r').innerJoin('members as m', 'm.id', 'r.created_by').select('m.name').execute(),
  )
  assert.deepEqual(runs, [{ name: 'other-human' }])
})

test('reconciliation makes up a dropped CI result and a dropped close', async () => {
  const s = await setup()
  // Known: #7 and #8 open, no CI result yet, from their opened deliveries.
  await s.deliver('pull_request', { action: 'opened', repository, pull_request: pullJson(7, 'c7') })
  await s.deliver('pull_request', { action: 'opened', repository, pull_request: pullJson(8, 'c8') })
  await loop().pullOnce()
  // Then, with every delivery lost: #7 merged, #8's CI failed.
  // GitHub also gives an open pull request a (test) merge_commit_sha: only a merged one's is kept, for the correction
  // loop's revert (flows/correction.ts).
  s.host.open = [pullJson(8, 'c8', { merge_commit_sha: 'b'.repeat(40) })]
  s.host.pulls[7] = pullJson(7, 'c7', {
    state: 'closed',
    merged: true,
    merged_at: '2026-11-28T10:59:00Z',
    merge_commit_sha: 'a'.repeat(40),
    updated_at: '2026-11-28T11:00:00Z',
  })
  s.host.suites.c8 = [{ id: 81, status: 'completed', conclusion: 'failure' }]
  // The list never says whether #8 merges cleanly; only its own read does (F-0051).
  s.host.pulls[8] = pullJson(8, 'c8', { mergeable: false, mergeable_state: 'dirty' })
  // No webhook carries kody's verdict, the threads, who reviewed or which checks failed: only the review graph does.
  s.host.graph = [
    {
      number: 8,
      first: { nodes: [{ commit: { authoredDate: '2026-11-27T15:00:00Z' } }] },
      commits: {
        nodes: [
          {
            commit: {
              committedDate: '2026-11-28T09:00:00Z',
              statusCheckRollup: {
                contexts: {
                  nodes: [
                    { __typename: 'CheckRun', name: 'lint', conclusion: 'FAILURE', status: 'COMPLETED' },
                    { __typename: 'CheckRun', name: 'test', conclusion: 'SUCCESS', status: 'COMPLETED' },
                  ],
                },
              },
            },
          },
        ],
      },
      reviews: {
        nodes: [
          { author: { login: 'kody-ai' }, state: 'CHANGES_REQUESTED' },
          { author: { login: 'kody-ai' }, state: 'COMMENTED' },
          { author: { login: 'ana', name: 'Ana Lima' }, state: 'CHANGES_REQUESTED' },
          { author: { login: 'ana', name: 'Ana Lima' }, state: 'APPROVED' },
          { author: { login: 'bia' }, state: 'APPROVED' },
          { author: { login: 'bia' }, state: 'DISMISSED' },
        ],
      },
      reviewThreads: {
        nodes: [
          { isResolved: false, comments: { nodes: [{ author: { login: 'kody-ai' } }] } },
          { isResolved: true, comments: { nodes: [{ author: { login: 'kody-ai' } }] } },
          { isResolved: false, comments: { nodes: [{ author: { login: 'ana' } }] } },
        ],
      },
    },
  ]
  await loop().reconcileOnce()

  const prs = await s.inTenant((trx) =>
    trx
      .selectFrom('pull_requests')
      .select(['number', 'state', 'ci', 'merged_at', 'merge_commit_sha', 'mergeable'])
      .orderBy('number')
      .execute(),
  )
  assert.deepEqual(prs, [
    {
      number: 7,
      state: 'merged',
      ci: null,
      merged_at: new Date('2026-11-28T10:59:00Z'),
      merge_commit_sha: 'a'.repeat(40),
      mergeable: null,
    },
    { number: 8, state: 'open', ci: 'failure', merged_at: null, merge_commit_sha: null, mergeable: false },
  ])
  const fires = await s.inTenant((trx) => trx.selectFrom('trigger_fires').select(['outcome', 'subject']).execute())
  assert.deepEqual(fires, [{ outcome: 'started', subject: `github:${REPO}#8` }])
  assert.ok(s.hostSeen.every((line) => line.endsWith('Bearer pat-fake-token-0001')))
  const detail = await s.inTenant((trx) =>
    trx.selectFrom('pull_requests').select('review_detail').where('number', '=', 8).executeTakeFirstOrThrow(),
  )
  assert.deepEqual(detail.review_detail, {
    kody: 'changes',
    threads: { kody: 1, human: 1 },
    reviewers: { approved: ['Ana Lima'], changes: [] },
    failing: ['lint'],
    headAt: '2026-11-28T09:00:00Z',
    firstAt: '2026-11-27T15:00:00Z',
  })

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
