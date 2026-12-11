import assert from 'node:assert/strict'
import { createECDH, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { createToken } from '../auth/tokens.ts'
import { setProvider } from '../engines/hub/settings.ts'
import { Sessions } from '../executor/gateway.ts'
import { putFlow, startFlowRun } from '../flows/service.ts'
import { PushLoop } from '../notifications/loop.ts'
import type { PushFetch } from '../notifications/web-push.ts'
import type { Ctx } from '../planning/resolve.ts'
import { addTask, createProject } from '../planning/service.ts'
import { setPref } from '../prefs/service.ts'
import { kekFromBytes } from '../secrets/kek.ts'
import { grantSecret, setSecret } from '../secrets/service.ts'
import { Vault } from '../secrets/vault.ts'
import { withTenant } from '../tenancy/scope.ts'
import { type TestDb, testDb } from '../test-support/db.ts'
import { buildServer } from './server.ts'

// Why: the review request posts to a real chat workspace under a person's name, so an agent getting through, or a
// double click posting twice, is visible to the whole team and cannot be taken back. A device of one member listed
// to, or removable by, another member (or tenant) leaks who gets notified where. The dock's unread count is what
// people act on: a read item that comes back, or another member's read hiding one, fails without an error. Chat and
// the push services are local fakes: nothing reaches a real workspace or push service.

const tenantWide = { project: null, environment: 'default' }
const PROJECT = 'devrounds'

let t: TestDb
const vault = new Vault(kekFromBytes(randomBytes(32)))
let app: ReturnType<typeof buildServer>
let fake: Server
let fakeUrl: string
const posts: { scenario: string; channel: unknown; text: unknown }[] = []
// The composer's workspace (scenario "pub"): two people and the review channel the user is in.
const PEOPLE = [
  { id: 'U02', name: 'ana', profile: { display_name: 'Ana Lima' } },
  { id: 'U03', name: 'bia', profile: { display_name: '', real_name: 'Bia Reis' } },
]
const CHANNELS = [{ id: 'C10', name: 'dev-review', is_channel: true, is_member: true }]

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
      const method = url.pathname.split('/').at(-1) ?? ''
      const args = raw === '' ? Object.fromEntries(url.searchParams) : (JSON.parse(raw) as Record<string, unknown>)
      const scenario = (req.headers.authorization ?? '').split('-').at(-1) ?? ''
      const body = (() => {
        switch (method) {
          case 'auth.test':
            return { ok: true, team: 'Acme', team_id: 'T1', user: 'ana', user_id: 'U1' }
          case 'chat.postMessage':
            posts.push({ scenario, channel: args.channel, text: args.text })
            return { ok: true, ts: `1700000000.00${posts.length}` }
          case 'users.list':
            return scenario === 'pub' ? { ok: true, members: PEOPLE } : { ok: true, members: [] }
          case 'users.conversations':
            return scenario === 'pub' ? { ok: true, channels: CHANNELS } : { ok: true, channels: [] }
          case 'conversations.open':
            return { ok: true, channel: { id: `D${String(args.users).slice(1)}` } }
          case 'chat.getPermalink':
            return { ok: true, permalink: `https://acme.slack.com/archives/${args.channel}/p1` }
          default:
            return { ok: true, channels: [], members: [], messages: [] }
        }
      })()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
  })
  await new Promise<void>((done) => fake.listen(0, '127.0.0.1', done))
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/api`
})

after(async () => {
  await app.close()
  fake.close()
})

async function setup(scenario: string) {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const bearer = (name: string, kind: 'human' | 'agent') => createToken(t.admin, tenant.tenantId, name, kind)
  await createProject(human, { key: PROJECT, name: 'DevRounds' })
  await addTask(human, { projectKey: PROJECT, key: 'P5-T23', title: 'Notifications' })
  const tokens = {
    member: `Bearer ${await bearer('human', 'human')}`,
    other: `Bearer ${await bearer('bia', 'human')}`,
    agent: `Bearer ${await bearer('agent', 'agent')}`,
  }
  const call = async (
    authorization: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
  ) =>
    app.inject({
      method,
      url,
      headers: { authorization, ...(method === 'GET' ? {} : { 'x-devrounds-action': 'test' }) },
      ...(payload ? { payload } : {}),
    })
  const chat = async () => {
    await setSecret(human, vault, { name: 'slack-token', scope: tenantWide, value: `xoxp-test-${scenario}` })
    await grantSecret(human, 'slack-token', tenantWide, { provider: 'slack' })
    await setProvider(human, 'messaging', 'slack', { config: { url: fakeUrl } })
  }
  return { tenant, human, tokens, call, chat, posted: () => posts.filter((p) => p.scenario === scenario) }
}

async function pullRequest(tenantId: string, values: { state?: 'open' | 'closed'; head_sha?: string }) {
  return withTenant(t.db, tenantId, async (trx) => {
    const project = await trx.selectFrom('projects').select('id').where('key', '=', PROJECT).executeTakeFirstOrThrow()
    const task = await trx.selectFrom('tasks').select('id').where('key', '=', 'P5-T23').executeTakeFirstOrThrow()
    const row = await trx
      .insertInto('pull_requests')
      .values({
        tenant_id: tenantId,
        project_id: project.id,
        provider: 'code-host',
        repo: 'acme/devrounds',
        number: values.state === 'closed' ? 41 : 42,
        task_id: task.id,
        title: '[P5-T23] Notifications: dock & push',
        state: values.state ?? 'open',
        head_sha: values.head_sha ?? 'abc1234',
        url: 'https://code.example/acme/devrounds/pull/42',
        last_event_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  })
}

async function parkRun(ctx: Ctx) {
  await putFlow(ctx, PROJECT, {
    key: 'ask',
    start: 'stop',
    nodes: { stop: { kind: 'park', reason: 'needs a person' } },
  })
  const run = await startFlowRun(ctx, PROJECT, 'ask', { task: 'P5-T23' })
  assert.equal(run.state, 'parked')
  return run.id
}

test('a review request is a human write, posted once per head in the reviewers format', async () => {
  const s = await setup('rfr')
  await s.chat()
  const id = await pullRequest(s.tenant.tenantId, {})
  const url = `/api/projects/${PROJECT}/pull-requests/${id}/review-request`

  const refused = await s.call(s.tokens.agent, 'POST', url, { conversation: 'C1' })
  assert.equal(refused.json().code, 'DR453', refused.body)
  const unnamed = await s.call(s.tokens.member, 'POST', url, {})
  assert.equal(unnamed.json().code, 'DR101', unnamed.body)
  assert.equal(s.posted().length, 0)

  await setPref(s.human, PROJECT, 'pulls.review-channel', { conversation: 'C1', mentions: ['U02', 'U03'] })
  const first = await s.call(s.tokens.member, 'POST', url, {})
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.json().posted, true)
  assert.equal(first.json().post.url, 'https://acme.slack.com/archives/C1/p1')
  assert.deepEqual(s.posted(), [
    {
      scenario: 'rfr',
      channel: 'C1',
      text: 'RFR - https://code.example/acme/devrounds/pull/42\nNotifications: dock &amp; push\n<@U02> <@U03>',
    },
  ])

  // A second click, another member's click, and a retry all answer the post already made.
  for (const token of [s.tokens.member, s.tokens.other]) {
    const again = await s.call(token, 'POST', url, {})
    assert.equal(again.json().posted, false, again.body)
  }
  assert.equal(s.posted().length, 1)

  // A new head may ask again.
  await withTenant(t.db, s.tenant.tenantId, (trx) =>
    trx.updateTable('pull_requests').set({ head_sha: 'def5678' }).where('id', '=', id).execute(),
  )
  assert.equal((await s.call(s.tokens.member, 'POST', url, {})).json().posted, true)
  assert.equal(s.posted().length, 2)
  const view = (await s.call(s.tokens.agent, 'GET', url)).json()
  assert.deepEqual(
    view.posts.map((p: { headSha: string; current: boolean }) => [p.headSha, p.current]),
    [
      ['def5678', true],
      ['abc1234', false],
    ],
  )

  const closed = await pullRequest(s.tenant.tenantId, { state: 'closed' })
  const late = await s.call(
    s.tokens.member,
    'POST',
    `/api/projects/${PROJECT}/pull-requests/${closed}/review-request`,
    {},
  )
  assert.equal(late.json().code, 'DR324', late.body)
  assert.equal(s.posted().length, 2)
})

test('the PR settings route the next RFR, and the composer posts once per destination as the person wrote it', async () => {
  const s = await setup('pub')
  await s.chat()
  const id = await pullRequest(s.tenant.tenantId, {})
  const base = `/api/projects/${PROJECT}`
  const settings = { channels: { p5: '#dev-review' }, mentions: ['Ana Lima', 'Ninguém'], channelMentions: {} }

  assert.equal((await s.call(s.tokens.agent, 'PUT', `${base}/review-settings`, settings)).json().code, 'DR453')
  const saved = await s.call(s.tokens.member, 'PUT', `${base}/review-settings`, settings)
  assert.equal(saved.statusCode, 200, saved.body)
  assert.deepEqual(saved.json().settings, {
    channels: { P5: 'dev-review' },
    mentions: [
      { name: 'Ana Lima', id: 'U02' },
      { name: 'Ninguém', id: null },
    ],
    channelMentions: {},
  })
  assert.deepEqual(saved.json().unresolved, [{ name: 'Ninguém', reason: 'nobody has this name' }])

  // The one-click RFR now goes where the task key's prefix routes it, with the settings' mentions.
  const first = await s.call(s.tokens.member, 'POST', `${base}/pull-requests/${id}/review-request`, {})
  assert.equal(first.json().post.label, '#dev-review', first.body)
  assert.deepEqual(s.posted().at(-1), {
    scenario: 'pub',
    channel: 'C10',
    text: 'RFR - https://code.example/acme/devrounds/pull/42\nNotifications: dock &amp; push\n<@U02>',
  })

  const publish = (token: string, items: object[], again?: boolean) =>
    s.call(token, 'POST', `${base}/review-posts`, { items, ...(again === undefined ? {} : { again }) })
  assert.equal((await publish(s.tokens.agent, [{ pullRequest: id, to: 'dev-review' }])).json().code, 'DR453')

  // Per item: the channel already posted to is refused without "again"; a typed broadcast never goes; the DM goes as
  // written, the inserted mention and the typed full name both becoming mentions, the rest escaped.
  const out = await publish(s.tokens.member, [
    { pullRequest: id, to: 'dev-review' },
    { pullRequest: id, to: '@U02', text: 'Olha @here' },
    {
      pullRequest: id,
      to: '@U03',
      text: 'Olha essa, @Bia <3 e @ana lima',
      mentions: [{ name: 'Bia', id: 'U03' }],
    },
  ])
  assert.equal(out.statusCode, 200, out.body)
  const results = out.json().results
  assert.deepEqual(
    results.map((r: { outcome: string; code?: string; label?: string }) => [r.outcome, r.code ?? r.label]),
    [
      ['error', 'DR324'],
      ['error', 'DR101'],
      ['posted', '@Bia Reis'],
    ],
  )
  assert.deepEqual(s.posted().at(-1), {
    scenario: 'pub',
    channel: 'D03',
    text: 'Olha essa, <@U03> &lt;3 e <@U02>',
  })
  assert.equal(s.posted().length, 2)

  // "Publicar de novo" posts to the same channel again; the list keeps every destination.
  const again = await publish(s.tokens.member, [{ pullRequest: id, to: 'dev-review' }], true)
  assert.equal(again.json().results[0].outcome, 'posted', again.body)
  assert.equal(s.posted().length, 3)
  const list = (await s.call(s.tokens.member, 'GET', `${base}/pull-requests?state=open`)).json()
  assert.deepEqual(
    list.pullRequests[0].reviewPosts.map((p: { label: string }) => p.label),
    ['#dev-review', '@Bia Reis', '#dev-review'],
  )
})

const subscription = (endpoint: string, label = 'Laptop') => ({
  endpoint,
  p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
  auth: randomBytes(16).toString('base64url'),
  label,
})

// A machine paired by `createdBy` with a live session that speaks `features`; its frames land in `frames`.
async function liveMachine(tenantId: string, createdBy: string, sessions: Sessions, features: string[]) {
  const name = `desk-${randomBytes(4).toString('hex')}`
  const id = await withTenant(t.db, tenantId, async (trx) => {
    await trx
      .insertInto('pairing_codes')
      .values({
        tenant_id: tenantId,
        code_hash: randomBytes(32),
        machine_name: name,
        created_by: createdBy,
        expires_at: new Date(Date.now() + 60_000),
        used_at: new Date(),
      })
      .execute()
    const row = await trx
      .insertInto('machines')
      .values({
        tenant_id: tenantId,
        name,
        token_hash: randomBytes(32),
        os: 'windows',
        executor_version: '0.1.0',
        paired_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  })
  const frames: { type: string; title?: string; url?: string }[] = []
  const socket = { send: (text: string) => frames.push(JSON.parse(text)), close() {} } as unknown as Parameters<
    Sessions['open']
  >[1]['socket']
  sessions.open(id, { tenantId, socket, features, secure: true })
  return frames
}

test('a member at a machine gets the toast there, and the web push only on their phone', async () => {
  // Why: the toast replaces the browser notification on the desk; a toast on another member's machine, or the same
  // notification twice on one desk, is noise people turn off, and a phone left out loses the only one away from it.
  const s = await setup('toast')
  const tag = randomBytes(6).toString('hex')
  const desktop = `https://fcm.googleapis.com/fcm/send/desk-${tag}`
  const phone = `https://fcm.googleapis.com/fcm/send/phone-${tag}`
  assert.equal((await s.call(s.tokens.member, 'GET', '/api/push')).json().ready, true)
  for (const [endpoint, label] of [
    [desktop, 'Chrome on Windows'],
    [phone, 'Chrome on Android'],
  ]) {
    const put = await s.call(s.tokens.member, 'PUT', '/api/push/subscriptions', subscription(endpoint, label))
    assert.equal(put.statusCode, 200, put.body)
  }
  const sessions = new Sessions()
  const mine = await liveMachine(s.tenant.tenantId, s.tenant.human.id, sessions, ['notify'])
  const bia = (await memberId(s.tenant.tenantId, 'bia')) as string
  const theirs = await liveMachine(s.tenant.tenantId, bia, sessions, ['notify'])
  await setPref({ ...s.human, actor: { id: bia, kind: 'human' } }, PROJECT, 'push.sources', ['questions'])

  const sent: string[] = []
  const fetch: PushFetch = async (url) => {
    if (url.endsWith(tag)) sent.push(url)
    return { status: 201 }
  }
  const origin = 'https://devrounds.example'
  const loop = new PushLoop({
    db: t.db,
    vault,
    log: { warn() {}, error() {} } as never,
    fetch,
    toasts: { sessions, origin },
  })
  await loop.tickOnce()
  await parkRun(s.human)
  await loop.tickOnce()
  await loop.stop()

  assert.deepEqual(
    mine.map((f) => [f.type, f.title]),
    [['Notify', 'Flow run waiting']],
  )
  assert.match(
    mine[0].url ?? '',
    new RegExp(`^${origin}/#fluxo/execucoes/[0-9a-f-]{36}$`),
    'the toast opens the parked run',
  )
  assert.deepEqual(theirs, [], 'not on a machine paired by a member who does not want it')
  assert.deepEqual(sent, [phone])
})

