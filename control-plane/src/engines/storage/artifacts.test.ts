import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { link, mkdir, mkdtemp, readdir, symlink, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { buildServer } from '../../api/server.ts'
import { createToken } from '../../auth/tokens.ts'
import { readArtifactFile } from '../../hub/artifact-path.ts'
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
import { removeDir } from '../../test-support/remove-dir.ts'
import { setProvider } from '../hub/settings.ts'
import { mintHubToken } from '../hub/tokens.ts'
import { pruneExpiredArtifacts } from './artifacts.ts'

// Artifacts end to end: a run's agent calls artifact_put on its machine's hub, the hub reads the file and uploads it to
// the control plane with the run's token, the control plane stores it in local-fs (private) or a fake S3 (unlisted).
// What would fail silently is covered: an unlisted HAR or trace, a guessable public key, an expiry that never runs,
// one tenant reading another's private bytes, and an upload a run's tokens do not allow.

const SECRET_KEY = 'dr-canary-s3-secret-9d2e41b07a'
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(64)])
const tenantWide = { project: null, environment: 'default' }
const listen = async (server: Server) => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

let t: TestDb
const vault = new Vault(kekFromBytes(randomBytes(32)))
let root: string
let files: string
let app: ReturnType<typeof buildServer>
let controlPlane: string
// The fake S3: objects by path, and what it was asked.
const objects = new Map<string, Buffer>()
const seen: { method: string; path: string; authorization: string | undefined }[] = []
let s3: Server
let s3Url: string

before(async () => {
  t = await testDb()
  root = await mkdtemp(join(tmpdir(), 'devrounds-artifacts-'))
  files = await mkdtemp(join(tmpdir(), 'devrounds-artifact-files-'))
  app = buildServer({ db: t.db, logger: false, vault, artifactsRoot: root, publicUrl: 'https://pub.example.test' })
  controlPlane = await app.listen({ host: '127.0.0.1', port: 0 })
  s3 = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const path = decodeURIComponent(new URL(req.url ?? '/', 'http://s3').pathname)
      seen.push({ method: req.method ?? '', path, authorization: req.headers.authorization })
      if (req.method === 'PUT') objects.set(path, Buffer.concat(chunks))
      if (req.method === 'DELETE') objects.delete(path)
      const found = req.method === 'GET' ? objects.get(path) : undefined
      res.writeHead(req.method === 'DELETE' ? 204 : req.method === 'GET' && !found ? 404 : 200)
      res.end(found)
    })
  })
  s3Url = await listen(s3)
})

after(async () => {
  await app.close()
  s3.close()
  await removeDir(root)
  await removeDir(files)
})

