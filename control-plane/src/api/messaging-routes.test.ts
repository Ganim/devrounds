import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { createToken } from '../auth/tokens.ts'
import { listHubCalls } from '../engines/hub/calls.ts'
import { setProvider } from '../engines/hub/settings.ts'
import type { Ctx } from '../planning/resolve.ts'
import { MAX_PAGES } from '../providers/slack/messaging.ts'
import { kekFromBytes } from '../secrets/kek.ts'
import { grantSecret, setSecret } from '../secrets/service.ts'
import { Vault } from '../secrets/vault.ts'
import { type TestDb, testDb } from '../test-support/db.ts'
import { buildServer } from './server.ts'

// Why: these routes post to a real chat workspace under a person's name with a vault credential. An agent token that
// gets through sends as that person; a leaked token is the person's whole account; a Slack error read as success, or
// a listing that never stops paging, fails silently. Slack here is a local fake: nothing reaches slack.com.

const CANARY = 'dr-canary-slack-5d1f8e2a9c4b'
const tenantWide = { project: null, environment: 'default' }

let t: TestDb
const vault = new Vault(kekFromBytes(randomBytes(32)))
let app: ReturnType<typeof buildServer>
let fake: Server
let fakeUrl: string
// What the fake Slack received: the scenario is the token's suffix, so each test's tenant gets its own workspace.
const seen: { scenario: string; method: string; auth: string; args: Record<string, unknown> }[] = []
// Every answer the routes gave, checked for the token at the end.
const answers: string[] = []

const ME = 'U1'
const MINE = '1700000000.000100'
const THEIRS = '1700000000.000200'

function slack(scenario: string, method: string, args: Record<string, unknown>): { status?: number; body: unknown } {
  if (scenario === 'revoked') return { body: { ok: false, error: 'token_revoked' } }
  if (scenario === 'noscope' && method === 'search.messages') {
    return { body: { ok: false, error: 'missing_scope', needed: 'search:read' } }
  }
  if (scenario === 'limited' && method === 'conversations.history') return { status: 429, body: { ok: false } }
  switch (method) {
    case 'auth.test':
      return { body: { ok: true, team: 'Acme', team_id: 'T1', user: 'ana', user_id: ME } }
    case 'users.list':
      return {
        body: {
          ok: true,
          members: [
            { id: ME, name: 'ana', profile: { display_name: 'Ana' } },
            { id: 'U2', name: 'bia', profile: { real_name: 'Bia Souza' } },
            { id: 'B1', name: 'deploy-bot', is_bot: true },
          ],
          // Endless: a cursor that never runs out.
          response_metadata: { next_cursor: scenario === 'endless' ? `page-${seen.length}` : '' },
        },
      }
    case 'users.conversations':
      return {
        body: {
          ok: true,
          channels: [
            { id: 'C1', name: 'general', is_channel: true },
            { id: 'D1', is_im: true, user: 'U2', priority: 5 },
          ],
        },
      }
    case 'conversations.info':
      if (args.channel === 'C404') return { body: { ok: false, error: 'channel_not_found' } }
      return {
        body: { ok: true, channel: { id: args.channel, name: 'general', last_read: MINE, unread_count_display: 1 } },
      }
    case 'conversations.history':
      // U0OLD left the workspace (users.list leaves them out); U0GONE is unknown to Slack.
      if (scenario === 'strangers')
        return { body: { ok: true, messages: [{ ts: THEIRS, user: 'U0OLD', text: 'hi <@U0GONE>' }] } }
      return {
        body: {
          ok: true,
          messages: [
            { ts: THEIRS, user: 'U2', text: 'ping <@U1>', reactions: [{ name: '+1', count: 1, users: [ME] }] },
            { ts: MINE, user: ME, text: 'hello &amp; welcome' },
          ],
        },
      }
    case 'conversations.replies':
      return { body: { ok: true, messages: [{ ts: args.ts, user: args.ts === MINE ? ME : 'U2', text: 'x' }] } }
    case 'search.messages':
      return { body: { ok: true, messages: { matches: [] } } }
    case 'chat.getPermalink':
      return { body: { ok: true, permalink: 'https://acme.slack.com/archives/C1/p1700000000000200' } }
    case 'chat.postMessage':
      return { body: { ok: true, ts: '1700000000.000300' } }
    case 'users.info':
      if (args.user !== 'U0OLD') return { body: { ok: false, error: 'user_not_found' } }
      return {
        body: { ok: true, user: { id: 'U0OLD', name: 'old', deleted: true, profile: { real_name: 'Old Timer' } } },
      }
    case 'files.getUploadURLExternal':
      return { body: { ok: true, upload_url: `${fakeUrl}/upload-target`, file_id: 'F1' } }
    case 'reactions.add':
      return { body: { ok: false, error: 'already_reacted' } }
    default:
      return { body: { ok: true } }
  }
}

