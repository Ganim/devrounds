import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { copyFile, link, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { buildServer } from '../../api/server.ts'
import { createToken } from '../../auth/tokens.ts'
import type { DevRoundsError } from '../../errors/error.ts'
import { createHubServer, poolLink } from '../../hub/server.ts'
import { parseJobTypeFile } from '../../job-types/file.ts'
import { putJobType } from '../../job-types/service.ts'
import { enqueueRun } from '../../jobs/enqueue.ts'
import { createPairingCode, PairingLimiter, redeemPairingCode } from '../../machines/pairing.ts'
import type { Ctx } from '../../planning/resolve.ts'
import { createProject } from '../../planning/service.ts'
import { launcherFor } from '../../providers/playwright/driver.ts'
import { browsersDir, REVISION, verifiedBinary } from '../../providers/playwright/install.ts'
import { kekFromBytes } from '../../secrets/kek.ts'
import { grantSecret, resolveRunSecrets, runRedactor, setSecret } from '../../secrets/service.ts'
import { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { type TestDb, testDb } from '../../test-support/db.ts'
import { removeDir } from '../../test-support/remove-dir.ts'
import { mintHubToken } from '../hub/tokens.ts'
import type { ActAction, BrowserDriver, ContextDriver, PageDriver, StorageCookie, StorageState } from './contract.ts'
import { BrowserEngine, type BrowserLink } from './engine.ts'
import type { SnapshotNode } from './snapshot.ts'

// The browser tools end to end where a break would be silent: a run's agent calls them on the machine's hub, the hub
// asks the control plane first and audits after. Covered: no password or cookie in any answer, error or audit row; a
// login handed over only with a human's grant and only for its own origin; a trace stored private; a browser binary
// that differs from the pin refused. The browser is a fake here (what it shows is the test's choice, including a page
// that prints its cookies); one smoke test drives the pinned headless shell against a page this test serves, when it
// is installed under DEVROUNDS_BROWSERS_DIR.

// Distinct first characters, so a leaked prefix of either is told apart.
const PASSWORD = 'pw-canary-7f3a91c2e4d0'
const COOKIE = 'ck-canary-b81d06fa53e2'
// A login too short for the encoded-forms redactor (8+ characters): still redacted as written.
const SHORT = { username: 'qz', password: `Q& z"<'` }
const html = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#x27;' })[c] ?? c)
// How a page prints a value it got: written, in a URL, in a posted form, in JSON, in HTML.
const printed = (value: string) => [
  value,
  encodeURIComponent(value),
  encodeURIComponent(value).replaceAll('%20', '+'),
  JSON.stringify(value).slice(1, -1),
  html(value),
]
const SITE = 'http://app.example.test'
const OTHER = 'http://other.example.test'
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(32)])
const tenantWide = { project: null, environment: 'default' }

const listen = async (server: Server) => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

// A page that shows whatever leaks a real site can show: a "show password" field in plain text, document.cookie
// printed in the page, the password where a display clip would cut it (character 150 of a text, 290 of an error
// message), and an element whose failure message quotes both.
class FakePage implements PageDriver {
  readonly context: FakeContext
  current = 'about:blank'
  filled: { username: string; password: string } | null = null

  constructor(context: FakeContext) {
    this.context = context
  }

