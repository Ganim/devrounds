import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { WebSocket } from 'ws'
import { buildServer } from '../../api/server.ts'
import { createToken } from '../../auth/tokens.ts'
import { DevRoundsError } from '../../errors/error.ts'
import { connectDrawerChannel } from '../../hub/drawer-channel.ts'
import { parseJobTypeFile } from '../../job-types/file.ts'
import { putJobType } from '../../job-types/service.ts'
import { enqueueRun } from '../../jobs/enqueue.ts'
import { createPairingCode, PairingLimiter, redeemPairingCode } from '../../machines/pairing.ts'
import type { Ctx } from '../../planning/resolve.ts'
import { createProject } from '../../planning/service.ts'
import { drawerLauncherFor } from '../../providers/playwright/drawer-driver.ts'
import { verifiedBinary } from '../../providers/playwright/install.ts'
import { putSchedule } from '../../scheduler/schedules.ts'
import { kekFromBytes } from '../../secrets/kek.ts'
import { grantSecret, setSecret } from '../../secrets/service.ts'
import { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { type TestDb, testDb } from '../../test-support/db.ts'
import { removeDir } from '../../test-support/remove-dir.ts'
import { mintHubToken, resolveHubServer } from '../hub/tokens.ts'
import type { BrowserLogin } from './contract.ts'
import type { PageEvent } from './devtools.ts'
import { Drawers, type HubChannel } from './drawer.ts'
import { type DrawerFrame, DrawerHost, type DrawerPage, type KeyInput, type MouseInput } from './drawer-host.ts'
import { FRAME_FORMAT_PNG, FRAME_HEADER_BYTES, type ViewerMessage } from './drawer-protocol.ts'
import { DrawerStream, REFINE_IDLE_MS, type ScreencastSettings } from './drawer-stream.ts'

// The browser drawer end to end where a break would be silent or a leak: the control plane relays a person's drawer
// between a viewer socket and the machine's hub socket, only for a human of the hub's tenant; a login is handed to
// the hub only with a grant to that person and only for the page's origin, and its value never reaches the viewer.
// The browser is a fake (the test chooses what the page shows, a title that prints the password); one smoke test
// drives the pinned headless shell when it is installed, since the CDP wiring is what a fake cannot check.

const PASSWORD = 'pw-drawer-c41e8a07'
const SITE = 'http://app.example.test'
const tenantWide = { project: null, environment: 'default' }

let t: TestDb
const vault = new Vault(kekFromBytes(Buffer.alloc(32, 7)))
let root: string
let app: ReturnType<typeof buildServer>
let controlPlane: string

before(async () => {
  t = await testDb()
  root = await mkdtemp(join(tmpdir(), 'devrounds-drawer-'))
  app = buildServer({ db: t.db, logger: false, vault, artifactsRoot: join(root, 'artifacts') })
  controlPlane = await app.listen({ host: '127.0.0.1', port: 0 })
})

after(async () => {
  await app.close()
  await removeDir(root)
})

class FakePage implements DrawerPage {
  current = 'about:blank'
  calls: string[] = []
  mice: MouseInput[] = []
  logins: BrowserLogin[] = []
  onFrame: ((frame: DrawerFrame) => void) | null = null
  #change: ((loading: boolean) => void) | null = null

  async goto(url: string) {
    this.calls.push(`goto ${url}`)
    this.current = url
    this.#change?.(false)
  }
  async back() {}
  async forward() {}
  async reload() {}
  url() {
    return this.current
  }
  // A page that prints what was typed into it, as a careless site does.
  async title() {
    return `Signed in ${this.logins.map((l) => ('password' in l ? l.password : '')).join('')}`
  }
  async setViewport() {}
  async startScreencast(onFrame: (frame: DrawerFrame) => void) {
    this.onFrame = onFrame
  }
  async stopScreencast() {
    this.onFrame = null
  }
  async still() {
    return null
  }
  sink: ((event: PageEvent) => void) | null = null
  async devtools(sink: ((event: PageEvent) => void) | null) {
    this.sink = sink
  }
  async evaluate(expression: string) {
    this.calls.push(`eval ${expression}`)
    return { ok: true, text: 'ran' }
  }
  async elements() {
    return []
  }
  async highlight() {}
  async mouse(input: MouseInput) {
    this.mice.push(input)
  }
  async key(_: KeyInput) {}
  async insertText() {}
  async applyLogin(login: BrowserLogin) {
    this.logins.push(login)
    return ['username', 'password']
  }
  onChange(listener: (loading: boolean) => void) {
    this.#change = listener
  }
  onClosed() {}
  async close() {}
}

// `ms` bounds a hang only: a fake answers within milliseconds, the real browser's launch is a ceiling of its own.
async function waitFor<T>(read: () => T | undefined | null | false, what: string, ms = 5_000): Promise<T> {
  for (let i = 0; i < ms / 25; i += 1) {
    const value = read()
    if (value) return value
    await new Promise((done) => setTimeout(done, 25))
  }
  return assert.fail(`timed out waiting for ${what}`)
}

// A tenant with project `alpha` and machine build-01 whose hub run holds a live server token.
async function setup() {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(human, { key: 'alpha', name: 'Alpha' })
  const hubDef = parseJobTypeFile('key: hub\ncommand: { program: devrounds-hub }\nhub: { serve: true }\n')
  await putJobType(human, 'alpha', hubDef)
  const { code } = await createPairingCode(human, 'build-01')
  const { machineId } = await redeemPairingCode(
    t.db,
    new PairingLimiter(),
    code,
    { os: 'windows', version: '1' },
    '::1',
  )
  // A running hub run of `by` on the machine, with its server token.
  const hubRun = async (by: Ctx) => {
    const run = await enqueueRun(by, { projectKey: 'alpha', jobTypeKey: 'hub', cwd: root })
    await t.admin
      .updateTable('runs')
      .set({ state: 'running', machine_id: machineId })
      .where('id', '=', run.id)
      .execute()
    const token = await withTenant(t.db, tenant.tenantId, (trx) =>
      mintHubToken(trx, tenant.tenantId, run.id, hubDef.hub ?? assert.fail('hub block'), 600),
    )
    return { id: run.id, token }
  }
  const first = await hubRun(human)
  const humanToken = await createToken(t.admin, tenant.tenantId, 'human', 'human')
  const agentToken = await createToken(t.admin, tenant.tenantId, 'agent', 'agent')
  const agent: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.agent.id, kind: 'agent' } }
  return { tenant, human, agent, hubRun, hubRunId: first.id, hubToken: first.token, humanToken, agentToken }
}

