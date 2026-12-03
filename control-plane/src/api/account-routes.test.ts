import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createToken } from '../auth/tokens.ts'
import { type TestDb, testDb } from '../test-support/db.ts'
import { buildServer } from './server.ts'

// Why this test: token writes from the web hand out and cut off access. A slip here is silent (nothing fails, a
// member just gains or keeps access it should not), so the rules auth/account.ts enforces are pinned down.

let t: TestDb
let app: ReturnType<typeof buildServer>

before(async () => {
  t = await testDb()
  app = buildServer({ db: t.db, logger: false })
  await app.ready()
})

after(() => app.close())

const call = (authorization: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api/account${url}`, headers: { authorization }, payload: payload as object })

async function setup() {
  const tenant = await t.newTenant()
  const bearer = async (name: string, kind: 'human' | 'agent') =>
    `Bearer ${await createToken(t.admin, tenant.tenantId, name, kind)}`
  const human = await bearer('human', 'human')
  const other = await bearer('other', 'human')
  const agent = await bearer('agent', 'agent')
  const view = (await call(human, 'GET', '/')).json()
  const id = (name: string) => view.members.find((m: { name: string }) => m.name === name).id as string
  return { human, other, agent, ids: { human: id('human'), other: id('other'), agent: id('agent') } }
}

test('a human makes tokens for itself and for an agent, never for another human, and revokes them', async () => {
  const { human, agent, ids } = await setup()
  const made = await call(human, 'POST', '/tokens', { member: ids.agent })
  assert.equal(made.statusCode, 200, made.body)
  assert.match(made.json().token, /^drt_/)
  const refused = await call(human, 'POST', '/tokens', { member: ids.other })
  assert.equal(refused.json().code, 'DR453')

  const revoked = await call(human, 'DELETE', `/tokens/${made.json().id}`)
  assert.equal(revoked.statusCode, 200, revoked.body)
  assert.equal((await call(`Bearer ${made.json().token}`, 'GET', '/')).statusCode, 401)
  // The agent's original token still works and sees only itself.
  const seen = (await call(agent, 'GET', '/')).json()
  assert.equal(seen.me.name, 'agent')
  assert.deepEqual(seen.members, [])
})

test('an agent cannot make or revoke tokens', async () => {
  const { agent, ids } = await setup()
  assert.equal((await call(agent, 'POST', '/tokens', { member: ids.agent })).json().code, 'DR453')
  const view = (await call(agent, 'GET', '/')).json()
  assert.equal((await call(agent, 'DELETE', `/tokens/${view.me.tokens[0].id}`)).json().code, 'DR453')
})

test("another tenant's token id is not found", async () => {
  const a = await setup()
  const b = await setup()
  const bTokens = (await call(b.human, 'GET', '/')).json().me.tokens
  assert.equal((await call(a.human, 'DELETE', `/tokens/${bTokens[0].id}`)).json().code, 'DR201')
})
