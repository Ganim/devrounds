import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { sql } from 'kysely'
import { buildServer } from '../api/server.ts'
import { createToken } from '../auth/tokens.ts'
import { setProvider } from '../engines/hub/settings.ts'
import { linkRepo } from '../engines/webhooks/service.ts'
import type { Ctx } from '../planning/resolve.ts'
import { addTask, createProject } from '../planning/service.ts'
import { kekFromBytes } from '../secrets/kek.ts'
import { grantSecret, setSecret } from '../secrets/service.ts'
import { Vault } from '../secrets/vault.ts'
import { type TestDb, testDb } from '../test-support/db.ts'

// Why: the code viewer is the one place the control plane reads repository files (P7 design §2.D 20). Its promise is
// that a file passes through: no table keeps any of it and no cache may store the answer. A change that logged a body,
// cached a tree or put a file in an audit row would break that silently, so this reads a file carrying a sentinel
// through the real routes against a fake code host, then searches every table for the sentinel.

const SENTINEL = `repo-file-sentinel-${randomUUID()}`
const tenantWide = { project: null, environment: 'default' }

let t: TestDb
const vault = new Vault(kekFromBytes(randomBytes(32)))
let app: ReturnType<typeof buildServer>
let fake: Server
let fakeUrl: string
const requested: string[] = []

const b64 = (bytes: Buffer | string) => Buffer.from(bytes).toString('base64')

function githubAnswer(path: string): [number, unknown] {
  if (path === '/repos/acme/app') return [200, { default_branch: 'main' }]
  if (path === '/repos/acme/app/contents?ref=main') {
    return [
      200,
      [
        { name: 'z.ts', path: 'z.ts', type: 'file', size: 3 },
        { name: 'src', path: 'src', type: 'dir', size: 0 },
      ],
    ]
  }
  if (path === '/repos/acme/app/contents/src/app.ts?ref=main') {
    const text = `export const marker = '${SENTINEL}'\n`
    return [200, { type: 'file', size: text.length, sha: 's1', encoding: 'base64', content: b64(text) }]
  }
  if (path === '/repos/acme/app/contents/big.bin?ref=main') {
    return [200, { type: 'file', size: 5 * 1024 * 1024, sha: 's2', encoding: 'none', content: '' }]
  }
  if (path === '/repos/acme/app/contents/logo.png?ref=main') {
    return [200, { type: 'file', size: 4, sha: 's3', encoding: 'base64', content: b64(Buffer.from([137, 80, 0, 1])) }]
  }
  if (path.startsWith('/repos/acme/app/pulls/7/files')) {
    return [
      200,
      [
        {
          filename: 'src/app.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          patch: `@@ -0,0 +1 @@\n+${SENTINEL}`,
        },
      ],
    ]
  }
  return [404, { message: 'Not Found' }]
}

before(async () => {
  t = await testDb()
  app = buildServer({ db: t.db, logger: false, vault })
  await app.ready()
  fake = createServer((req, res) => {
    requested.push(req.url ?? '')
    const [status, body] = githubAnswer(req.url ?? '')
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  })
  await new Promise<void>((done) => fake.listen(0, '127.0.0.1', done))
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
})

after(async () => {
  await app.close()
  fake.close()
})

async function setup() {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(human, { key: 'alpha', name: 'Alpha' })
  await setSecret(human, vault, { name: 'github-token', scope: tenantWide, value: 'ghp_test_code_viewer' })
  await grantSecret(human, 'github-token', tenantWide, { provider: 'github' })
  await setProvider(human, 'vcs', 'github', { config: { url: fakeUrl } })
  await linkRepo(human, { provider: 'github', repo: 'acme/app', project: 'alpha' })
  const authorization = `Bearer ${await createToken(t.admin, tenant.tenantId, 'human', 'human')}`
  const get = (url: string) =>
    app.inject({ method: 'GET', url: `/api/projects/alpha${url}`, headers: { authorization } })
  return { tenant, human, get }
}