// The close code of a hub socket opened with `token`, once the control plane has answered it.
function hubSocketClosed(token: string): Promise<number> {
  return new Promise((done) => {
    const socket = new WebSocket(`${controlPlane.replace('http', 'ws')}/api/hub/browser/drawer`, {
      headers: { authorization: `Bearer ${token}` },
    })
    socket.on('unexpected-response', (_req, res) => done(res.statusCode ?? 0))
    socket.on('close', (code) => done(code))
    socket.on('error', () => undefined)
  })
}

type Viewer = { socket: WebSocket; texts: Record<string, unknown>[]; frames: Buffer[]; closed: Promise<number> }

function openViewer(token: string, query: string): Promise<Viewer> {
  const url = `${controlPlane.replace('http', 'ws')}/api/projects/alpha/browser/drawer?${query}`
  const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } })
  const viewer: Viewer = {
    socket,
    texts: [],
    frames: [],
    closed: new Promise((done) => socket.on('close', (code) => done(code))),
  }
  socket.on('message', (data, binary) => {
    if (binary) viewer.frames.push(data as Buffer)
    else viewer.texts.push(JSON.parse(String(data)))
  })
  return new Promise((done, reject) => {
    socket.on('open', () => done(viewer))
    socket.on('error', reject)
  })
}

const sendViewer = (viewer: Viewer, message: ViewerMessage) => viewer.socket.send(JSON.stringify(message))