test('push devices are the member own: listed, removed and subscribed only by them, never across tenants', async () => {
  const a = await setup('push-a')
  const b = await setup('push-b')
  const mine = await a.call(
    a.tokens.member,
    'PUT',
    '/api/push/subscriptions',
    subscription(`https://fcm.googleapis.com/fcm/send/${randomBytes(8).toString('hex')}`),
  )
  assert.equal(mine.statusCode, 200, mine.body)
  const device = mine.json().id

  const agent = await a.call(
    a.tokens.agent,
    'PUT',
    '/api/push/subscriptions',
    subscription('https://fcm.googleapis.com/fcm/send/agent'),
  )
  assert.equal(agent.json().code, 'DR453', agent.body)
  const elsewhere = await a.call(
    a.tokens.member,
    'PUT',
    '/api/push/subscriptions',
    subscription('https://push.example/collect'),
  )
  assert.equal(elsewhere.json().code, 'DR101', elsewhere.body)

  const status = await a.call(a.tokens.member, 'GET', '/api/push')
  assert.equal(status.json().ready, true, status.body)
  assert.deepEqual(
    status.json().devices.map((d: { id: string }) => d.id),
    [device],
  )
  assert.deepEqual((await a.call(a.tokens.other, 'GET', '/api/push')).json().devices, [])
  assert.deepEqual((await b.call(b.tokens.member, 'GET', '/api/push')).json().devices, [])

  for (const [call, token] of [
    [a.call, a.tokens.other],
    [b.call, b.tokens.member],
  ] as const) {
    const removed = await call(token, 'DELETE', `/api/push/subscriptions/${device}`)
    assert.equal(removed.json().code, 'DR201', removed.body)
  }
  assert.equal((await a.call(a.tokens.member, 'DELETE', `/api/push/subscriptions/${device}`)).statusCode, 200)
  assert.deepEqual((await a.call(a.tokens.member, 'GET', '/api/push')).json().devices, [])
})