  async goto(url: string) {
    this.current = url
    // The site answers its login form with a session cookie.
    this.context.cookies.push({
      name: 'sid',
      value: COOKIE,
      domain: new URL(url).hostname,
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: false,
      sameSite: 'Lax',
    })
  }
  url() {
    return this.current
  }
  async title() {
    return `Welcome ${this.filled?.username ?? 'guest'}`
  }
  async collect(): Promise<SnapshotNode[]> {
    return [
      { ref: 'e1', role: 'textbox', name: 'Password', depth: 0, states: [], value: this.filled?.password ?? '' },
      { ref: null, role: 'text', name: `document.cookie = sid=${COOKIE}`, depth: 0, states: [] },
      { ref: null, role: 'text', name: `${'x'.repeat(150)}${this.filled?.password}`, depth: 0, states: [] },
      { ref: null, role: 'text', name: printed(this.filled?.password ?? '').join(' | '), depth: 0, states: [] },
      { ref: 'e2', role: 'button', name: 'Sign in', depth: 0, states: [] },
    ]
  }
  async act(ref: string, _action: ActAction, _value: string | undefined) {
    if (ref === 'e2') {
      throw new Error(
        `${'y'.repeat(290)}${this.filled?.password} <input value="${this.filled?.password}"> sid=${COOKIE}`,
      )
    }
  }
  async fillLogin(_origin: string, login: { username: string; password: string }) {
    this.filled = login
    return ['username', 'password']
  }
  async screenshot() {
    return PNG
  }
  async bringToFront() {}
  async close() {
    this.context.open = this.context.open.filter((page) => page !== this)
  }
}

class FakeContext implements ContextDriver {
  cookies: StorageCookie[] = []
  open: FakePage[] = []
  applied: StorageState | null = null

  pages() {
    return this.open
  }
  async newPage() {
    const page = new FakePage(this)
    this.open.push(page)
    return page
  }
  async storageState(): Promise<StorageState> {
    return { cookies: this.cookies, origins: [] }
  }
  async cookieValues() {
    return this.cookies.map((cookie) => cookie.value)
  }
  async applyState(state: StorageState) {
    this.applied = state
    this.cookies.push(...state.cookies)
  }
  // Slow on purpose: a second call of the run arriving meanwhile is what a race would let through.
  async startTrace() {
    await new Promise((done) => setTimeout(done, 300))
  }
  async stopTrace(path: string) {
    // A trace carries the context's cookies, which is why it may only ever be private.
    await writeFile(path, `PK trace with sid=${COOKIE}`)
  }
  closed = false
  async close() {
    this.closed = true
  }
}

class FakeBrowser implements BrowserDriver {
  contexts: FakeContext[] = []
  async newContext() {
    const context = new FakeContext()
    this.contexts.push(context)
    return context
  }
  async close() {}
  onDisconnected() {}
}

let t: TestDb
const kek = kekFromBytes(randomBytes(32))
const vault = new Vault(kek)
let root: string
let app: ReturnType<typeof buildServer>
let controlPlane: string

before(async () => {
  t = await testDb()
  root = await mkdtemp(join(tmpdir(), 'devrounds-browser-'))
  app = buildServer({ db: t.db, logger: false, vault, artifactsRoot: join(root, 'artifacts') })
  controlPlane = await app.listen({ host: '127.0.0.1', port: 0 })
})

after(async () => {
  await app.close()
  await removeDir(root)
})