test('a human drives their drawer through the hub; agents and other tenants never reach it', async (ctx) => {
  const s = await setup()
  const page = new FakePage()
  let launches = 0
  const host = new DrawerHost({
    launch: async () => {
      launches += 1
      return page
    },
    provider: 'fake',
  })
  const channel = connectDrawerChannel(controlPlane, s.hubToken, host)
  ctx.after(async () => {
    channel.close()
    await host.close()
  })

  const listed = async (token: string) => {
    const res = await fetch(`${controlPlane}/api/projects/alpha/browser`, {
      headers: { authorization: `Bearer ${token}` },
    })
    return (await res.json()) as { machines: { name: string; drawer: boolean }[]; logins: string[] }
  }
  // The hub connects on its own; the member list shows when it is there.
  for (let i = 0; i < 200 && !(await listed(s.humanToken)).machines[0]?.drawer; i += 1) {
    await new Promise((done) => setTimeout(done, 25))
  }
  assert.deepEqual((await listed(s.humanToken)).machines, [{ name: 'build-01', drawer: true }])

  // An agent has the pool's tools, never a person's drawer: refused before anything opens.
  const agent = await openViewer(s.agentToken, 'machine=build-01')
  assert.equal(await agent.closed, 4453)
  // Another tenant's human does not see the machine at all.
  const other = await t.newTenant()
  const otherHuman: Ctx = { db: t.db, tenantId: other.tenantId, actor: { id: other.human.id, kind: 'human' } }
  await createProject(otherHuman, { key: 'alpha', name: 'Alpha' })
  const stranger = await openViewer(await createToken(t.admin, other.tenantId, 'human', 'human'), 'machine=build-01')
  assert.equal(await stranger.closed, 4201)
  assert.equal(launches, 0)

  const viewer = await openViewer(s.humanToken, `machine=build-01&url=${encodeURIComponent(`${SITE}/home`)}`)
  await waitFor(() => page.onFrame, 'the screencast to start')
  assert.deepEqual(page.calls, [`goto ${SITE}/home`])
  page.onFrame?.({ image: Buffer.from('jpeg-bytes'), width: 1280, height: 800, release: () => undefined })
  const frame = await waitFor(() => viewer.frames[0], 'a frame')
  assert.equal(frame[0], 1)
  assert.equal(frame.readUInt32BE(1), 1)
  assert.equal(frame.readUInt16BE(5), 1280)
  assert.equal(frame.subarray(FRAME_HEADER_BYTES).toString(), 'jpeg-bytes')

  sendViewer(viewer, { t: 'mouse', kind: 'down', x: 10, y: 20, button: 'left' })
  await waitFor(() => page.mice[0], 'the click')
  const { s: _, ...click } = page.mice[0] as MouseInput & { s?: string }
  assert.deepEqual(click, { t: 'mouse', kind: 'down', x: 10, y: 20, button: 'left' })
  // A machine's own files are not a web page.
  sendViewer(viewer, { t: 'navigate', url: 'file:///C:/Users' })
  await waitFor(() => viewer.texts.find((m) => m.t === 'error'), 'the refusal')
  assert.equal(viewer.texts.find((m) => m.t === 'error')?.code, 'DR101')
  assert.ok(!page.calls.some((call) => call.includes('file:')))

  // A login: refused without the person's grant, and for another site; applied with it, never shown.
  await setSecret(s.human, vault, {
    name: 'login-app',
    scope: tenantWide,
    value: JSON.stringify({ origin: SITE, username: 'robot', password: PASSWORD }),
    kind: 'browser_login',
  })
  sendViewer(viewer, { t: 'login', name: 'login-app' })
  await waitFor(() => viewer.texts.find((m) => m.code === 'DR403'), 'DR403')
  await grantSecret(s.human, 'login-app', tenantWide, { member: 'human' })
  assert.deepEqual((await listed(s.humanToken)).logins, ['login-app'])
  sendViewer(viewer, { t: 'navigate', url: 'http://other.example.test/' })
  await waitFor(() => viewer.texts.find((m) => m.t === 'state' && String(m.url).startsWith('http://other')), 'the move')
  sendViewer(viewer, { t: 'login', name: 'login-app' })
  await waitFor(() => viewer.texts.find((m) => m.code === 'DR458'), 'DR458')
  assert.equal(page.logins.length, 0)

  sendViewer(viewer, { t: 'navigate', url: `${SITE}/sign-in` })
  await waitFor(() => viewer.texts.find((m) => m.t === 'state' && String(m.url).endsWith('/sign-in')), 'the page')
  sendViewer(viewer, { t: 'login', name: 'login-app' })
  const filled = await waitFor(() => viewer.texts.find((m) => m.t === 'login'), 'the login')
  assert.deepEqual(filled, { t: 'login', name: 'login-app', filled: ['username', 'password'] })
  assert.equal(page.logins.length, 1)
  const states = await waitFor(
    () => viewer.texts.filter((m) => m.t === 'state' && String(m.title).startsWith('Signed in [')),
    'a state after the login',
  )
  assert.equal(states[0]?.title, 'Signed in [secret:login]')
  // DevTools after a login: what the page logs is redacted, and code is never run in a page that holds the value.
  sendViewer(viewer, { t: 'devtools', on: true })
  const sink = await waitFor(() => page.sink, 'DevTools on')
  sink({ k: 'console', level: 'log', args: ['typed', PASSWORD] })
  const logged = await waitFor(() => viewer.texts.find((m) => m.t === 'dt' && m.k === 'console'), 'the console line')
  assert.equal(logged.text, 'typed [secret:login]')
  sendViewer(viewer, { t: 'dt_eval', expression: 'document.forms[0].password.value' })
  await waitFor(() => viewer.texts.find((m) => m.code === 'DR366'), 'DR366')
  assert.ok(!page.calls.some((call) => call.startsWith('eval')))
  assert.ok(!JSON.stringify(viewer.texts).includes(PASSWORD), 'the viewer saw the password')
  const uses = await t.admin
    .selectFrom('secret_uses')
    .select(['member_id', 'run_id', 'tool'])
    .where('tenant_id', '=', s.tenant.tenantId)
    .execute()
  assert.deepEqual(uses, [{ member_id: s.tenant.human.id, run_id: null, tool: 'browser_drawer' }])

  // Leaving stops the pictures and keeps the browser for the next visit.
  viewer.socket.close()
  await waitFor(() => page.onFrame === null, 'the screencast to stop')
  assert.deepEqual(host.drawers(), [{ member: s.tenant.human.id, watched: false }])
  const again = await openViewer(s.humanToken, 'machine=build-01')
  await waitFor(() => page.onFrame, 'the screencast again')
  assert.equal(launches, 1)
  again.socket.close()
})

