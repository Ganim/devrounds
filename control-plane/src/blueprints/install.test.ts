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

// Why: `project new` makes the one write DevRounds does to a customer's repository on its own. It must refuse an agent
// and a repository that already has commits before writing anything, and a refused commit must leave no project.
// The code host is a local fake that records every request.

type Seen = { method: string; path: string; body: Record<string, unknown> | null }

const vault = new Vault(kekFromBytes(randomBytes(32)))
const tenantWide = { project: null, environment: 'default' }
let t: TestDb
let fake: Server
let fakeUrl: string
const seen: Seen[] = []
// Per repository name: what the fake answers.
const repos = new Map<string, { empty: boolean; breakTree?: boolean }>()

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
      const name = /^\/repos\/[^/]+\/([^/]+)/.exec(path)?.[1] ?? ''
      const repo = repos.get(name)
      if (!repo) return answer(404, { message: 'Not Found' })
      if (path === `/repos/acme/${name}` && req.method === 'GET') return answer(200, { default_branch: 'main' })
      if (path.startsWith(`/repos/acme/${name}/commits`)) {
        return repo.empty ? answer(409, { message: 'Git Repository is empty.' }) : answer(200, [{ sha: 'a' }])
      }
      if (req.method === 'PUT') return answer(201, { commit: { sha: 'first' } })
      if (path.endsWith('/git/trees'))
        return repo.breakTree ? answer(500, { message: 'boom' }) : answer(201, { sha: 'tree-1' })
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

const input = (repo: string, extra: Partial<ProjectNewInput> = {}): ProjectNewInput => ({
  key: 'sample-app',
  name: 'Sample App',
  blueprint: 'web-app',
  repo: `acme/${repo}`,
  ...extra,
})

const writes = (repo: string) =>
  seen.filter((s) => s.method !== 'GET' && s.path.startsWith(`/repos/acme/${repo}`)).map((s) => `${s.method} ${s.path}`)

test('an agent is refused before the repository is read', async () => {
  const { agent, tenant } = await setup()
  repos.set('agent-repo', { empty: true })
  await assert.rejects(projectNew(agent, vault, input('agent-repo')), /DR453/)
  assert.equal(seen.filter((s) => s.path.includes('agent-repo')).length, 0)
  const projects = await t.admin.selectFrom('projects').select('id').where('tenant_id', '=', tenant.tenantId).execute()
  assert.equal(projects.length, 0)
})

test('a repository with commits is DR368 and nothing is written anywhere', async () => {
  const { human, tenant } = await setup()
  repos.set('filled-repo', { empty: false })
  await assert.rejects(projectNew(human, vault, input('filled-repo')), /DR368/)
  assert.deepEqual(writes('filled-repo'), [])
  const projects = await t.admin.selectFrom('projects').select('id').where('tenant_id', '=', tenant.tenantId).execute()
  assert.equal(projects.length, 0)
})

test('an unknown blueprint or option is refused before the repository is read', async () => {
  const { human } = await setup()
  repos.set('unread-repo', { empty: true })
  await assert.rejects(projectNew(human, vault, input('unread-repo', { blueprint: 'nope' })), /DR201/)
  await assert.rejects(projectNew(human, vault, input('unread-repo', { options: { web: 'vue' } })), /DR101/)
  assert.equal(seen.filter((s) => s.path.includes('unread-repo')).length, 0)
})

test('an empty repository gets one commit and the project is set up in DevRounds', async () => {
  const { human, tenant } = await setup()
  repos.set('empty-repo', { empty: true })
  const made = await projectNew(human, vault, input('empty-repo', { options: { web: 'none' } }))
  assert.equal(made.commit, 'commit-1')
  assert.deepEqual(made.options, { web: 'none' })
  assert.deepEqual(writes('empty-repo'), [
    'PUT /repos/acme/empty-repo/contents/.gitignore',
    'POST /repos/acme/empty-repo/git/trees',
    'POST /repos/acme/empty-repo/git/commits',
    'PATCH /repos/acme/empty-repo/git/refs/heads/main',
  ])
  const tree = seen.find((s) => s.path === '/repos/acme/empty-repo/git/trees')?.body as { tree: { path: string }[] }
  assert.ok(tree.tree.some((f) => f.path === 'src/app.ts'))
  assert.ok(!tree.tree.some((f) => f.path.startsWith('web/')))

  const project = await t.admin
    .selectFrom('projects')
    .select(['id', 'name'])
    .where('tenant_id', '=', tenant.tenantId)
    .where('key', '=', 'sample-app')
    .executeTakeFirstOrThrow()
  assert.equal(project.name, 'Sample App')
  const jobTypes = await t.admin.selectFrom('job_types').select('key').where('project_id', '=', project.id).execute()
  assert.deepEqual(jobTypes.map((j) => j.key).sort(), ['lint', 'test', 'typecheck'])
  const conventions = await t.admin
    .selectFrom('convention_sets')
    .select(['version', 'state', 'decided_by'])
    .where('project_id', '=', project.id)
    .execute()
  assert.deepEqual(conventions, [{ version: 1, state: 'active', decided_by: tenant.human.id }])
  const phases = await t.admin.selectFrom('phases').select('key').where('project_id', '=', project.id).execute()
  assert.deepEqual(phases, [{ key: 'P0' }])
  const row = await t.admin
    .selectFrom('project_blueprints')
    .select(['blueprint', 'version', 'repo', 'commit_sha', 'created_by', 'render_sha'])
    .where('project_id', '=', project.id)
    .executeTakeFirstOrThrow()
  assert.deepEqual(
    { ...row, render_sha: row.render_sha.length },
    {
      blueprint: 'web-app',
      version: 1,
      repo: 'acme/empty-repo',
      commit_sha: 'commit-1',
      created_by: tenant.human.id,
      render_sha: 64,
    },
  )
})

test('a refused commit leaves no project behind, and the key can be used again', async () => {
  const { human, tenant } = await setup()
  repos.set('broken-repo', { empty: true, breakTree: true })
  await assert.rejects(projectNew(human, vault, input('broken-repo')), /DR506/)
  const left = await t.admin.selectFrom('projects').select('id').where('tenant_id', '=', tenant.tenantId).execute()
  assert.equal(left.length, 0)
  repos.set('fixed-repo', { empty: true })
  const made = await projectNew(human, vault, input('fixed-repo'))
  assert.equal(made.repo, 'acme/fixed-repo')
})

test('a project key already in use fails before the commit', async () => {
  const { human } = await setup()
  repos.set('first-repo', { empty: true })
  repos.set('second-repo', { empty: true })
  await projectNew(human, vault, input('first-repo'))
  await assert.rejects(projectNew(human, vault, input('second-repo')), /DR1|DR3/)
  assert.deepEqual(writes('second-repo'), [])
})