// A tenant with project `alpha`, a hub run and an agent run of job type `work` on one machine, and the hub process
// holding the hub run's token with a browser engine on a fake browser.
async function setup(workHub = 'hub: { families: [browser, artifact], max_risk: write-internal }') {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(human, { key: 'alpha', name: 'Alpha' })
  const hubDef = parseJobTypeFile('key: hub\ncommand: { program: devrounds-hub }\nhub: { serve: true }\n')
  const workDef = parseJobTypeFile(`key: work\ncommand: { program: agent }\n${workHub}\n`)
  await putJobType(human, 'alpha', hubDef)
  await putJobType(human, 'alpha', workDef)
  const { code } = await createPairingCode(human, 'build-01')
  const { machineId } = await redeemPairingCode(
    t.db,
    new PairingLimiter(),
    code,
    { os: 'windows', version: '1' },
    '::1',
  )
  const start = async (key: string) => {
    const run = await enqueueRun(human, { projectKey: 'alpha', jobTypeKey: key, cwd: root })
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
  const browser = new FakeBrowser()
  let launches = 0
  const workDir = await mkdtemp(join(root, 'work-'))
  const engine = new BrowserEngine({
    launch: async () => {
      launches += 1
      return browser
    },
    workDir,
    provider: 'playwright',
    // The pool reports with the hub run's token, as hub/main.ts wires it.
    pool: poolLink(controlPlane, hubRun.token),
  })
  const hub = createHubServer({ controlPlane, token: hubRun.token, machineTools: engine })
  const hubUrl = await listen(hub)
  after(async () => {
    hub.close()
    await engine.close()
  })
  let id = 0
  const rpc = async (method: string, params: unknown, token = work.token) => {
    const res = await fetch(`${hubUrl}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    })
    return (await res.json()) as { result?: Record<string, unknown> }
  }
  // Every answer as the agent reads it: the content text and the structured copy.
  const answers: string[] = []
  const call = async (name: string, args: Record<string, unknown>, token = work.token) => {
    const result = (await rpc('tools/call', { name, arguments: args }, token)).result as {
      isError: boolean
      content: { text: string }[]
      structuredContent: Record<string, unknown>
    }
    answers.push(JSON.stringify(result))
    return result
  }
  const calls = () =>
    t.admin.selectFrom('hub_calls').selectAll().where('tenant_id', '=', tenant.tenantId).orderBy('at').execute()
  const setLogin = (name: string, value: unknown, kind: 'browser_login' | 'value' = 'browser_login') =>
    setSecret(human, vault, { name, scope: tenantWide, value: JSON.stringify(value), kind })
  const grant = (name: string) => grantSecret(human, name, tenantWide, { jobType: { project: 'alpha', key: 'work' } })
  return {
    tenant,
    human,
    work,
    rpc,
    call,
    calls,
    answers,
    browser,
    launches: () => launches,
    workDir,
    setLogin,
    grant,
    start,
    engine,
    machineId,
    hubRun,
  }
}

const login = { origin: SITE, username: 'robot', password: PASSWORD }

test('a granted login never enters a run environment, and the run output is redacted of it', async () => {
  const s = await setup()
  const account = { origin: SITE, username: 'robot-user-4c1e', password: PASSWORD }
  await s.setLogin('site-login', account)
  // The job type grant the hub needs is the subject a run's environment is resolved for.
  await s.grant('site-login')
  const jobType = await t.admin
    .selectFrom('job_types')
    .select(['id', 'project_id'])
    .where('tenant_id', '=', s.tenant.tenantId)
    .where('key', '=', 'work')
    .executeTakeFirstOrThrow()
  await assert.rejects(
    withTenant(t.db, s.tenant.tenantId, (trx) =>
      resolveRunSecrets(trx, vault, s.tenant.tenantId, {
        runId: s.work.runId,
        projectId: jobType.project_id,
        jobTypeId: jobType.id,
        jobTypeKey: 'work',
        taskId: null,
        memberId: s.tenant.human.id,
        wanted: [{ name: 'site-login', as: 'SITE_LOGIN', environment: 'default' }],
      }),
    ),
    (err: unknown) => (err as DevRoundsError).code === 'DR458',
  )
  const uses = await t.admin.selectFrom('secret_uses').select('id').where('run_id', '=', s.work.runId).execute()
  assert.equal(uses.length, 0)

  // Remembered as dispatch remembers a run without secrets: the login handed over later joins what is redacted.
  vault.remember(s.work.runId, [])
  assert.equal((await s.call('browser_open', { url: `${SITE}/signin`, login: 'site-login' })).isError, false)
  const ctx = { db: t.db, tenantId: s.tenant.tenantId }
  const line = `user ${account.username} pass ${account.password}`
  const redacted = 'user [secret:site-login] pass [secret:site-login]'
  assert.equal((await runRedactor(ctx, vault, s.work.runId))(line), redacted)
  // A restarted control plane reads it back from the run's use.
  assert.equal((await runRedactor(ctx, new Vault(kek), s.work.runId))(line), redacted)
})

test('a login is handed over only with a grant and for its own origin', async () => {
  const s = await setup()
  await s.setLogin('site-login', login)

  const refused = await s.call('browser_open', { url: `${SITE}/signin`, login: 'site-login' })
  assert.equal(refused.isError, true)
  assert.equal(refused.structuredContent.code, 'DR403')
  // Asked before any browser starts.
  assert.equal(s.launches(), 0)

  await s.grant('site-login')
  const elsewhere = await s.call('browser_open', { url: `${OTHER}/signin`, login: 'site-login' })
  assert.equal(elsewhere.structuredContent.code, 'DR458')
  await s.setLogin('plain', 'not a login value at all', 'value')
  await s.grant('plain')
  const plain = await s.call('browser_open', { url: `${SITE}/`, login: 'plain' })
  assert.equal(plain.structuredContent.code, 'DR458')
  assert.equal(s.launches(), 0)

  const opened = await s.call('browser_open', { url: `${SITE}/signin`, login: 'site-login' })
  assert.equal(opened.isError, false, JSON.stringify(opened))
  assert.deepEqual(opened.structuredContent.login, {
    name: 'site-login',
    applied: 'form',
    filled: ['username', 'password'],
  })
  assert.equal(s.browser.contexts[0].open[0].filled?.password, PASSWORD)

  const uses = await t.admin
    .selectFrom('secret_uses')
    .select(['tool', 'run_id'])
    .where('tenant_id', '=', s.tenant.tenantId)
    .execute()
  // One hand-over, the granted one; the refused ones handed nothing.
  assert.deepEqual(uses, [{ tool: 'browser_open', run_id: s.work.runId }])
})

test('no password or cookie reaches an answer, an error or the audit, whole or cut', async () => {
  // A short login first: the encoded-forms redactor skips values under 8 characters.
  const short = await setup()
  await short.setLogin('short-login', { origin: SITE, ...SHORT })
  await short.grant('short-login')
  assert.equal((await short.call('browser_open', { url: `${SITE}/`, login: 'short-login' })).isError, false)
  await short.call('browser_snapshot', {})
  await short.call('browser_act', { ref: 'e2', action: 'click' })
  const shortAudit = JSON.stringify(await short.calls())
  for (const form of printed(SHORT.password)) {
    // Answers and the audit are JSON text here, so each form is looked for as JSON writes it.
    const written = JSON.stringify(form).slice(1, -1)
    for (const answer of [...short.answers, shortAudit]) assert.ok(!answer.includes(written), `${form} in ${answer}`)
  }

  const s = await setup()
  await s.setLogin('site-login', login)
  await s.grant('site-login')
  assert.equal((await s.call('browser_open', { url: `${SITE}/signin`, login: 'site-login' })).isError, false)

  const snapshot = await s.call('browser_snapshot', {})
  assert.equal(snapshot.isError, false)
  assert.match(snapshot.structuredContent.snapshot as string, /\[secret:/)
  const failed = await s.call('browser_act', { ref: 'e2', action: 'click' })
  assert.equal(failed.structuredContent.code, 'DR506')
  assert.match(failed.content[0].text, /y{100}/)
  const saved = await s.call('browser_save_login', { origin: SITE })
  assert.equal(saved.isError, false, JSON.stringify(saved))
  assert.equal((await s.call('browser_tabs', {})).isError, false)

  const audit = JSON.stringify(await s.calls())
  // The first six characters stand for any prefix a clip could leave behind.
  for (const leak of [PASSWORD.slice(0, 6), COOKIE.slice(0, 6)]) {
    for (const answer of s.answers) assert.ok(!answer.includes(leak), `an answer holds ${leak}: ${answer}`)
    assert.ok(!audit.includes(leak), `the audit holds ${leak}`)
  }
  assert.deepEqual(
    (await s.calls()).map((call) => [call.tool, call.outcome]),
    [
      ['browser_open', 'ok'],
      ['browser_snapshot', 'ok'],
      ['browser_act', 'error'],
      ['browser_save_login', 'ok'],
      ['browser_tabs', 'ok'],
    ],
  )

  // The saved session is a new secret nobody may use until a human grants it.
  const secret = await t.admin
    .selectFrom('secrets')
    .select(['kind', 'project_id'])
    .where('tenant_id', '=', s.tenant.tenantId)
    .where('name', '=', saved.structuredContent.name as string)
    .executeTakeFirstOrThrow()
  assert.equal(secret.kind, 'browser_login')
  assert.notEqual(secret.project_id, null)
  const reuse = await s.call('browser_open', { url: SITE, login: saved.structuredContent.name, new_tab: true })
  assert.equal(reuse.structuredContent.code, 'DR403')
})

test('a trace is stored private and leaves no file behind', async () => {
  const s = await setup()
  await s.call('browser_open', { url: `${SITE}/` })
  assert.equal((await s.call('browser_trace', { action: 'start' })).isError, false)
  const stopped = await s.call('browser_trace', { action: 'stop', name: 'checkout' })
  assert.equal(stopped.isError, false, JSON.stringify(stopped))
  // The tool takes no visibility at all.
  const asked = await s.call('browser_trace', { action: 'stop', visibility: 'unlisted' })
  assert.equal(asked.structuredContent.code, 'DR101')
  const shot = await s.call('browser_screenshot', {})
  assert.equal(shot.isError, false, JSON.stringify(shot))

  const rows = await t.admin
    .selectFrom('artifacts')
    .select(['kind', 'visibility', 'url', 'run_id'])
    .where('tenant_id', '=', s.tenant.tenantId)
    .orderBy('kind')
    .execute()
  assert.deepEqual(rows, [
    { kind: 'screenshot', visibility: 'private', url: null, run_id: s.work.runId },
    { kind: 'trace', visibility: 'private', url: null, run_id: s.work.runId },
  ])
  assert.deepEqual(await readdir(s.workDir), [])
})

test('a trace and a login never share a context, in either order, and a logged-in context takes no screenshot', async () => {
  const tracing = await setup()
  await tracing.setLogin('site-login', login)
  await tracing.grant('site-login')
  await tracing.call('browser_open', { url: `${SITE}/` })
  await tracing.call('browser_trace', { action: 'start' })
  const refused = await tracing.call('browser_open', { url: `${SITE}/signin`, login: 'site-login' })
  assert.equal(refused.structuredContent.code, 'DR458')
  assert.match(refused.content[0].text, /trace is recording/)
  assert.equal(tracing.browser.contexts[0].open[0].filled, null)

  const loggedIn = await setup()
  await loggedIn.setLogin('site-login', login)
  await loggedIn.grant('site-login')
  await loggedIn.call('browser_open', { url: `${SITE}/signin`, login: 'site-login' })
  const start = await loggedIn.call('browser_trace', { action: 'start' })
  assert.equal(start.structuredContent.code, 'DR101')
  assert.match(start.content[0].text, /holds a login/)
  // A PNG cannot be redacted: no screenshot of a context that holds a login, and nothing uploaded.
  const shot = await loggedIn.call('browser_screenshot', {})
  assert.equal(shot.structuredContent.code, 'DR101')
  assert.match(shot.content[0].text, /holds a login/)
  const shots = await t.admin.selectFrom('artifacts').select('id').where('run_id', '=', loggedIn.work.runId).execute()
  assert.equal(shots.length, 0)

  // Sent together: one of the two is refused, whichever runs first.
  const racing = await setup()
  await racing.setLogin('site-login', login)
  await racing.grant('site-login')
  await racing.call('browser_open', { url: `${SITE}/` })
  const both = await Promise.all([
    racing.call('browser_trace', { action: 'start' }),
    racing.call('browser_open', { url: `${SITE}/signin`, login: 'site-login' }),
  ])
  assert.deepEqual(
    both.map((result) => result.isError).sort(),
    [false, true],
    JSON.stringify(both.map((result) => result.structuredContent)),
  )
})

test('a run whose job type lacks the browser family is refused and audited, and no browser starts', async () => {
  const s = await setup('hub: { families: [artifact], max_risk: write-internal }')
  const listed = (await s.rpc('tools/list', {})).result?.tools as { name: string }[]
  assert.ok(!listed.some((tool) => tool.name.startsWith('browser_')))
  const refused = await s.call('browser_open', { url: `${SITE}/` })
  assert.equal(refused.structuredContent.code, 'DR455')
  assert.equal(s.launches(), 0)
  assert.deepEqual(
    (await s.calls()).map((call) => [call.tool, call.outcome]),
    [['browser_open', 'refused']],
  )
})

// The pinned tree under a root: the real download when DEVROUNDS_BROWSERS_DIR has one, else nothing to copy.
const installed = await verifiedBinary().then(
  () => true,
  () => false,
)

test('a browser binary that differs from the pin is refused', async () => {
  const fake = await mkdtemp(join(root, 'browsers-'))
  const dir = join(fake, 'chromium_headless_shell-1255', 'chrome-headless-shell-win64')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'chrome-headless-shell.exe'), 'MZ not the pinned build')
  await assert.rejects(launcherFor(fake)('shell'), (err: DevRoundsError) => err.code === 'DR560')
  await assert.rejects(verifiedBinary(join(root, 'nothing-here')), (err: DevRoundsError) => err.code === 'DR560')

  if (!installed) return
  // The real download: a DLL planted next to the executable (the loader's search order) is refused, then accepted
  // again once removed. Planted in a private copy of the tree, never in the machine's own: every browser that starts
  // from there loads it, so this test once crashed the other files' launches (exit 0xC0000130, "Target crashed")
  // and would crash a live hub's (F-0040). Hard links: the same bytes without copying 288 MB, and a new file in the
  // copy is not one in the original.
  const copy = join(await mkdtemp(join(root, 'pinned-')), REVISION_DIR)
  await linkTree(join(browsersDir(), REVISION_DIR), copy)
  const exe = await verifiedBinary(join(copy, '..'))
  const planted = join(exe, '..', 'version.dll')
  await writeFile(planted, 'MZ')
  await assert.rejects(verifiedBinary(join(copy, '..')), (err: DevRoundsError) =>
    /differ from the pinned build/.test(String(err.data.reason)),
  )
  await rm(planted)
  assert.equal(await verifiedBinary(join(copy, '..')), exe)
})

const REVISION_DIR = `chromium_headless_shell-${REVISION}`

// `to` with the tree of `from`, every file a hard link (a copy where the volume differs).
async function linkTree(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true })
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const [source, target] = [join(from, entry.name), join(to, entry.name)]
    if (entry.isDirectory()) await linkTree(source, target)
    else
      await link(source, target).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EXDEV') throw err
        return copyFile(source, target)
      })
  }
}

test('smoke: the pinned headless shell masks a filled password field', { skip: !installed }, async () => {
  const page = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `sid=${COOKIE}; Path=/` })
    res.end(
      `<form><label>User <input name="user"></label><label>Password <input type="password" id="pw"></label>` +
        `<button type="button" onclick="document.title=document.cookie">Sign in</button>` +
        `<button type="button" onclick="document.getElementById('pw').type='text'">Show</button></form>`,
    )
  })
  const url = await listen(page)
  const workDir = await mkdtemp(join(root, 'smoke-'))
  const engine = new BrowserEngine({ launch: launcherFor(), workDir, provider: 'playwright' })
  const uploaded: string[] = []
  const link: BrowserLink = {
    login: async () => ({ origin: new URL(url).origin, ...SHORT }),
    saveLogin: async () => assert.fail('no save here'),
    putArtifact: async (kind, _name, bytes) => {
      uploaded.push(`${kind}:${bytes.subarray(1, 4).toString()}`)
      return { kind }
    },
  }
  const caller = { run: 'smoke-run', tenant: 'smoke-tenant', link }
  try {
    await engine.call('browser_open', { url: `${url}/` }, caller)
    const first = (await engine.call('browser_snapshot', {}, caller)) as { snapshot: string }
    const ref = (name: string) => first.snapshot.match(new RegExp(`"${name}"[^\\n]*\\[ref=(e\\d+)\\]`))?.[1]
    await engine.call('browser_act', { ref: ref('Password'), action: 'fill', value: PASSWORD }, caller)
    await engine.call('browser_act', { ref: ref('Sign in'), action: 'click' }, caller)
    const after = (await engine.call('browser_snapshot', {}, caller)) as { snapshot: string; title: string }
    assert.match(after.snapshot, /textbox "Password" \[ref=e\d+\] value="•••"/)
    assert.ok(!JSON.stringify(after).includes(PASSWORD))
    // The page put its cookie in its title: the engine redacts it.
    assert.ok(!JSON.stringify(after).includes(COOKIE), after.title)
    await engine.call('browser_screenshot', {}, caller)
    assert.deepEqual(uploaded, ['screenshot:PNG'])

    // A login the hub typed stays masked after the page turns its password field into a text field.
    const login = { ...caller, run: 'smoke-login' }
    const opened = (await engine.call('browser_open', { url: `${url}/`, login: 'site' }, login)) as {
      login: { filled: string[] }
    }
    assert.deepEqual(opened.login.filled, ['username', 'password'])
    const form = (await engine.call('browser_snapshot', {}, login)) as { snapshot: string }
    const show = form.snapshot.match(/"Show"[^\n]*\[ref=(e\d+)\]/)?.[1]
    await engine.call('browser_act', { ref: show, action: 'click' }, login)
    const shown = (await engine.call('browser_snapshot', {}, login)) as { snapshot: string }
    assert.match(shown.snapshot, /textbox "Password" \[ref=e\d+\] value="•••"/)
    assert.ok(!shown.snapshot.includes(SHORT.password))
  } finally {
    await engine.close()
    page.close()
  }
})

const MIB = 1024 * 1024

// A context closes on the engine's own queue, after the report that named its run; this waits a bounded number of
// turns of the event loop for it.
async function until(done: () => boolean) {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(done(), 'not reached in 200 turns')
}

test('four runs share one browser, each in its own context, and a run that ends closes only its own', async () => {
  const s = await setup()
  // Admitted with room for the hub, one browser and four contexts at the spike's costs (520 MiB).
  await t.admin
    .updateTable('runs')
    .set({ memory_need: String(600 * MIB) })
    .where('id', '=', s.hubRun.runId)
    .execute()
  const runs = [s.work, await s.start('work'), await s.start('work'), await s.start('work')]
  const opened = await Promise.all(runs.map((run, i) => s.call('browser_open', { url: `${SITE}/p${i}` }, run.token)))
  for (const answer of opened) assert.equal(answer.isError, false, JSON.stringify(answer))
  assert.equal(s.launches(), 1)
  assert.equal(s.browser.contexts.length, 4)
  // Each run sees its own tab only.
  for (const [i, run] of runs.entries()) {
    const tabs = (await s.call('browser_tabs', {}, run.token)).structuredContent.tabs as { url: string }[]
    assert.deepEqual(
      tabs.map((tab) => tab.url),
      [`${SITE}/p${i}`],
    )
  }
  const fifth = await s.start('work')
  const full = await s.call('browser_open', { url: SITE }, fifth.token)
  assert.equal(full.structuredContent.code, 'DR357', JSON.stringify(full))

  // A member reads the pool as the hub reported it.
  await s.engine.report()
  const human = await createToken(t.admin, s.tenant.tenantId, 'human', 'human')
  const read = async () => {
    const res = await fetch(`${controlPlane}/api/machines/build-01/browser`, {
      headers: { authorization: `Bearer ${human}` },
    })
    assert.equal(res.status, 200)
    return (await res.json()) as {
      hub: { run: string; needBytes: number }
      browsers: { contexts: { run: string }[] }[]
    }
  }
  const pool = await read()
  assert.equal(pool.hub.run, s.hubRun.runId)
  assert.equal(pool.hub.needBytes, 600 * MIB)
  assert.deepEqual(
    pool.browsers.map((browser) => browser.contexts.map((context) => context.run).sort()),
    [runs.map((run) => run.runId).sort()],
  )

  // The first run ends: the next report closes its context, and only its. Contexts open in the order the calls
  // arrived, so the first run's is the one holding its page.
  const first = s.browser.contexts.find((context) => context.open[0]?.current === `${SITE}/p0`)
  assert.ok(first)
  await t.admin.updateTable('runs').set({ state: 'finished' }).where('id', '=', runs[0].runId).execute()
  await s.engine.report()
  await until(() => first.closed)
  assert.deepEqual(
    s.browser.contexts.map((context) => context.closed),
    s.browser.contexts.map((context) => context === first),
  )
  assert.equal((await s.call('browser_open', { url: SITE }, fifth.token)).isError, false)
  assert.equal(s.launches(), 1)
  await s.engine.report()
  assert.equal((await read()).browsers[0].contexts.length, 4)
})

test('a new context is admitted only within the pool budget, as its Job measures it', async () => {
  const s = await setup()
  // One browser and one context fit 300 MiB at the spike's costs (250 MiB); a second context does not (340 MiB).
  await t.admin
    .updateTable('runs')
    .set({ memory_need: String(300 * MIB) })
    .where('id', '=', s.hubRun.runId)
    .execute()
  const second = await s.start('work')
  assert.equal((await s.call('browser_open', { url: SITE })).isError, false)
  const refused = await s.call('browser_open', { url: SITE }, second.token)
  assert.equal(refused.structuredContent.code, 'DR357')
  assert.match(
    String((refused.structuredContent.data as { reason: string }).reason),
    /340 MiB, over the pool's 300 MiB budget/,
  )

  // With room by the estimate, the Job's measured private bytes still decide: the executor reported the hub run's
  // job at 560 MiB, so 90 MiB more is over a 600 MiB need.
  await t.admin
    .updateTable('runs')
    .set({ memory_need: String(600 * MIB) })
    .where('id', '=', s.hubRun.runId)
    .execute()
  const job = { run: s.hubRun.runId, members: 9, private_bytes: 560 * MIB, peak_bytes: 590 * MIB }
  await t.admin
    .updateTable('machines')
    .set({ last_report: JSON.stringify({ jobs: [job] }) })
    .where('id', '=', s.machineId)
    .execute()
  await s.engine.report()
  assert.equal((await s.call('browser_open', { url: SITE }, second.token)).structuredContent.code, 'DR357')
  assert.deepEqual(s.engine.pool().job, { members: 9, privateBytes: 560 * MIB, peakBytes: 590 * MIB })

  // A need learned from hub runs that never opened a browser does not cap the pool: the job type's need_mb, when
  // larger, is the budget (560 + 90 MiB fits 768 MiB).
  await t.admin
    .updateTable('runs')
    .set({ memory_need: String(134 * MIB) })
    .where('id', '=', s.hubRun.runId)
    .execute()
  const { job_type_id } = await t.admin
    .selectFrom('runs')
    .select('job_type_id')
    .where('id', '=', s.hubRun.runId)
    .executeTakeFirstOrThrow()
  await t.admin
    .updateTable('job_types')
    .set({ need_bytes: String(768 * MIB) })
    .where('id', '=', job_type_id)
    .execute()
  await s.engine.report()
  assert.equal((await s.call('browser_open', { url: SITE }, second.token)).isError, false)
  assert.equal(s.engine.pool().budgetBytes, 768 * MIB)
})

test('runs of different tenants never share a browser', async () => {
  const launched: FakeBrowser[] = []
  const engine = new BrowserEngine({
    launch: async () => {
      const browser = new FakeBrowser()
      launched.push(browser)
      return browser
    },
    workDir: await mkdtemp(join(root, 'work-')),
    provider: 'playwright',
  })
  const link = {} as BrowserLink
  try {
    await engine.call('browser_open', { url: SITE }, { run: 'run-a1', tenant: 'tenant-a', link })
    await engine.call('browser_open', { url: SITE }, { run: 'run-b1', tenant: 'tenant-b', link })
    await engine.call('browser_open', { url: SITE }, { run: 'run-a2', tenant: 'tenant-a', link })
    assert.deepEqual(
      launched.map((browser) => browser.contexts.length),
      [2, 1],
    )
    assert.deepEqual(
      engine.pool().browsers.map((browser) => [browser.tenant, browser.contexts.map((context) => context.run)]),
      [
        ['tenant-a', ['run-a1', 'run-a2']],
        ['tenant-b', ['run-b1']],
      ],
    )
  } finally {
    await engine.close()
  }
})