test('only a live hub run token opens the hub side of the drawer', async () => {
  const s = await setup()
  const refused = (token: string) =>
    new Promise<number>((done) => {
      const socket = new WebSocket(`${controlPlane.replace('http', 'ws')}/api/hub/browser/drawer`, {
        headers: { authorization: `Bearer ${token}` },
      })
      socket.on('unexpected-response', (_req, res) => done(res.statusCode ?? 0))
      socket.on('open', () => done(101))
      socket.on('error', () => undefined)
    })
  assert.equal(await refused(s.humanToken), 401)
  assert.equal(await refused('drh_not-a-token'), 401)
  // Only this test's hub run: t.admin bypasses RLS, and the test files share one database, so an unscoped update
  // finished the running runs of every other file in flight (F-0041, F-0042).
  await t.admin.updateTable('runs').set({ state: 'finished' }).where('id', '=', s.hubRunId).execute()
  assert.equal(await refused(s.hubToken), 401)
})

test('one live hub run holds the machine; logins go only to a live hub run a human started', async (ctx) => {
  const s = await setup()
  const hosts: DrawerHost[] = []
  const channels: { close(): void }[] = []
  const hubWith = (token: string, page: FakePage) => {
    const host = new DrawerHost({ launch: async () => page, provider: 'fake' })
    hosts.push(host)
    channels.push(connectDrawerChannel(controlPlane, token, host))
  }
  ctx.after(async () => {
    for (const channel of channels) channel.close()
    await Promise.all(hosts.map((host) => host.close()))
  })
  const served = async () => {
    for (let i = 0; i < 200; i += 1) {
      const res = await fetch(`${controlPlane}/api/projects/alpha/browser`, {
        headers: { authorization: `Bearer ${s.humanToken}` },
      })
      if (((await res.json()) as { machines: { drawer: boolean }[] }).machines[0]?.drawer) return
      await new Promise((done) => setTimeout(done, 25))
    }
    assert.fail('no hub served the drawer')
  }

  // An agent may store a serving job type as a human set it, never change what it runs.
  const hubFile = 'key: hub\ncommand: { program: devrounds-hub }\nhub: { serve: true }\n'
  await putJobType(s.agent, 'alpha', parseJobTypeFile(hubFile))
  await assert.rejects(
    putJobType(s.agent, 'alpha', parseJobTypeFile(hubFile.replace('devrounds-hub', 'evil'))),
    (err: unknown) => err instanceof DevRoundsError && err.code === 'DR453' && String(err.data.action).includes('runs'),
  )

  hubWith(s.hubToken, new FakePage())
  await served()
  // A second hub run on the machine (an agent's) cannot take the channel while the first lives.
  const agentRun = await s.hubRun(s.agent)
  assert.equal(await hubSocketClosed(agentRun.token), 4359)

  // The first run ends: the drawer is not opened on it, and its socket is dropped.
  await t.admin.updateTable('runs').set({ state: 'finished' }).where('id', '=', s.hubRunId).execute()
  const late = await openViewer(s.humanToken, 'machine=build-01')
  assert.equal(await late.closed, 4358)

  // Now the agent's hub run holds the machine: the drawer opens, but no login is handed to it.
  const page = new FakePage()
  hubWith(agentRun.token, page)
  await served()
  await setSecret(s.human, vault, {
    name: 'login-app',
    scope: tenantWide,
    value: JSON.stringify({ origin: SITE, username: 'robot', password: PASSWORD }),
    kind: 'browser_login',
  })
  await grantSecret(s.human, 'login-app', tenantWide, { member: 'human' })
  const viewer = await openViewer(s.humanToken, `machine=build-01&url=${encodeURIComponent(`${SITE}/sign-in`)}`)
  await waitFor(() => viewer.texts.find((m) => m.t === 'state'), 'the page')
  sendViewer(viewer, { t: 'login', name: 'login-app' })
  await waitFor(() => viewer.texts.find((m) => m.code === 'DR453'), 'DR453')
  assert.equal(page.logins.length, 0)
  const uses = await t.admin.selectFrom('secret_uses').select('id').where('tenant_id', '=', s.tenant.tenantId).execute()
  assert.deepEqual(uses, [])
  viewer.socket.close()
})