// A tenant with project `alpha`, the fake S3 configured with its keys in the vault, a hub run and an agent run of job
// type `work` on one machine working in its own directory, and the hub process holding the hub run's token. `work` may
// publish unlisted artifacts unless `workHub` says otherwise. `.devrounds` inside the workspace stands for the
// DevRounds home the hub must never read from.
async function setup(
  workHub = 'hub: { families: [artifact], max_risk: write-internal, allow_publish: [artifact_put] }',
) {
  const workspace = await mkdtemp(join(files, 'ws-'))
  const home = join(workspace, '.devrounds')
  await mkdir(home)
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(human, { key: 'alpha', name: 'Alpha' })
  const hubDef = parseJobTypeFile('key: hub\ncommand: { program: devrounds-hub }\nhub: { serve: true }\n')
  const workDef = parseJobTypeFile(`key: work\ncommand: { program: agent }\n${workHub}\n`)
  await putJobType(human, 'alpha', hubDef)
  await putJobType(human, 'alpha', workDef)
  for (const [name, value] of [
    ['s3-access-key-id', 'AKIDEXAMPLE0001'],
    ['s3-secret-access-key', SECRET_KEY],
  ]) {
    await setSecret(human, vault, { name, scope: tenantWide, value })
    await grantSecret(human, name, tenantWide, { provider: 's3' })
  }
  await setProvider(human, 'storage', 's3', {
    config: { url: s3Url, bucket: 'shots' },
  })
  const { code } = await createPairingCode(human, 'build-01')
  const { machineId } = await redeemPairingCode(
    t.db,
    new PairingLimiter(),
    code,
    { os: 'windows', version: '1' },
    '::1',
  )
  const start = async (key: string) => {
    const run = await enqueueRun(human, { projectKey: 'alpha', jobTypeKey: key, cwd: workspace })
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
  const hub = createHubServer({ controlPlane, token: hubRun.token, artifactDirs: [], deniedDirs: [home] })
  const hubUrl = await listen(hub)
  after(() => hub.close())
  let id = 0
  const rpc = async (method: string, params: unknown) => {
    const res = await fetch(`${hubUrl}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${work.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    })
    return (await res.json()) as { result?: Record<string, unknown> }
  }
  // Uploads the file at `path` with artifact_put.
  const putAt = async (path: string, args: Record<string, unknown>) =>
    (await rpc('tools/call', { name: 'artifact_put', arguments: { path, ...args } })).result as {
      isError: boolean
      structuredContent: Record<string, unknown>
    }
  // Writes `bytes` to a file in the run's workspace and uploads it.
  const put = async (name: string, args: Record<string, unknown>, bytes: Buffer = PNG) => {
    const path = join(workspace, `${randomBytes(6).toString('hex')}-${name}`)
    await writeFile(path, bytes)
    return putAt(path, { name, ...args })
  }
  const rows = () =>
    t.admin.selectFrom('artifacts').selectAll().where('tenant_id', '=', tenant.tenantId).orderBy('created_at').execute()
  const token = await createToken(t.admin, tenant.tenantId, 'human', 'human')
  const read = (artifactId: string, bearer = token) =>
    app.inject({
      method: 'GET',
      url: `/api/projects/alpha/artifacts/${artifactId}`,
      headers: { authorization: `Bearer ${bearer}` },
    })
  return { tenant, work, workspace, home, rpc, put, putAt, rows, read, token }
}

const toolSchema = async (rpc: Awaited<ReturnType<typeof setup>>['rpc']) => {
  const tools = (await rpc('tools/list', {})).result?.tools as { name: string; inputSchema: { properties: object } }[]
  return tools.find((tool) => tool.name === 'artifact_put')
}

test('HAR and traces are always private: the tool refuses them unlisted, and so does the table', async () => {
  const { put, rows } = await setup()
  for (const [kind, name] of [
    ['har', 'session.har'],
    ['trace', 'trace.zip'],
    ['video', 'run.webm'],
  ]) {
    const refused = await put(name, { kind, visibility: 'unlisted' })
    assert.equal(refused.isError, true)
    assert.equal(refused.structuredContent.code, 'DR106', JSON.stringify(refused))
  }
  // Nothing reached the bucket for them.
  assert.ok(!seen.some((s) => /\.(har|zip|webm)$/.test(s.path)))
  const ok = await put('session.har', { kind: 'har' })
  assert.equal(ok.isError, false, JSON.stringify(ok))
  const [row] = await rows()
  assert.equal(row?.visibility, 'private')
  // Defense in depth: no write path can turn it unlisted.
  await assert.rejects(
    t.admin
      .updateTable('artifacts')
      .set({ visibility: 'unlisted', url: 'https://pub.example.test/x/session.har' })
      .where('id', '=', row?.id ?? '')
      .execute(),
    /artifacts_.*check|violates check constraint/,
  )
})

test('an unlisted screenshot gets a 128-bit random key and expires within 15 days', async () => {
  const { put, rows } = await setup()
  const first = await put('shot.png', { kind: 'screenshot', visibility: 'unlisted' })
  const second = await put('shot.png', { kind: 'screenshot', visibility: 'unlisted' })
  assert.equal(first.isError, false, JSON.stringify(first))
  assert.equal(second.isError, false, JSON.stringify(second))
  const unlisted = await rows()
  assert.equal(unlisted.length, 2)
  const prefixes = unlisted.map((row) => {
    const match = /^([0-9a-f]{32})\/shot\.png$/.exec(row.object_key)
    assert.ok(match, row.object_key)
    // Served by the control plane, not by a bucket address.
    assert.equal(row.url, `https://pub.example.test/a/${row.object_key}`)
    const lifetime = new Date(row.expires_at ?? 0).getTime() - new Date(row.created_at).getTime()
    assert.ok(lifetime > 14.9 * 86_400_000 && lifetime <= 15 * 86_400_000, String(lifetime))
    assert.deepEqual(objects.get(`/shots/${row.object_key}`), PNG)
    return match[1]
  })
  assert.notEqual(prefixes[0], prefixes[1])
  // Signed with the vault key, which never reached the machine or the audit.
  const put1 = seen.find((s) => s.method === 'PUT' && s.path === `/shots/${unlisted[0]?.object_key}`)
  assert.match(put1?.authorization ?? '', /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE0001\//)
  const audit = await t.admin.selectFrom('hub_calls').selectAll().where('tool', '=', 'artifact_put').execute()
  assert.ok(!JSON.stringify(audit).includes(SECRET_KEY))
})

test('an unlisted artifact is read at /a/<key> with no token, and only while it has not expired', async () => {
  const { put, rows } = await setup()
  await put('shot.png', { kind: 'screenshot', visibility: 'unlisted' })
  await put('private.png', { kind: 'screenshot' })
  const [unlisted, priv] = await rows()
  assert.ok(unlisted && priv)
  const path = new URL(unlisted.url ?? '').pathname
  assert.equal(path, `/a/${unlisted.object_key}`)

  const open = await app.inject({ method: 'GET', url: path })
  assert.equal(open.statusCode, 200, open.body)
  assert.deepEqual(open.rawPayload, PNG)
  assert.equal(open.headers['content-type'], 'image/png')
  assert.equal(open.headers['x-content-type-options'], 'nosniff')

  // A private artifact's key, an unknown key and a malformed one all answer the same DR201.
  const [tenantId, object] = priv.object_key.split('/')
  const refused = [
    await app.inject({ method: 'GET', url: `/a/${tenantId}/${object}` }),
    await app.inject({ method: 'GET', url: `/a/${'0'.repeat(32)}/shot.png` }),
    await app.inject({ method: 'GET', url: '/a/short/shot.png' }),
  ]
  for (const res of refused) assert.equal(res.statusCode, 404, res.body)

  // The URL stops at expires_at, before the sweep has removed anything.
  await t.admin
    .updateTable('artifacts')
    .set({ expires_at: new Date(Date.now() - 1000) })
    .where('id', '=', unlisted.id)
    .execute()
  assert.equal((await app.inject({ method: 'GET', url: path })).statusCode, 404)
})

test('the expiry sweep deletes the object first, then the row, and leaves live artifacts alone', async () => {
  const { put, rows } = await setup()
  await put('old.png', { kind: 'screenshot', visibility: 'unlisted' })
  await put('old.txt', { kind: 'file' }, Buffer.from('old log'))
  await put('kept.png', { kind: 'screenshot' })
  const [oldUnlisted, oldPrivate, kept] = await rows()
  assert.ok(oldUnlisted && oldPrivate && kept)
  const privateDir = join(root, oldPrivate.tenant_id)
  assert.equal((await readdir(privateDir)).length, 2)
  await t.admin
    .updateTable('artifacts')
    .set({ expires_at: new Date(Date.now() - 60_000) })
    .where('id', 'in', [oldUnlisted.id, oldPrivate.id])
    .execute()

  assert.ok((await pruneExpiredArtifacts(t.db, vault, root, new Date())) >= 2)
  assert.deepEqual(
    (await rows()).map((row) => row.id),
    [kept.id],
  )
  assert.equal(objects.has(`/shots/${oldUnlisted.object_key}`), false)
  assert.ok(seen.some((s) => s.method === 'DELETE' && s.path === `/shots/${oldUnlisted.object_key}`))
  assert.deepEqual(await readdir(privateDir), [kept.object_key.split('/')[1]])
})

test("a private artifact's bytes are its tenant's members' only, and never served as a page", async () => {
  const { put, rows, read } = await setup()
  await put('shot.png', { kind: 'screenshot' })
  const [row] = await rows()
  assert.ok(row)
  const mine = await read(row.id)
  assert.equal(mine.statusCode, 200, mine.body)
  assert.deepEqual(mine.rawPayload, PNG)
  assert.equal(mine.headers['content-type'], 'image/png')
  assert.equal(mine.headers['x-content-type-options'], 'nosniff')
  assert.match(String(mine.headers['content-security-policy']), /sandbox/)

  // Another tenant, with a project of the same key and a valid token: the id does not exist for it.
  const other = await setup()
  const theirs = await other.read(row.id)
  assert.equal(theirs.json().code, 'DR201', theirs.body)
  const listed = await app.inject({
    method: 'GET',
    url: '/api/projects/alpha/artifacts',
    headers: { authorization: `Bearer ${other.token}` },
  })
  assert.deepEqual(listed.json(), { artifacts: [] })
})

test("an upload needs the run's live tokens and a job type that lists the artifact family", async () => {
  // No artifact family: the tool is not listed and a call is refused.
  const bare = await setup('hub: { families: [linear], max_risk: write-internal }')
  const tools = (await bare.rpc('tools/list', {})).result?.tools as { name: string }[]
  assert.ok(!tools.some((tool) => tool.name === 'artifact_put'))
  assert.equal((await bare.put('shot.png', { kind: 'screenshot' })).structuredContent.code, 'DR455')

  const { work, rpc, put, rows } = await setup()
  const listed = (await rpc('tools/list', {})).result?.tools as { name: string }[]
  assert.ok(listed.some((tool) => tool.name === 'artifact_put'))
  // Straight to the control plane without the hub's token: refused before the body is read.
  const direct = await fetch(`${controlPlane}/api/artifacts?kind=screenshot&name=x.png`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-devrounds-run-token': work.token },
    body: new Uint8Array(PNG),
  })
  assert.equal(((await direct.json()) as { code: string }).code, 'DR454')
  // The run ended: its token died with it.
  await t.admin.updateTable('runs').set({ state: 'finished' }).where('id', '=', work.runId).execute()
  assert.equal((await put('shot.png', { kind: 'screenshot' })).structuredContent.code, 'DR454')
  assert.deepEqual(await rows(), [])
})