// Every row of every table, as text, holding `needle`: what the control plane kept of a file.
async function tablesHolding(needle: string): Promise<string[]> {
  const tables = await sql<{ s: string; n: string }>`
    select table_schema as s, table_name as n from information_schema.tables
    where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`.execute(t.admin)
  const found: string[] = []
  for (const { s, n } of tables.rows) {
    const hit = await sql<{
      c: string
    }>`select count(*) as c from ${sql.table(`${s}.${n}`)} as x where x::text like ${`%${needle}%`}`.execute(t.admin)
    if (Number(hit.rows[0]?.c) > 0) found.push(`${s}.${n}`)
  }
  return found
}

test('files pass through: shown to the member, answered no-store, and kept in no table', async () => {
  const { get } = await setup()

  const tree = await get('/code/tree')
  assert.equal(tree.statusCode, 200, tree.body)
  assert.equal(tree.headers['cache-control'], 'private, no-store')
  assert.equal(tree.json().ref, 'main')
  assert.deepEqual(
    tree.json().entries.map((e: { path: string }) => e.path),
    ['src', 'z.ts'],
    'directories first',
  )

  const file = await get('/code/file?path=src/app.ts')
  assert.equal(file.statusCode, 200, file.body)
  assert.equal(file.headers['cache-control'], 'private, no-store')
  assert.ok(file.json().text.includes(SENTINEL))
  assert.equal(file.json().webUrl, `${fakeUrl}/acme/app/blob/main/src/app.ts`)

  const big = await get('/code/file?path=big.bin')
  assert.deepEqual([big.json().text, big.json().withheld], [null, 'too-large'])
  const binary = await get('/code/file?path=logo.png')
  assert.deepEqual([binary.json().text, binary.json().withheld], [null, 'binary'])

  assert.ok((await tablesHolding('acme/app')).length > 0, 'the scan sees rows (the repository link)')
  assert.deepEqual(await tablesHolding(SENTINEL), [], 'a repository file was stored')
})

test("a task's pull request files are read from the host, no-store, and not kept", async () => {
  const { tenant, human, get } = await setup()
  await addTask(human, { projectKey: 'alpha', key: 'P1-T01', title: 'Change it' })
  const ids = await t.admin
    .selectFrom('tasks')
    .innerJoin('projects', 'projects.id', 'tasks.project_id')
    .select(['tasks.id as task', 'projects.id as project'])
    .where('tasks.tenant_id', '=', tenant.tenantId)
    .where('tasks.key', '=', 'P1-T01')
    .executeTakeFirstOrThrow()
  await t.admin
    .insertInto('pull_requests')
    .values({
      tenant_id: tenant.tenantId,
      project_id: ids.project,
      provider: 'github',
      repo: 'acme/app',
      number: 7,
      task_id: ids.task,
      title: 'Change it',
      draft: false,
      head_ref: 'feat',
      head_sha: null,
      base_ref: 'main',
      mergeable: null,
      review: null,
      ci: null,
      source_updated_at: null,
      last_event_at: new Date(),
      last_delivery_id: null,
      behind: null,
      url: null,
      merged_at: null,
      merge_commit_sha: null,
    })
    .execute()

  const changes = await get('/tasks/P1-T01/changes')
  assert.equal(changes.statusCode, 200, changes.body)
  assert.equal(changes.headers['cache-control'], 'private, no-store')
  const [pull] = changes.json().pulls
  assert.equal(pull.number, 7)
  assert.equal(pull.error, null)
  assert.deepEqual(
    pull.changes.map((c: { path: string; status: string }) => [c.path, c.status]),
    [['src/app.ts', 'modified']],
  )
  assert.deepEqual(await tablesHolding(SENTINEL), [], 'a pull request patch was stored')
})

test('a path that leaves the repository is refused before the host is asked', async () => {
  const { get } = await setup()
  const before = requested.length
  for (const path of ['../etc/passwd', 'src/../../x', '/abs']) {
    const res = await get(`/code/file?path=${encodeURIComponent(path)}`)
    assert.equal(res.statusCode, 400, `${path}: ${res.body}`)
    assert.equal(res.json().code, 'DR101')
    assert.equal(res.headers['cache-control'], 'private, no-store')
  }
  const other = await get('/code/tree?repo=acme/other')
  assert.equal(other.json().code, 'DR201', 'a repository the project has not linked')
  assert.equal(requested.length, before)
})
