import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { createToken } from '../auth/tokens.ts'
import { setProvider } from '../engines/hub/settings.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { kekFromBytes } from '../secrets/kek.ts'
import { grantSecret, setSecret } from '../secrets/service.ts'
import { Vault } from '../secrets/vault.ts'
import { type TestDb, testDb } from '../test-support/db.ts'
import { buildServer } from './server.ts'

// Why: POST /api/hub/writes changes a real issue tracker under a person's key. An agent token that gets through writes
// as that person; a route that takes any tool turns the web into a general write path; a retried create opens the
// issue twice; a write missing from hub_calls is invisible. The tracker here is a local fake: nothing reaches Linear.

const CANARY = 'lin_api_dr-canary-tracker-8b2e4d1c'
const tenantWide = { project: null, environment: 'default' }

// The GraphQL variables the provider sends.
type Vars = { input?: Record<string, unknown>; id?: string; name?: string }

let t: TestDb
const vault = new Vault(kekFromBytes(randomBytes(32)))
let app: ReturnType<typeof buildServer>
let fake: Server
let fakeUrl: string
// What the fake tracker received, per tenant (the URL path carries the tenant's scenario).
const seen: { scenario: string; authorization: string | undefined; query: string; variables: Vars }[] = []
const answers: string[] = []

function answer(query: string, variables: Vars): unknown {
  const issue = (title: string) => ({
    id: 'issue-1',
    identifier: 'ENG-1',
    title,
    team: { key: 'ENG', name: 'Engineering' },
    labels: { nodes: [] },
  })
  if (query.includes('issueCreate'))
    return { issueCreate: { success: true, issue: issue(String(variables.input?.title)) } }
  if (query.includes('issueUpdate')) return { issueUpdate: { success: true, issue: issue('Renamed') } }
  if (query.includes('commentCreate')) return { commentCreate: { comment: { id: 'c-1', url: 'https://t/c-1' } } }
  if (query.includes('teams(')) return { teams: { nodes: [{ id: 'team-1' }] } }
  if (query.includes('workflowStates')) return { workflowStates: { nodes: [{ id: `state-${variables.name}` }] } }
  if (query.includes('viewer')) return { viewer: { id: 'user-me' } }
  return { issue: issue('Fix it') }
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
      const { query, variables } = JSON.parse(raw) as { query: string; variables: Vars }
      seen.push({ scenario: (req.url ?? '').slice(1), authorization: req.headers.authorization, query, variables })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: answer(query, variables) }))
    })
  })
  await new Promise<void>((done) => fake.listen(0, '127.0.0.1', done))
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
})

after(async () => {
  for (const body of answers) assert.ok(!body.includes(CANARY), 'a route answered with the key')
  await app.close()
  fake.close()
})

async function setup(scenario: string) {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(human, { key: 'alpha', name: 'Alpha' })
  await setSecret(human, vault, { name: 'linear-api-key', scope: tenantWide, value: CANARY })
  await grantSecret(human, 'linear-api-key', tenantWide, { provider: 'linear' })
  await setProvider(human, 'issue-tracking', 'linear', { config: { url: `${fakeUrl}/${scenario}` } })
  const bearer = async (kind: 'human' | 'agent') => `Bearer ${await createToken(t.admin, tenant.tenantId, kind, kind)}`
  const member = await bearer('human')
  const agent = await bearer('agent')
  const write = async (authorization: string, payload: object, key?: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/hub/writes',
      headers: { authorization, 'x-devrounds-action': 'test', ...(key ? { 'idempotency-key': key } : {}) },
      payload,
    })
    answers.push(res.body)
    return res
  }
  const calls = () =>
    t.admin.selectFrom('hub_calls').selectAll().where('tenant_id', '=', tenant.tenantId).orderBy('at').execute()
  return { tenant, member, agent, write, calls, sent: () => seen.filter((s) => s.scenario === scenario) }
}

test('a human opens an issue once per key; the key goes only to the tracker and the audit names the member', async () => {
  const { tenant, member, write, calls, sent } = await setup('create')
  const body = { tool: 'linear_save_issue', args: { team: 'ENG', title: 'New one', priority: 2 }, project: 'alpha' }
  const first = await write(member, body, 'k-1')
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.json().result.identifier, 'ENG-1')
  assert.equal(first.json().result.title, 'New one')
  const create = sent().find((s) => s.query.includes('issueCreate'))
  assert.deepEqual(create?.variables.input, { title: 'New one', priority: 2, teamId: 'team-1' })
  // A personal key goes as is; nothing else carries it.
  assert.ok(sent().every((s) => s.authorization === CANARY))

  const before = sent().length
  const replay = await write(member, body, 'k-1')
  assert.deepEqual(replay.json(), first.json())
  assert.equal(sent().length, before, 'a replayed key must not write again')

  const rows = await calls()
  assert.deepEqual(
    rows.map((r) => [r.tool, r.risk, r.outcome, r.run_id, r.machine_id, r.member_id]),
    [['linear_save_issue', 'write-internal', 'ok', null, null, tenant.human.id]],
  )
  assert.ok(!JSON.stringify(rows).includes(CANARY))
})

test('field edits resolve state and assignee to the tracker ids before the update', async () => {
  const { member, write, sent } = await setup('edit')
  const res = await write(member, {
    tool: 'linear_save_issue',
    args: { id: 'ENG-1', title: 'Renamed', state: 'In Progress', assignee: 'me' },
  })
  assert.equal(res.statusCode, 200, res.body)
  const update = sent().find((s) => s.query.includes('issueUpdate'))
  assert.equal(update?.variables.id, 'issue-1')
  assert.deepEqual(update?.variables.input, { title: 'Renamed', assigneeId: 'user-me', stateId: 'state-In Progress' })

  const unassign = await write(member, { tool: 'linear_save_issue', args: { id: 'ENG-1', assignee: 'none' } })
  assert.equal(unassign.statusCode, 200, unassign.body)
  assert.deepEqual(sent().findLast((s) => s.query.includes('issueUpdate'))?.variables.input, { assigneeId: null })

  const comment = await write(member, { tool: 'linear_save_comment', args: { issue: 'ENG-1', body: 'Looks good' } })
  assert.equal(comment.statusCode, 200, comment.body)
  assert.deepEqual(comment.json().result, { id: 'c-1', url: 'https://t/c-1' })
})

test('only a human writes, and only a tracker write tool; refusals send nothing', async () => {
  const { member, agent, write, sent } = await setup('refused')
  const refusals: [string, object, string][] = [
    [agent, { tool: 'linear_save_issue', args: { id: 'ENG-1', title: 'x' } }, 'DR453'],
    // A read has its own route; a code host's write is not a tracker's.
    [member, { tool: 'linear_get_issue', args: { id: 'ENG-1' } }, 'DR460'],
    [member, { tool: 'github_add_labels', args: { repo: 'acme/app', number: 1, labels: ['x'] } }, 'DR460'],
    [member, { tool: 'linear_nope', args: {} }, 'DR201'],
    [member, { tool: 'linear_save_issue', args: { id: 'ENG-1', owner: 'x' } }, 'DR101'],
  ]
  for (const [authorization, payload, code] of refusals) {
    const res = await write(authorization, payload)
    assert.equal(res.json().code, code, res.body)
  }
  assert.equal(sent().length, 0)
})