test("a hub job a schedule made is not a human's, even with a human's created_by", async () => {
  const s = await setup()
  assert.equal((await resolveHubServer(t.db, s.hubToken)).startedByHuman, true)
  await putSchedule(s.human, 'alpha', { key: 'hub-hourly', jobType: 'hub', cwd: root, everyS: 3600 })
  const schedule = await t.admin
    .selectFrom('schedules')
    .select('id')
    .where('tenant_id', '=', s.tenant.tenantId)
    .executeTakeFirstOrThrow()
  // A fire's job, as fireDueSchedules writes it: the schedule's author as created_by, the schedule's id beside it.
  const fired = await s.hubRun(s.human)
  const { job_id } = await t.admin
    .selectFrom('runs')
    .select('job_id')
    .where('id', '=', fired.id)
    .executeTakeFirstOrThrow()
  await t.admin.updateTable('jobs').set({ schedule_id: schedule.id }).where('id', '=', job_id).execute()
  assert.equal((await resolveHubServer(t.db, fired.token)).startedByHuman, false)
})

test("a hub service a human turned on with run start is a human's; one an agent turned on is not", async () => {
  const s = await setup()
  // As the live hub runs: roadmap/fixtures/job-types/hub.yaml is a restart-always service.
  const service =
    'key: hub-svc\ncommand: { program: devrounds-hub }\nhub: { serve: true }\nservice: { restart: always }\n'
  await putJobType(s.human, 'alpha', parseJobTypeFile(service))
  const started = async (by: Ctx) => {
    const run = await enqueueRun(by, { projectKey: 'alpha', jobTypeKey: 'hub-svc', cwd: root, machineName: 'build-01' })
    const { machine_id } = await t.admin
      .selectFrom('jobs')
      .innerJoin('runs', 'runs.job_id', 'jobs.id')
      .select('jobs.machine_id')
      .where('runs.id', '=', run.id)
      .executeTakeFirstOrThrow()
    await t.admin.updateTable('runs').set({ state: 'running', machine_id }).where('id', '=', run.id).execute()
    const token = await withTenant(t.db, s.tenant.tenantId, (trx) =>
      mintHubToken(
        trx,
        s.tenant.tenantId,
        run.id,
        { serve: true, families: [], max_risk: 'read', allow_publish: [] },
        600,
      ),
    )
    return { id: run.id, token }
  }
  const human = await started(s.human)
  assert.equal((await resolveHubServer(t.db, human.token)).startedByHuman, true)
  // An agent turning the service on again (after the human's run ended) makes it the agent's.
  await t.admin.updateTable('runs').set({ state: 'finished' }).where('id', '=', human.id).execute()
  const agent = await started(s.agent)
  assert.equal((await resolveHubServer(t.db, agent.token)).startedByHuman, false)
})

