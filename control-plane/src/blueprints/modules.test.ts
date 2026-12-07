import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { setProvider } from '../engines/hub/settings.ts'
import type { Ctx } from '../planning/resolve.ts'
import { kekFromBytes } from '../secrets/kek.ts'
import { grantSecret, setSecret } from '../secrets/service.ts'
import { Vault } from '../secrets/vault.ts'
import { type TestDb, testDb } from '../test-support/db.ts'
import { type ProjectNewInput, projectNew } from './install.ts'
import { addProjectModule, listProjectModules } from './modules.ts'

// Why: a module is the one change DevRounds proposes to a repository that already has history. It must be a pull
// request that only adds files, never overwrite, and leave the project's records in step with what was proposed.
// The code host is a local fake that records every request.

type Seen = { method: string; path: string; body: Record<string, unknown> | null }

const vault = new Vault(kekFromBytes(randomBytes(32)))
const tenantWide = { project: null, environment: 'default' }
let t: TestDb
let fake: Server
let fakeUrl: string
const seen: Seen[] = []
// Per repository: whether it is empty, and the files its default branch has.
const repos = new Map<string, { empty: boolean; files: string[] }>()

before(async () => {
  t = await testDb()
  fake = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      const path = req.url ?? ''
      seen.push({ method: req.method ?? '', path, body: raw === '' ? null : JSON.parse(raw) })
      const answer = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      const name = /^\/repos\/[^/]+\/([^/?]+)/.exec(path)?.[1] ?? ''
      const repo = repos.get(name)
      if (!repo) return answer(404, { message: 'Not Found' })
      const base = `/repos/acme/${name}`
      if (path === base) return answer(200, { default_branch: 'main' })
      if (path.startsWith(`${base}/commits`)) {
        return repo.empty ? answer(409, { message: 'Git Repository is empty.' }) : answer(200, [{ sha: 'a' }])
      }
      if (path.startsWith(`${base}/git/trees/main`)) {
        return answer(200, { truncated: false, tree: repo.files.map((file) => ({ path: file, type: 'blob' })) })
      }
      if (path === `${base}/git/ref/heads/main`) return answer(200, { object: { sha: 'head-1' } })
      if (path === `${base}/git/commits/head-1`) return answer(200, { tree: { sha: 'tree-0' } })
      if (path === `${base}/git/refs`) return answer(201, {})
      if (path === `${base}/pulls`) return answer(201, { number: 12, html_url: `https://github.test/${name}/pull/12` })
      if (req.method === 'PUT') return answer(201, { commit: { sha: 'first' } })
      if (path.endsWith('/git/trees')) return answer(201, { sha: 'tree-1' })
      if (path.endsWith('/git/commits')) return answer(201, { sha: 'commit-1' })
      return answer(200, {})
    })
  })
  await new Promise<void>((done) => fake.listen(0, '127.0.0.1', done))
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
})

after(() => {
  fake.close()
})

async function setup() {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const agent: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.agent.id, kind: 'agent' } }
  await setSecret(human, vault, { name: 'github-token', scope: tenantWide, value: 'ghp_fake-token-value' })
  await grantSecret(human, 'github-token', tenantWide, { provider: 'github' })
  await setProvider(human, 'vcs', 'github', { config: { url: fakeUrl } })
  return { tenant, human, agent }
}

const start = (repo: string, extra: Partial<ProjectNewInput> = {}): ProjectNewInput => ({
  key: 'sample-app',
  name: 'Sample App',
  blueprint: 'web-app',
  repo: `acme/${repo}`,
  options: { web: 'none' },
  ...extra,
})

const writes = (repo: string) =>
  seen.filter((s) => s.method !== 'GET' && s.path.startsWith(`/repos/acme/${repo}`)).map((s) => `${s.method} ${s.path}`)

test('project new with a module records it as installed and puts its files in the first commit', async () => {
  const { human, tenant } = await setup()
  repos.set('with-login', { empty: true, files: [] })
  const made = await projectNew(
    human,
    vault,
    start('with-login', { modules: ['login'], options: { web: 'none', 'login.signup': 'open' } }),
  )
  assert.deepEqual(made.modules, [{ id: 'login', version: 1, options: { signup: 'open' } }])
  const tree = seen.find((s) => s.path === '/repos/acme/with-login/git/trees')?.body as { tree: { path: string }[] }
  assert.ok(tree.tree.some((f) => f.path === 'src/modules/login/index.ts'))
  assert.deepEqual(await listProjectModules(human, 'sample-app'), [
    { module: 'login', version: 1, options: { signup: 'open' }, state: 'installed', pullRequest: null },
  ])
  const rows = await t.admin
    .selectFrom('project_modules')
    .select('installed_by')
    .where('tenant_id', '=', tenant.tenantId)
    .execute()
  assert.deepEqual(rows, [{ installed_by: tenant.human.id }])
})

