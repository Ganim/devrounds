import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { buildServer } from '../../api/server.ts'
import { DevRoundsError } from '../../errors/error.ts'
import { createHubServer } from '../../hub/server.ts'
import { parseJobTypeFile } from '../../job-types/file.ts'
import { putJobType } from '../../job-types/service.ts'
import { enqueueRun } from '../../jobs/enqueue.ts'
import { createPairingCode, PairingLimiter, redeemPairingCode } from '../../machines/pairing.ts'
import type { Ctx } from '../../planning/resolve.ts'
import { createProject } from '../../planning/service.ts'
import { kekFromBytes } from '../../secrets/kek.ts'
import { grantSecret, setSecret } from '../../secrets/service.ts'
import { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { type TestDb, testDb } from '../../test-support/db.ts'
import { callTool, listHubCalls, memberReadCaller } from './calls.ts'
import { setProvider } from './settings.ts'
import { mintHubToken } from './tokens.ts'

// The hub end to end: a run's agent calls the machine's hub over MCP, the hub forwards to the control plane, the
// control plane calls a fake tracker API with the vault value. The machine side (hub process, run env) never holds
// the credential, and the audit never holds a value. A human's read from the web (the issues page) takes the same path
// from callTool on, with no run.

const CANARY = 'dr-canary-hub-5c1e9a0b7d3f'
const tenantWide = { project: null, environment: 'default' }
const listen = async (server: Server) => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

let t: TestDb
const vault = new Vault(kekFromBytes(randomBytes(32)))
let app: ReturnType<typeof buildServer>
let controlPlane: string
// What the fake tracker API received.
const seen: { authorization: string | undefined; body: string }[] = []
let tracker: Server
let trackerUrl: string

before(async () => {
  t = await testDb()
  app = buildServer({ db: t.db, logger: false, vault })
  controlPlane = await app.listen({ host: '127.0.0.1', port: 0 })
  tracker = createServer((req: IncomingMessage, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      seen.push({ authorization: req.headers.authorization, body })
      const { variables } = JSON.parse(body) as { variables: { id?: string } }
      const status = variables.id === 'ENG-401' ? 401 : variables.id === 'ENG-404' ? 404 : 200
      res.writeHead(status, { 'content-type': 'application/json' })
      // A refused key echoed back, as some services do: the audit must not keep it.
      if (variables.id === 'ENG-401')
        res.end(JSON.stringify({ errors: [{ message: `bad key ${req.headers.authorization}` }] }))
      else if (status === 404) res.end(JSON.stringify({ errors: [{ message: 'not found' }] }))
      else {
        const issue = { id: 'i-1', identifier: variables.id, title: 'Fix it', labels: { nodes: [{ name: 'bug' }] } }
        res.end(JSON.stringify({ data: { issue } }))
      }
    })
  })
  trackerUrl = await listen(tracker)
})

after(async () => {
  await app.close()
  tracker.close()
})