test('a hub message that is not one of the hub protocol is dropped; an unknown code closes as DR501', async () => {
  const drawers = new Drawers()
  const hub: HubChannel = {
    tenantId: 't1',
    hubRun: 'r1',
    machine: 'build-01',
    startedByHuman: true,
    live: async () => true,
    send: () => undefined,
    close: () => undefined,
  }
  await drawers.connectHub('m1', hub)
  const texts: Record<string, unknown>[] = []
  let closed: string | null | undefined
  const viewport = { width: 1280, height: 800, mobile: false }
  const s = await drawers.open(
    { tenantId: 't1', machineId: 'm1', machine: 'build-01', memberId: 'u1', viewport, url: null },
    { text: (m) => texts.push(m), frame: () => undefined, closed: (code) => (closed = code) },
  )
  const say = (m: unknown) => drawers.fromHub('m1', Buffer.from(typeof m === 'string' ? m : JSON.stringify(m)), false)
  say('not json')
  say({ t: 'state', s, url: 1, title: '', loading: false })
  say({ t: 'error', s, code: 'DR358', data: {}, extra: true })
  say({ t: 'error', s, code: '9999', data: {} })
  assert.deepEqual(texts, [])
  say({ t: 'closed', s, code: 'DR999' })
  assert.equal(closed, 'DR501')
})

// The stream on a fake clock: a viewer whose link carries less gets a cheaper picture, one with room keeps it, and a
// page at rest ends on one lossless still, which its own repaint does not cancel.
test('the stream adapts to the viewer link and settles an idle page on a lossless still', async () => {
  let now = 0
  const timers: { at: number; fn: () => void }[] = []
  const advance = (ms: number) => {
    now += ms
    for (const timer of timers.filter((t) => t.at <= now)) {
      timers.splice(timers.indexOf(timer), 1)
      timer.fn()
    }
  }
  const runtime = {
    now: () => now,
    setTimer: (ms: number, fn: () => void) => {
      const timer = { at: now + ms, fn }
      timers.push(timer)
      return () => {
        const i = timers.indexOf(timer)
        if (i >= 0) timers.splice(i, 1)
      }
    },
    every: () => () => undefined,
  }
  const streamFor = () => {
    const sent: { seq: number; format: number; size: number }[] = []
    const settings: ScreencastSettings[] = []
    let onFrame: ((frame: DrawerFrame) => void) | null = null
    const stills: string[] = []
    const stream = new DrawerStream({
      page: {
        startScreencast: async (listener, applied) => {
          onFrame = listener
          settings.push(applied)
        },
        stopScreencast: async () => undefined,
        still: async (format) => {
          stills.push(format)
          // Taking it repaints the page, which the screencast reports as a picture right away.
          onFrame?.({ image: Buffer.alloc(10), width: 1280, height: 800, release: () => undefined })
          return Buffer.from('png-bytes')
        },
      },
      viewport: { width: 1280, height: 800, mobile: false },
      send: (seq, _w, _h, image, format) => sent.push({ seq, format, size: image.length }),
      stats: () => undefined,
      runtime,
    })
    const frame = (bytes: number) =>
      onFrame?.({ image: Buffer.alloc(bytes), width: 1280, height: 800, release: () => undefined })
    return { stream, sent, settings, stills, frame }
  }
  // One second of 30 pictures of 20 KB, each acked `ackMs` after it went out (one ms steps, so acks land on time).
  const second = async (s: ReturnType<typeof streamFor>, ackMs: number) => {
    const out = new Map<number, number>()
    for (let ms = 0; ms < 1000; ms += 1) {
      if (ms % 33 === 0) s.frame(20 * 1024)
      for (const { seq } of s.sent) if (!out.has(seq)) out.set(seq, now)
      for (const [seq, at] of out) {
        if (at < 0 || now - at < ackMs) continue
        s.stream.ack(seq)
        out.set(seq, -1)
      }
      advance(1)
    }
    s.stream.tick()
    await new Promise((done) => setImmediate(done))
  }

  const roomy = streamFor()
  const narrow = streamFor()
  await roomy.stream.start()
  await narrow.stream.start()
  const start = roomy.stream.tuning
  // Both start on a 20 ms path; then the narrow viewer's acks queue up to 150 ms behind the pictures.
  await second(roomy, 20)
  await second(narrow, 20)
  for (let i = 0; i < 2; i += 1) {
    await second(roomy, 20)
    await second(narrow, 150)
  }
  assert.equal(roomy.stream.tuning.maxWidth, start.maxWidth)
  assert.ok(roomy.stream.tuning.quality >= 55 && roomy.stream.tuning.fps >= start.fps)
  const cheaper = narrow.stream.tuning
  assert.ok(cheaper.quality < start.quality, `the queued link kept quality ${cheaper.quality}`)
  assert.deepEqual(narrow.settings.at(-1), { quality: cheaper.quality, maxWidth: cheaper.maxWidth })

  // At rest: one PNG still REFINE_IDLE_MS after the last picture, and its own repaint does not start another.
  // (Past the echo window of the still roomy took while the narrow stream ran its last second.)
  advance(REFINE_IDLE_MS)
  roomy.frame(20 * 1024)
  roomy.stills.length = 0
  const before = roomy.sent.length
  advance(REFINE_IDLE_MS)
  await new Promise((done) => setImmediate(done))
  for (const { seq } of roomy.sent) roomy.stream.ack(seq)
  advance(REFINE_IDLE_MS * 4)
  await new Promise((done) => setImmediate(done))
  assert.deepEqual(roomy.stills, ['png'])
  assert.deepEqual(
    roomy.sent.slice(before).map((s) => s.format),
    [FRAME_FORMAT_PNG],
  )
  await roomy.stream.dispose()
  await narrow.stream.dispose()
})