test('the dock counts what the member has not read, and a run that parks again comes back', async () => {
  const s = await setup('dock')
  const runId = await parkRun(s.human)
  const dock = async (token: string) => {
    const res = await s.call(token, 'GET', `/api/projects/${PROJECT}/notifications`)
    assert.equal(res.statusCode, 200, res.body)
    return res.json().sources as { id: string; count: number; items: { id: string }[] }[]
  }
  const runs = async (token: string) => (await dock(token)).find((source) => source.id === 'flow-runs')
  const item = (await runs(s.tokens.member))?.items[0].id as string
  assert.equal((await runs(s.tokens.member))?.count, 1)
  assert.ok(item.startsWith(`${runId}@`))

  const read = (token: string) =>
    s.call(token, 'POST', `/api/projects/${PROJECT}/notifications/flow-runs/read`, { item })
  assert.equal((await read(s.tokens.agent)).json().code, 'DR453')
  assert.equal((await read(s.tokens.member)).statusCode, 200)
  assert.equal(await runs(s.tokens.member), undefined)
  // Another member's dismissal is theirs alone.
  assert.equal((await runs(s.tokens.other))?.count, 1)

  // The same run parking again is a new item.
  await withTenant(t.db, s.tenant.tenantId, (trx) =>
    trx
      .updateTable('flow_runs')
      .set({ ended_at: new Date(Date.now() + 60_000) })
      .where('id', '=', runId)
      .execute(),
  )
  assert.equal((await runs(s.tokens.member))?.count, 1)
  const all = await s.call(s.tokens.member, 'POST', `/api/projects/${PROJECT}/notifications/flow-runs/read-all`)
  assert.equal(all.statusCode, 200, all.body)
  assert.equal(await runs(s.tokens.member), undefined)
  assert.equal((await runs(s.tokens.other))?.count, 1)
})