test("the hub reads only the run's own files: not outside its workspace, not through a junction, not DevRounds' home", async () => {
  const { workspace, home, put, putAt, rows } = await setup()
  const outside = await mkdtemp(join(files, 'out-'))
  await writeFile(join(outside, 'secret.png'), PNG)
  await writeFile(join(home, 'config.png'), PNG)
  // A junction needs no privilege on Windows; on POSIX the type is ignored and it is a directory symlink.
  await symlink(outside, join(workspace, 'link'), 'junction')
  const refusals = [
    [join(outside, 'secret.png'), /outside the run's working directory/],
    [join(workspace, 'link', 'secret.png'), /outside the run's working directory/],
    [join(home, 'config.png'), /DevRounds' own directory/],
    ['secret.png', /absolute path/],
    [join(workspace, 'missing.png'), /cannot be read/],
  ] as const
  for (const [path, reason] of refusals) {
    const refused = await putAt(path, { kind: 'screenshot', visibility: 'unlisted' })
    assert.equal(refused.structuredContent.code, 'DR101', path)
    assert.match(String((refused.structuredContent.data as { reason: string }).reason), reason, path)
  }
  assert.deepEqual(await rows(), [])
  assert.equal((await put('inside.png', { kind: 'screenshot' })).isError, false)
  // An artifact directory an agent replaced with a junction to elsewhere is no root at all.
  const plantedRoot = join(files, `planted-${randomBytes(4).toString('hex')}`)
  await symlink(outside, plantedRoot, 'junction')
  const planted = await readArtifactFile(join(plantedRoot, 'secret.png'), [plantedRoot], [])
  assert.equal(planted.ok, false)
  // A hard link in the workspace to a file outside it is refused although its path is inside.
  await link(join(outside, 'secret.png'), join(workspace, 'hardlink.png'))
  const linked = await putAt(join(workspace, 'hardlink.png'), { kind: 'screenshot' })
  assert.match(String((linked.structuredContent.data as { reason: string }).reason), /hard link/)
})

test('only bytes that are an image can be unlisted, and the stored type comes from the bytes, not the name', async () => {
  const { put, rows, read } = await setup()
  const page = Buffer.from('<html><script>fetch("/api/secrets")</script></html>')
  // A page named as a picture is no screenshot.
  assert.equal(
    (await put('page.png', { kind: 'screenshot', visibility: 'unlisted' }, page)).structuredContent.code,
    'DR101',
  )
  // A text diff can quote a secret from the change: private only.
  const text = await put('change.diff', { kind: 'diff', visibility: 'unlisted' }, Buffer.from('+password=hunter2\n'))
  assert.equal(text.structuredContent.code, 'DR106', JSON.stringify(text))
  assert.equal(seen.filter((s) => /page\.png|change\.diff/.test(s.path)).length, 0)
  // An image diff may be unlisted, whatever its name says.
  assert.equal((await put('visual.diff', { kind: 'diff', visibility: 'unlisted' })).isError, false)
  // Private, a page named .png is kept as a download.
  assert.equal((await put('fake.png', { kind: 'file' }, page)).isError, false)
  const [imageDiff, fake] = await rows()
  assert.equal(imageDiff?.content_type, 'image/png')
  assert.equal(fake?.content_type, 'application/octet-stream')
  const served = await read(fake?.id ?? '')
  assert.match(String(served.headers['content-disposition']), /^attachment/)
  // Defense in depth: the table holds no unlisted artifact that is not an image.
  await assert.rejects(
    t.admin
      .updateTable('artifacts')
      .set({ content_type: 'text/plain' })
      .where('id', '=', imageDiff?.id ?? '')
      .execute(),
    /violates check constraint/,
  )
})

test('an unlisted upload publishes: it needs hub.allow_publish, and tools/list offers it only then', async () => {
  const internal = await setup('hub: { families: [artifact], max_risk: write-internal }')
  const shown = await toolSchema(internal.rpc)
  assert.ok(shown && !('visibility' in shown.inputSchema.properties), JSON.stringify(shown))
  const refused = await internal.put('shot.png', { kind: 'screenshot', visibility: 'unlisted' })
  assert.equal(refused.structuredContent.code, 'DR455', JSON.stringify(refused))
  assert.equal((await internal.put('shot.png', { kind: 'screenshot' })).isError, false)
  const audit = (tenantId: string) =>
    t.admin
      .selectFrom('hub_calls')
      .select(['risk', 'outcome'])
      .where('tenant_id', '=', tenantId)
      .where('tool', '=', 'artifact_put')
      .orderBy('at')
      .execute()
  assert.deepEqual(
    (await audit(internal.tenant.tenantId)).map((row) => [row.risk, row.outcome]),
    [
      ['publish-external', 'refused'],
      ['write-internal', 'ok'],
    ],
  )
  assert.deepEqual(
    (await internal.rows()).map((row) => row.visibility),
    ['private'],
  )

  const publishing = await setup()
  const offered = await toolSchema(publishing.rpc)
  assert.ok(offered && 'visibility' in offered.inputSchema.properties)
  assert.equal((await publishing.put('shot.png', { kind: 'screenshot', visibility: 'unlisted' })).isError, false)
  assert.deepEqual(
    (await audit(publishing.tenant.tenantId)).map((row) => [row.risk, row.outcome]),
    [['publish-external', 'ok']],
  )
})