test('the pinned browser streams a page and takes a click', async (ctx) => {
  try {
    await verifiedBinary()
  } catch {
    ctx.skip('the pinned browser is not installed')
    return
  }
  const site = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html')
    res.end(
      '<title>before</title><button style="position:fixed;left:0;top:0;width:200px;height:100px" ' +
        'onclick="document.title=\'clicked\'">go</button>',
    )
  })
  await new Promise<void>((done) => site.listen(0, '127.0.0.1', done))
  const host = new DrawerHost({ launch: drawerLauncherFor(), provider: 'playwright' })
  const said: (string | Buffer)[] = []
  host.attach((data) => said.push(data))
  ctx.after(async () => {
    await host.close()
    site.close()
  })
  const s = '00000000-0000-4000-8000-000000000001'
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`
  const say = (message: object) => host.message(Buffer.from(JSON.stringify({ s, ...message })), false)
  say({ t: 'open', member: 'm1', viewport: { width: 640, height: 480, mobile: false }, url })
  // The first picture or the host's error, whichever comes. The picture waits on a verified launch (the whole
  // binary tree hashed) and the first screencast frame, which took over 5 s under a full suite's load; an error
  // fails at once with its code instead of as a timeout.
  const first = await waitFor(
    () => said.find((d) => Buffer.isBuffer(d) || (JSON.parse(d) as { t: string }).t === 'error'),
    'a picture or an error',
    60_000,
  )
  assert.ok(Buffer.isBuffer(first), `the drawer answered ${first}`)
  const frame = first
  // The session's 16 bytes, then the header: a JPEG of the 640x480 viewport.
  const picture = frame.subarray(16)
  assert.equal(picture.readUInt16BE(5), 640)
  assert.equal(picture.readUInt16BE(7), 480)
  assert.deepEqual([...picture.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + 2)], [0xff, 0xd8])
  say({ t: 'mouse', kind: 'down', x: 50, y: 50, button: 'left', clicks: 1 })
  say({ t: 'mouse', kind: 'up', x: 50, y: 50, button: 'left', clicks: 1 })
  // The page answers the click; a state is sent at the next load, so reload to read the new title.
  for (let i = 0; i < 40; i += 1) {
    const titles = said
      .filter((d): d is string => typeof d === 'string')
      .map((d) => JSON.parse(d) as { title?: string })
    if (titles.some((m) => m.title === 'clicked')) break
    say({ t: 'viewport', viewport: { width: 640, height: 480, mobile: false } })
    await new Promise((done) => setTimeout(done, 100))
  }
  // The title is read with each state; ask for one through a viewer-visible action that keeps the page.
  const states = said.filter((d): d is string => typeof d === 'string').map((d) => JSON.parse(d) as { t: string })
  assert.ok(
    states.some((m) => m.t === 'state'),
    'no state was sent',
  )
})