before(async () => {
  t = await testDb()
  app = buildServer({ db: t.db, logger: false, vault })
  await app.ready()
  fake = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake')
      const method = url.pathname.split('/').at(-1) ?? ''
      const raw = Buffer.concat(chunks)
      const type = req.headers['content-type'] ?? ''
      const args: Record<string, unknown> =
        raw.length === 0
          ? Object.fromEntries(url.searchParams)
          : type.includes('octet-stream')
            ? { bytes: raw.toString('utf8') }
            : type.includes('urlencoded')
              ? Object.fromEntries(new URLSearchParams(raw.toString('utf8')))
              : (JSON.parse(raw.toString('utf8')) as Record<string, unknown>)
      const auth = req.headers.authorization ?? ''
      // The upload URL is Slack's signed one: no token reaches it, so it is told apart by the last caller's scenario.
      const scenario = auth === '' ? (seen.at(-1)?.scenario ?? '') : (auth.split('-').at(-1) ?? '')
      seen.push({ scenario, method, auth, args })
      const { status = 200, body } = slack(scenario, method, args)
      res.writeHead(status, { 'content-type': 'application/json', ...(status === 429 ? { 'retry-after': '7' } : {}) })
      res.end(JSON.stringify(body))
    })
  })
  await new Promise<void>((done) => fake.listen(0, '127.0.0.1', done))
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/api`
})

after(async () => {
  for (const answer of answers) assert.ok(!answer.includes(CANARY), 'a route answered with the token')
  await app.close()
  fake.close()
})

async function setup(scenario: string, opts: { grant?: boolean } = {}) {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const bearer = async (kind: 'human' | 'agent') => `Bearer ${await createToken(t.admin, tenant.tenantId, kind, kind)}`
  await setSecret(human, vault, { name: 'slack-token', scope: tenantWide, value: `xoxp-${CANARY}-${scenario}` })
  if (opts.grant !== false) await grantSecret(human, 'slack-token', tenantWide, { provider: 'slack' })
  await setProvider(human, 'messaging', 'slack', { config: { url: fakeUrl } })
  const member = await bearer('human')
  const agent = await bearer('agent')
  const call = async (
    authorization: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
  ) => {
    const res = await app.inject({
      method,
      url: `/api/messaging${url}`,
      headers: { authorization, ...(method === 'GET' ? {} : { 'x-devrounds-action': 'test' }) },
      ...(payload ? { payload } : {}),
    })
    answers.push(res.body)
    return res
  }
  return { human, member, agent, call, sent: () => seen.filter((s) => s.scenario === scenario) }
}

test('without the secret granted the screen reads why, and a send is DR315 before anything leaves', async () => {
  const { member, call, sent } = await setup('ungranted', { grant: false })
  const status = await call(member, 'GET', '/')
  assert.equal(status.statusCode, 200, status.body)
  assert.equal(status.json().ready, false)
  assert.match(status.json().reason, /slack-token is not set or not granted to provider slack/)
  const refused = await call(member, 'POST', '/conversations/C1/messages', { text: 'hi' })
  assert.equal(refused.json().code, 'DR315', refused.body)
  assert.equal(sent().length, 0)
})

test('any member reads, only a human writes, and the token goes to the fake as Bearer only', async () => {
  const { member, agent, call, sent } = await setup('ok')
  assert.equal((await call(member, 'GET', '/')).json().ready, true)

  const list = await call(agent, 'GET', '/conversations')
  assert.equal(list.statusCode, 200, list.body)
  assert.deepEqual(
    list.json().conversations.map((c: { label: string }) => c.label),
    ['#general', 'Bia Souza'],
  )

  const page = (await call(member, 'GET', '/conversations/C1')).json()
  assert.deepEqual(
    page.messages.map((m: { id: string; mine: boolean; text: string }) => [m.id, m.mine, m.text]),
    [
      [MINE, true, 'hello & welcome'],
      [THEIRS, false, 'ping @Ana'],
    ],
  )
  assert.deepEqual(page.messages[1].mentions, [{ name: 'Ana', me: true }])
  assert.equal(page.messages[1].reactions[0].mine, true)
  assert.equal(page.unread, true)

  const before = sent().length
  for (const [method, url, body] of [
    ['POST', '/conversations/C1/messages', { text: 'hi' }],
    ['PUT', `/conversations/C1/messages/${MINE}`, { text: 'hi' }],
    ['POST', `/conversations/C1/messages/${THEIRS}/reactions`, { name: 'eyes', add: true }],
    ['POST', `/conversations/C1/messages/${THEIRS}/forward`, { target: 'D1' }],
    ['POST', '/conversations/C1/read', { message: THEIRS }],
    ['DELETE', `/conversations/C1/messages/${MINE}`, undefined],
    ['POST', '/conversations/C1/files', { name: 'a.txt', data: 'aGk=' }],
  ] as const) {
    const refused = await call(agent, method, url, body)
    assert.equal(refused.json().code, 'DR453', `${url}: ${refused.body}`)
  }
  assert.equal(sent().length, before)
  assert.ok(sent().every((s) => s.auth === `Bearer xoxp-${CANARY}-ok`))
})

test('a human sends, edits their own message, reacts, forwards and marks read; each write is audited', async () => {
  const { human, member, call, sent } = await setup('writes')
  const posted = await call(member, 'POST', '/conversations/C1/messages', { text: 'on it', thread: THEIRS })
  assert.deepEqual(posted.json(), { conversation: 'C1', id: '1700000000.000300' })
  assert.deepEqual(sent().at(-1)?.args, { channel: 'C1', text: 'on it', thread_ts: THEIRS, unfurl_links: true })

  const edited = await call(member, 'PUT', `/conversations/C1/messages/${MINE}`, { text: 'on it now' })
  assert.equal(edited.statusCode, 200, edited.body)
  assert.equal(sent().at(-1)?.method, 'chat.update')

  // Someone else's message: refused before chat.update is asked.
  const theirs = await call(member, 'PUT', `/conversations/C1/messages/${THEIRS}`, { text: 'rewritten' })
  assert.equal(theirs.json().code, 'DR457', theirs.body)
  assert.equal(sent().at(-1)?.method, 'conversations.replies')

  // Slack's already_reacted is the state asked for.
  const reacted = await call(member, 'POST', `/conversations/C1/messages/${THEIRS}/reactions`, {
    name: 'eyes',
    add: true,
  })
  assert.equal(reacted.statusCode, 200, reacted.body)

  const forwarded = await call(member, 'POST', `/conversations/C1/messages/${THEIRS}/forward`, {
    target: 'D1',
    comment: 'look',
  })
  assert.equal(forwarded.json().conversation, 'D1', forwarded.body)
  assert.equal(sent().at(-1)?.args.text, 'look\nhttps://acme.slack.com/archives/C1/p1700000000000200')

  // Already read up to MINE; THEIRS is newer, so the read state moves.
  await call(member, 'POST', '/conversations/C1/read', { message: THEIRS })
  assert.deepEqual(sent().at(-1)?.args, { channel: 'C1', ts: THEIRS })

  const broadcast = await call(member, 'POST', '/conversations/C1/messages', { text: '<!channel> deploy now' })
  assert.equal(broadcast.json().code, 'DR101', broadcast.body)
  assert.equal(sent().at(-1)?.method, 'conversations.mark')

  // Someone else's message is never deleted, even by a token that could.
  const notMine = await call(member, 'DELETE', `/conversations/C1/messages/${THEIRS}`)
  assert.equal(notMine.json().code, 'DR457', notMine.body)
  assert.equal(sent().at(-1)?.method, 'conversations.replies')
  const deleted = await call(member, 'DELETE', `/conversations/C1/messages/${MINE}`)
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.deepEqual(sent().at(-1), {
    scenario: 'writes',
    method: 'chat.delete',
    auth: sent()[0].auth,
    args: { channel: 'C1', ts: MINE },
  })

  // Reserve, send the bytes to the signed URL without the token, share into the thread with the comment.
  const uploaded = await call(member, 'POST', '/conversations/C1/files', {
    name: 'notes.txt',
    data: Buffer.from('hello file').toString('base64'),
    thread: THEIRS,
    comment: 'see attached',
  })
  assert.equal(uploaded.statusCode, 200, uploaded.body)
  assert.deepEqual(
    sent()
      .slice(-3)
      .map((s) => [s.method, s.auth === '' ? 'no token' : 'token', s.args]),
    [
      ['files.getUploadURLExternal', 'token', { filename: 'notes.txt', length: '10' }],
      ['upload-target', 'no token', { bytes: 'hello file' }],
      [
        'files.completeUploadExternal',
        'token',
        {
          files: JSON.stringify([{ id: 'F1', title: 'notes.txt' }]),
          channel_id: 'C1',
          thread_ts: THEIRS,
          initial_comment: 'see attached',
        },
      ],
    ],
  )

  const link = await call(member, 'GET', `/conversations/C1/messages/${THEIRS}/permalink`)
  assert.deepEqual(link.json(), { url: 'https://acme.slack.com/archives/C1/p1700000000000200' })

  const calls = await listHubCalls(human, { limit: 20 })
  assert.deepEqual(calls.map((c) => [c.tool, c.risk, c.outcome, c.run]).reverse(), [
    ['slack_send', 'publish-external', 'ok', null],
    ['slack_edit', 'publish-external', 'ok', null],
    ['slack_edit', 'publish-external', 'error', null],
    ['slack_react', 'publish-external', 'ok', null],
    ['slack_forward', 'publish-external', 'ok', null],
    ['slack_mark', 'write-internal', 'ok', null],
    ['slack_delete', 'publish-external', 'error', null],
    ['slack_delete', 'publish-external', 'ok', null],
    ['slack_upload', 'publish-external', 'ok', null],
  ])
  assert.ok(!JSON.stringify(calls).includes('on it'), 'the audit keeps digests, never the text')
})

test('Slack errors map to codes the screen can act on, with the token redacted', async () => {
  const revoked = await setup('revoked')
  const refused = await revoked.call(revoked.member, 'GET', '/conversations')
  assert.equal(refused.json().code, 'DR506', refused.body)
  assert.match(refused.json().text, /token_revoked.*vault secret slack-token/)

  const noscope = await setup('noscope')
  const feed = await noscope.call(noscope.member, 'GET', '/feed')
  assert.equal(feed.json().code, 'DR506', feed.body)
  assert.match(feed.json().text, /lacks scope search:read/)

  const limited = await setup('limited')
  const slow = await limited.call(limited.member, 'GET', '/conversations/C1')
  assert.equal(slow.statusCode, 429, slow.body)
  assert.deepEqual(slow.json().data, { provider: 'slack', seconds: 7 })

  const gone = await limited.call(limited.member, 'GET', '/conversations/C404')
  assert.equal(gone.json().code, 'DR201', gone.body)
  assert.equal(gone.json().data.kind, 'conversation')
})

test('a workspace listing that never stops paging stops at MAX_PAGES', async () => {
  const { member, call, sent } = await setup('endless')
  const list = await call(member, 'GET', '/conversations')
  assert.equal(list.statusCode, 200, list.body)
  assert.equal(sent().filter((s) => s.method === 'users.list').length, MAX_PAGES)
})

test('an author or mention the directory leaves out is named by a lookup, remembered, misses included', async () => {
  const { member, call, sent } = await setup('strangers')
  const page = (await call(member, 'GET', '/conversations/C1')).json()
  assert.deepEqual(
    page.messages.map((m: { author: string; text: string }) => [m.author, m.text]),
    [['Old Timer', 'hi @U0GONE']],
  )
  const lookups = () => sent().filter((s) => s.method === 'users.info').length
  assert.equal(lookups(), 2)
  await call(member, 'GET', '/conversations/C1')
  assert.equal(lookups(), 2)
})