test('an unknown module, or an option of a module that is not listed, is refused before the repository is read', async () => {
  const { human } = await setup()
  repos.set('unknown-module', { empty: true, files: [] })
  await assert.rejects(projectNew(human, vault, start('unknown-module', { modules: ['nope'] })), /DR201/)
  await assert.rejects(
    projectNew(human, vault, start('unknown-module', { options: { 'login.signup': 'open' } })),
    /DR101/,
  )
  assert.equal(seen.filter((s) => s.path.includes('unknown-module')).length, 0)
})

test('module add opens a pull request on devrounds/module-<id> that only adds files', async () => {
  const { human } = await setup()
  repos.set('plain', { empty: true, files: [] })
  await projectNew(human, vault, start('plain'))
  repos.set('plain', { empty: false, files: ['package.json', 'src/app.ts', 'src/modules.ts'] })
  const added = await addProjectModule(human, vault, { project: 'sample-app', module: 'login' })
  assert.deepEqual(added.proposal, {
    branch: 'devrounds/module-login',
    commit: 'commit-1',
    pullRequest: 12,
    url: 'https://github.test/plain/pull/12',
  })
  assert.deepEqual(added.files.map((f) => f.path).sort(), [
    'src/modules/login/auth.ts',
    'src/modules/login/index.ts',
    'src/modules/login/login.test.ts',
    'src/modules/login/settings.ts',
  ])
  const sent = writes('plain').filter((request) => !request.includes('/git/trees'))
  assert.ok(sent.includes('POST /repos/acme/plain/git/refs'))
  assert.ok(sent.includes('POST /repos/acme/plain/pulls'))
  const pull = seen.find((s) => s.path === '/repos/acme/plain/pulls')?.body as {
    head: string
    base: string
    body: string
  }
  assert.equal(pull.head, 'devrounds/module-login')
  assert.equal(pull.base, 'main')
  assert.match(pull.body, /AUTH_SECRET/)
  assert.deepEqual(await listProjectModules(human, 'sample-app'), [
    { module: 'login', version: 1, options: { signup: 'invite-only' }, state: 'proposed', pullRequest: 12 },
  ])
})

test('a file the module would add that the repository already has is DR369 and nothing is written', async () => {
  const { human } = await setup()
  repos.set('moved', { empty: true, files: [] })
  await projectNew(human, vault, start('moved'))
  repos.set('moved', { empty: false, files: ['src/modules/login/index.ts'] })
  const before = writes('moved').length
  await assert.rejects(addProjectModule(human, vault, { project: 'sample-app', module: 'login' }), /DR369/)
  assert.equal(writes('moved').length, before)
  assert.deepEqual(await listProjectModules(human, 'sample-app'), [])
})

test('a dry run renders the files and never reads or writes the repository', async () => {
  const { human } = await setup()
  repos.set('dry', { empty: true, files: [] })
  await projectNew(human, vault, start('dry'))
  const count = seen.filter((s) => s.path.startsWith('/repos/acme/dry')).length
  const added = await addProjectModule(human, vault, { project: 'sample-app', module: 'login', dryRun: true })
  assert.equal(added.proposal, undefined)
  assert.equal(added.files.length, 4)
  assert.equal(seen.filter((s) => s.path.startsWith('/repos/acme/dry')).length, count)
})

test('an agent, an unknown module and a project without a blueprint are refused', async () => {
  const { human, agent } = await setup()
  repos.set('refusals', { empty: true, files: [] })
  await projectNew(human, vault, start('refusals'))
  await assert.rejects(addProjectModule(agent, vault, { project: 'sample-app', module: 'login' }), /DR453/)
  await assert.rejects(addProjectModule(human, vault, { project: 'sample-app', module: 'nope' }), /DR201/)
  await assert.rejects(addProjectModule(human, vault, { project: 'ghost', module: 'login' }), /DR201/)
})