// A tenant with the tracker key in the vault, a hub run and an agent run of job type `work` both running on one
// machine, and a hub process holding the hub run's token.
async function setup(workHub = 'hub: { families: [linear, github] }') {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(human, { key: 'alpha', name: 'Alpha' })
  const hubDef = parseJobTypeFile('key: hub\ncommand: { program: devrounds-hub }\nhub: { serve: true }\n')
  const workDef = parseJobTypeFile(`key: work\ncommand: { program: agent }\n${workHub}\n`)
  await putJobType(human, 'alpha', hubDef)
  await putJobType(human, 'alpha', workDef)
  await setSecret(human, vault, { name: 'linear-api-key', scope: tenantWide, value: CANARY })
  await grantSecret(human, 'linear-api-key', tenantWide, { provider: 'linear' })
  await setProvider(human, 'issue-tracking', 'linear', { config: { url: trackerUrl } })
  const { code } = await createPairingCode(human, 'build-01')
  const { machineId } = await redeemPairingCode(
    t.db,
    new PairingLimiter(),
    code,
    { os: 'windows', version: '1' },
    '::1',
  )
  const start = async (key: string) => {
    const run = await enqueueRun(human, { projectKey: 'alpha', jobTypeKey: key, cwd: 'C:\\work' })
    await t.admin
      .updateTable('runs')
      .set({ state: 'running', machine_id: machineId })
      .where('id', '=', run.id)
      .execute()
    const def = key === 'hub' ? hubDef : workDef
    const token = await withTenant(t.db, tenant.tenantId, (trx) =>
      mintHubToken(trx, tenant.tenantId, run.id, def.hub ?? assert.fail('hub block'), 600),
    )
    return { runId: run.id, token }
  }
  const hubRun = await start('hub')
  const work = await start('work')
  const hub = createHubServer({ controlPlane, token: hubRun.token })
  const hubUrl = await listen(hub)
  let id = 0
  const rpc = async (method: string, params: unknown, token = work.token) => {
    const res = await fetch(`${hubUrl}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    })
    return (await res.json()) as { result?: Record<string, unknown>; error?: { code: number; data?: { code: string } } }
  }
  const call = async (name: string, args: Record<string, unknown>, token?: string) =>
    (await rpc('tools/call', { name, arguments: args }, token)).result as {
      isError: boolean
      structuredContent: Record<string, unknown>
    }
  const calls = () =>
    t.admin.selectFrom('hub_calls').selectAll().where('tenant_id', '=', tenant.tenantId).orderBy('at').execute()
  after(() => hub.close())
  return { tenant, human, work, hubRun, rpc, call, calls }
}

test('a run reads an issue through the hub; the key stays in the control plane and the audit holds no value', async () => {
  const { tenant, work, rpc, call, calls } = await setup()
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {} })
  assert.equal((init.result?.serverInfo as { name: string } | undefined)?.name, 'devrounds-hub')
  const listed = (await rpc('tools/list', {})).result?.tools as { name: string }[]
  // Only the families the job type lists.
  assert.ok(listed.every((tool) => /^(linear|github)_/.test(tool.name)))
  assert.ok(listed.some((tool) => tool.name === 'linear_get_issue'))

  const read = await call('linear_get_issue', { id: 'ENG-7' })
  assert.equal(read.isError, false)
  assert.deepEqual(read.structuredContent, { id: 'i-1', identifier: 'ENG-7', title: 'Fix it', labels: ['bug'] })
  assert.equal(seen.at(-1)?.authorization, `Bearer ${CANARY}`)

  const refused = await call('linear_get_issue', { id: 'ENG-401' })
  assert.equal(refused.isError, true)
  assert.equal(refused.structuredContent.code, 'DR506')
  assert.ok(!JSON.stringify(refused).includes(CANARY), JSON.stringify(refused))
  // An id the service does not have (404) is the caller's mistake: refused, so the provider does not read as failing.
  assert.equal((await call('linear_get_issue', { id: 'ENG-404' })).structuredContent.code, 'DR506')

  const rows = await calls()
  assert.deepEqual(
    rows.map((row) => [row.tool, row.outcome, row.error_code, row.run_id]),
    [
      ['linear_get_issue', 'ok', null, work.runId],
      ['linear_get_issue', 'error', 'DR506', work.runId],
      ['linear_get_issue', 'refused', 'DR506', work.runId],
    ],
  )
  const audit = JSON.stringify(rows)
  for (const value of [CANARY, 'ENG-7', 'ENG-401', 'ENG-404', work.token]) assert.ok(!audit.includes(value), value)
  // The use of the key is attributed to the run and the tool.
  const uses = await t.admin
    .selectFrom('secret_uses')
    .select(['run_id', 'provider'])
    .where('tenant_id', '=', tenant.tenantId)
    .execute()
  assert.ok(uses.length > 0 && uses.every((use) => use.run_id === work.runId && use.provider === 'linear'))
})

test('a token dies with its run, and the hub cannot stand in for a run', async () => {
  const { work, hubRun, call } = await setup()
  assert.equal((await call('linear_get_issue', { id: 'ENG-1' })).isError, false)
  // The hub's own token is no client token.
  assert.equal((await call('linear_get_issue', { id: 'ENG-1' }, hubRun.token)).structuredContent.code, 'DR454')
  await t.admin.updateTable('runs').set({ state: 'finished' }).where('id', '=', work.runId).execute()
  const dead = await call('linear_get_issue', { id: 'ENG-1' })
  assert.equal(dead.structuredContent.code, 'DR454')
})

test('publish-external needs a human-set allow_publish; an agent cannot raise it', async () => {
  const { tenant, call, calls } = await setup()
  const refused = await call('github_create_comment', { repo: 'acme/app', number: 1, body: 'hi' })
  assert.equal(refused.structuredContent.code, 'DR455')
  assert.deepEqual(
    (await calls()).map((row) => [row.outcome, row.requests]),
    [['refused', []]],
  )
  const agent: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.agent.id, kind: 'agent' } }
  const raised = parseJobTypeFile(
    'key: work\ncommand: { program: agent }\nhub: { families: [github], allow_publish: [github_create_comment] }\n',
  )
  await assert.rejects(putJobType(agent, 'alpha', raised), (err: unknown) => {
    return err instanceof DevRoundsError && err.code === 'DR453' && String(err.data.action).includes('allow_publish')
  })
})

test('a human reads the tracker from the web with read tools only; an agent cannot, and the audit has no run', async () => {
  const { tenant, human, calls } = await setup()
  const caller = await memberReadCaller(human, 'alpha')
  assert.deepEqual(await callTool(t.db, vault, caller, 'linear_get_issue', { id: 'ENG-9' }), {
    id: 'i-1',
    identifier: 'ENG-9',
    title: 'Fix it',
    labels: ['bug'],
  })
  await assert.rejects(
    callTool(t.db, vault, caller, 'linear_save_issue', { id: 'ENG-9', title: 'x' }),
    (err: unknown) => err instanceof DevRoundsError && err.code === 'DR404',
  )
  const agent: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.agent.id, kind: 'agent' } }
  await assert.rejects(
    memberReadCaller(agent, 'alpha'),
    (err: unknown) => err instanceof DevRoundsError && err.code === 'DR453',
  )

  const rows = await calls()
  assert.deepEqual(
    rows.map((row) => [row.tool, row.outcome, row.error_code, row.run_id, row.machine_id, row.member_id]),
    [
      ['linear_get_issue', 'ok', null, null, null, tenant.human.id],
      // Refused before any secret is read or any request leaves.
      ['linear_save_issue', 'refused', 'DR404', null, null, tenant.human.id],
    ],
  )
  assert.ok(!JSON.stringify(rows).includes(CANARY))
  const listed = await listHubCalls(human, { limit: 10 })
  assert.deepEqual(
    listed.map((c) => [c.tool, c.run, c.machine, c.member]),
    [
      ['linear_save_issue', null, null, 'human'],
      ['linear_get_issue', null, null, 'human'],
    ],
  )
  assert.deepEqual(
    (await listHubCalls(human, { outcome: 'refused', limit: 10 })).map((c) => c.tool),
    ['linear_save_issue'],
  )
})