test('the push loop sends only what is new, to who wants it, and drops a device the service says is gone', async () => {
  const s = await setup('loop')
  const tag = randomBytes(6).toString('hex')
  const live = `https://fcm.googleapis.com/fcm/send/live-${tag}`
  const gone = `https://fcm.googleapis.com/fcm/send/gone-${tag}`
  const muted = `https://fcm.googleapis.com/fcm/send/muted-${tag}`
  assert.equal((await s.call(s.tokens.member, 'GET', '/api/push')).json().ready, true)
  for (const endpoint of [live, gone]) {
    assert.equal(
      (await s.call(s.tokens.member, 'PUT', '/api/push/subscriptions', subscription(endpoint))).statusCode,
      200,
    )
  }
  assert.equal((await s.call(s.tokens.other, 'PUT', '/api/push/subscriptions', subscription(muted))).statusCode, 200)
  const bia: Ctx = { ...s.human, actor: { id: (await memberId(s.tenant.tenantId, 'bia')) as string, kind: 'human' } }
  await setPref(bia, PROJECT, 'push.sources', ['questions'])

  const sent: string[] = []
  const fetch: PushFetch = async (url) => {
    if (url.endsWith(tag)) sent.push(url)
    return { status: url === gone ? 410 : 201 }
  }
  const loop = new PushLoop({ db: t.db, vault, log: { warn() {}, error() {} } as never, fetch })
  await loop.tickOnce()
  assert.deepEqual(sent, [], 'the first pass only learns what is there')

  await parkRun(s.human)
  await loop.tickOnce()
  assert.deepEqual(sent.sort(), [gone, live].sort())
  await loop.tickOnce()
  assert.equal(sent.length, 2, 'an item is pushed once')
  await loop.stop()

  const left = await withTenant(t.db, s.tenant.tenantId, (trx) =>
    trx.selectFrom('push_subscriptions').select(['endpoint', 'last_ok_at']).execute(),
  )
  assert.deepEqual(left.map((d) => d.endpoint).sort(), [live, muted].sort())
  assert.ok(left.find((d) => d.endpoint === live)?.last_ok_at)
})

async function memberId(tenantId: string, name: string) {
  const row = await withTenant(t.db, tenantId, (trx) =>
    trx.selectFrom('members').select('id').where('name', '=', name).executeTakeFirst(),
  )
  return row?.id
}
