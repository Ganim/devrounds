import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { sql } from 'kysely'
import { WebSocket } from 'ws'
import { buildServer } from '../api/server.ts'
import { createToken } from '../auth/tokens.ts'
import { mintHubToken } from '../engines/hub/tokens.ts'
import { Sessions } from '../executor/gateway.ts'
import type { ControlPlaneMessage } from '../executor/protocol.ts'
import { parseJobTypeFile } from '../job-types/file.ts'
import { putJobType } from '../job-types/service.ts'
import { createPairingCode, PairingLimiter, redeemPairingCode } from '../machines/pairing.ts'
import type { Ctx } from '../planning/resolve.ts'
import { createProject } from '../planning/service.ts'
import { withTenant } from '../tenancy/scope.ts'
import { isolatedTestDb, type TestDb } from '../test-support/db.ts'
import { launchPrompt } from './launch.ts'
import { parkIdleSessions } from './park.ts'
import { canSteer, FIRST_HOOK_S } from './service.ts'

// Who may steer a terminal session (P4-T08 criterion: instructions, answers and input need a human or the parent
// run), and the instruction path through the agent's hooks: queued while the agent works, handed out once by the
// Stop hook, and the session reported waiting when none is left. Over HTTP, so the run-token auth is covered too.

// parkIdleSessions sweeps every tenant: in the shared test database another file's scheduler tick could park this
// file's back-dated session first (or this file could park another's), so this file has a database of its own.
let t: TestDb
let app: ReturnType<typeof buildServer>

before(async () => {
  t = await isolatedTestDb('sessions')
  app = buildServer({ db: t.db, logger: false })
})

after(() => app.close())

const PAIR = `key: pair
agent: { runtime: claude-code, prompt: "Work on {{job.args.0}}", result: { kind: text } }
args_from_job: true
terminal: { children: { max: 1, job_types: [pair] } }
`

async function setup() {
  const tenant = await t.newTenant()
  const human: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  await createProject(human, { key: 'alpha', name: 'Alpha' })
  await putJobType(human, 'alpha', parseJobTypeFile(PAIR))
  const { code } = await createPairingCode(human, 'build-01')
  const { machineId } = await redeemPairingCode(
    t.db,
    new PairingLimiter(),
    code,
    { os: 'windows', version: '1' },
    '::1',
  )
  const humanToken = await createToken(t.admin, tenant.tenantId, 'human', 'human')
  const agentToken = await createToken(t.admin, tenant.tenantId, 'robot', 'agent')
  const call = async (token: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => {
    const res = await app.inject({
      method,
      url: `/api/projects/alpha${url}`,
      headers: { authorization: `Bearer ${token}` },
      ...(payload ? { payload } : {}),
    })
    return { status: res.statusCode, body: res.json() }
  }
  // A session's run as the executor would have it: running on the machine, holding its hub token.
  const running = async (runId: string) => {
    await t.admin.updateTable('runs').set({ state: 'running', machine_id: machineId }).where('id', '=', runId).execute()
    const hub = { serve: false, families: [], max_risk: 'read' as const, allow_publish: [] }
    return withTenant(t.db, tenant.tenantId, (trx) => mintHubToken(trx, tenant.tenantId, runId, hub, 600))
  }
  const open = async (token: string) => call(token, 'POST', '/sessions', { jobType: 'pair', cwd: 'C:\\w', args: ['x'] })
  return { call, running, open, humanToken, agentToken, human, machineId }
}

test('only a human or the parent run steers a session; its own run reports and opens children', async () => {
  const { call, running, open, humanToken, agentToken, human } = await setup()
  const parent = await open(humanToken)
  assert.equal(parent.status, 200)
  const parentRun = await running(parent.body.run.id)

  // The parent's run opens a child of its own session, up to terminal.children.max.
  const child = await open(parentRun)
  assert.equal(child.status, 200)
  assert.equal(child.body.parent, parent.body.id)
  assert.equal((await open(parentRun)).body.code, 'DR317')
  const childRun = await running(child.body.run.id)

  const send = (token: string, id: string, body = 'next step') =>
    call(token, 'POST', `/sessions/${id}/instructions`, { body })
  // An agent member, the session's own run and a run that is not its parent are refused; nothing is queued.
  assert.equal((await send(agentToken, child.body.id)).body.code, 'DR456')
  assert.equal((await send(childRun, child.body.id)).body.code, 'DR456')
  assert.equal((await send(parentRun, parent.body.id)).body.code, 'DR456')
  const answer = { kind: 'answer', body: 'yes' }
  assert.equal((await call(agentToken, 'POST', `/sessions/${child.body.id}/instructions`, answer)).body.code, 'DR456')
  assert.equal((await call(agentToken, 'POST', `/sessions/${child.body.id}/close`)).body.code, 'DR456')
  assert.equal((await call(humanToken, 'GET', `/sessions/${child.body.id}`)).body.pending, 0)

  // Typing into the terminal (api/session-routes.ts attach) follows the same rule.
  const agentCtx = { ...human, actor: { ...human.actor, kind: 'agent' as const } }
  assert.equal((await canSteer({ ctx: human, run: null }, 'alpha', child.body.id)).allowed, true)
  assert.equal((await canSteer({ ctx: agentCtx, run: null }, 'alpha', child.body.id)).allowed, false)

  assert.equal((await send(humanToken, child.body.id, 'first')).status, 200)
  assert.equal((await send(parentRun, child.body.id, 'second')).status, 200)
  // Members cannot report for a run.
  assert.equal((await call(humanToken, 'POST', '/sessions/report', { event: 'stop' })).body.code, 'DR454')

  const report = (event: string, extra: object = {}) => call(childRun, 'POST', '/sessions/report', { event, ...extra })
  assert.equal((await report('prompt')).body.state, 'working')
  // Each Stop hands out the oldest waiting instruction once; with none left the agent waits for input.
  assert.deepEqual((await report('stop')).body, { state: 'working', instruction: 'first' })
  assert.deepEqual((await report('stop')).body, { state: 'working', instruction: 'second' })
  assert.deepEqual((await report('stop')).body, { state: 'waiting_input', instruction: null })
  const permission = { notificationType: 'permission_prompt', message: 'Claude needs your permission to use Bash' }
  assert.equal((await report('notification', permission)).body.state, 'question')
  const shown = await call(humanToken, 'GET', `/sessions/${child.body.id}`)
  assert.equal(shown.body.state, 'question')
  assert.equal(shown.body.lastReport.message, permission.message)
  assert.deepEqual(
    shown.body.instructions.map((i: { body: string; delivered_via: string }) => [i.body, i.delivered_via]),
    [
      ['second', 'hook'],
      ['first', 'hook'],
    ],
  )
})

// The question card (sessions/questions.ts): the ask hook's dialog shows on the session, a human answers it once, the
// hook reads the answers, and asked clears it; a stale or second answer is DR364.
test('an AskUserQuestion dialog is answered from the panel once and cleared when the tool ran', async () => {
  const { call, running, open, humanToken, agentToken } = await setup()
  const opened = await open(humanToken)
  const runToken = await running(opened.body.run.id)
  const questions = [
    { question: 'Which color?', header: 'Color', options: [{ label: 'Blue' }, { label: 'Red' }], multiSelect: false },
  ]
  const asked = await call(runToken, 'POST', '/sessions/report', { event: 'ask', question: { id: 'tu_1', questions } })
  assert.equal(asked.body.state, 'question')
  const shown = (await call(humanToken, 'GET', `/sessions/${opened.body.id}`)).body
  assert.deepEqual(shown.question, { id: 'tu_1', questions, answered: false })
  assert.deepEqual((await call(runToken, 'GET', '/sessions/question/tu_1')).body, { gone: false, answers: null })

  const answer = (token: string, questionId: string, answers: object) =>
    call(token, 'POST', `/sessions/${opened.body.id}/answer`, { questionId, answers })
  assert.equal((await answer(agentToken, 'tu_1', { 'Which color?': 'Blue' })).body.code, 'DR456')
  assert.equal((await answer(humanToken, 'tu_0', { 'Which color?': 'Blue' })).body.code, 'DR364')
  assert.equal((await answer(humanToken, 'tu_1', {})).body.code, 'DR101')
  assert.equal((await answer(humanToken, 'tu_1', { 'Which color?': ' Blue ' })).body.question.answered, true)
  assert.equal((await answer(humanToken, 'tu_1', { 'Which color?': 'Red' })).body.code, 'DR364')
  assert.deepEqual((await call(runToken, 'GET', '/sessions/question/tu_1')).body, {
    gone: false,
    answers: { 'Which color?': 'Blue' },
  })

  assert.equal((await call(runToken, 'POST', '/sessions/report', { event: 'asked' })).body.state, 'working')
  assert.equal((await call(humanToken, 'GET', `/sessions/${opened.body.id}`)).body.question, null)
  assert.deepEqual((await call(runToken, 'GET', '/sessions/question/tu_1')).body, { gone: true, answers: null })
})

// A session idle past park_after_s is parked (its run stopped), and the next instruction resumes the agent's session in
// a new run on the same machine, starting with that instruction; a re-sent Offer gets the same one.
test('an idle session parks and an instruction resumes it with that instruction', async () => {
  const { call, running, open, humanToken, machineId } = await setup()
  const opened = await open(humanToken)
  const firstRun = opened.body.run.id
  const runToken = await running(firstRun)
  await t.admin.updateTable('runs').set({ agent_session_id: crypto.randomUUID() }).where('id', '=', firstRun).execute()
  await call(runToken, 'POST', '/sessions/report', { event: 'stop' })
  await t.admin
    .updateTable('sessions')
    .set({ state_at: new Date(Date.now() - 3 * 3600_000) })
    .where('id', '=', opened.body.id)
    .execute()

  const sent: ControlPlaneMessage[] = []
  // Only this test's machine is connected. The file's database outlives a run, so sessions earlier runs left waiting
  // for input are idle past park_after_s by the next run (hours later in a lane); the sweep must not stop their runs
  // into `sent`. Their machines are offline (DR350), so they stay waiting.
  const gateway = new (class extends Sessions {
    override get(machine: string) {
      return machine === machineId ? ({} as NonNullable<ReturnType<Sessions['get']>>) : undefined
    }
    override send(machine: string, message: ControlPlaneMessage) {
      if (machine !== machineId) return false
      sent.push(message)
      return true
    }
  })()
  const log = { warn: () => {}, error: () => {} }
  await parkIdleSessions(t.db, gateway, log)
  assert.deepEqual(sent, [{ type: 'Stop', run: firstRun, reason: 'cancel' }])
  assert.equal((await call(humanToken, 'GET', `/sessions/${opened.body.id}`)).body.state, 'parked')
  await t.admin
    .updateTable('runs')
    .set({ state: 'stopped', finished_at: new Date() })
    .where('id', '=', firstRun)
    .execute()

  const resumed = await call(humanToken, 'POST', `/sessions/${opened.body.id}/instructions`, { body: 'go on' })
  assert.equal(resumed.body.state, 'working')
  const next = resumed.body.run.id
  assert.notEqual(next, firstRun)
  const row = await t.admin
    .selectFrom('runs')
    .select(['resumed_from_run_id', 'pinned_machine_id'])
    .where('id', '=', next)
    .executeTakeFirstOrThrow()
  assert.deepEqual(row, { resumed_from_run_id: firstRun, pinned_machine_id: machineId })
  const tenantId = (
    await t.admin.selectFrom('runs').select('tenant_id').where('id', '=', next).executeTakeFirstOrThrow()
  ).tenant_id
  const prompt = () => withTenant(t.db, tenantId, (trx) => launchPrompt(trx, next))
  assert.equal(await prompt(), 'go on')
  assert.equal(await prompt(), 'go on')
})

// F-0071: a park whose Stop cannot reach the machine (DR350) leaves the session waiting with the idle clock it had, so
// the next tick tries again instead of waiting another park_after_s.
test('a park that cannot reach the machine is retried on the next tick', async () => {
  const { running, open, humanToken, call } = await setup()
  const opened = await open(humanToken)
  const runToken = await running(opened.body.run.id)
  await call(runToken, 'POST', '/sessions/report', { event: 'stop' })
  const idleSince = new Date(Date.now() - 3 * 3600_000)
  await t.admin.updateTable('sessions').set({ state_at: idleSince }).where('id', '=', opened.body.id).execute()

  const offline = new Sessions()
  await parkIdleSessions(t.db, offline, { warn: () => {}, error: () => {} })
  const row = await t.admin
    .selectFrom('sessions')
    .select(['state', 'state_at'])
    .where('id', '=', opened.body.id)
    .executeTakeFirstOrThrow()
  assert.deepEqual(row, { state: 'waiting_input', state_at: idleSince })
  const { rows } = await sql<{ session_id: string }>`select session_id from idle_sessions()`.execute(t.admin)
  assert.ok(rows.some((r) => r.session_id === opened.body.id))
})

// A slash command handed to the Stop hook would reach the model as text (P5-T16: the composer's slash list and model
// picker send them): it waits for the idle notification and is typed into the terminal, in order with the prompts.
test('a slash command is typed when the agent is idle, never handed to the Stop hook', async () => {
  const typed: string[] = []
  const gateway = new (class extends Sessions {
    override get() {
      return {} as NonNullable<ReturnType<Sessions['get']>>
    }
    override send(_machine: string, message: ControlPlaneMessage) {
      if (message.type === 'PtyInput') typed.push(Buffer.from(message.data, 'base64').toString('utf8'))
      return true
    }
  })()
  const own = buildServer({ db: t.db, logger: false, sessions: gateway })
  try {
    const { open, running, humanToken } = await setup()
    const call = async (token: string, method: 'GET' | 'POST', url: string, payload?: object) => {
      const res = await own.inject({
        method,
        url: `/api/projects/alpha${url}`,
        headers: { authorization: `Bearer ${token}` },
        ...(payload ? { payload } : {}),
      })
      return { status: res.statusCode, body: res.json() }
    }
    const opened = await open(humanToken)
    assert.equal(opened.body.cwd, 'C:\\w')
    const runToken = await running(opened.body.run.id)
    const send = (body: string) => call(humanToken, 'POST', `/sessions/${opened.body.id}/instructions`, { body })
    const report = (event: string, extra: object = {}) =>
      call(runToken, 'POST', '/sessions/report', { event, ...extra })
    assert.equal((await report('prompt')).body.state, 'working')
    await send('first')
    await send('/model claude-haiku-5-5')
    await send('after the command')
    assert.deepEqual((await report('stop')).body, { state: 'working', instruction: 'first' })
    // The command is next: the hook hands out nothing, and the agent waits.
    assert.deepEqual((await report('stop')).body, { state: 'waiting_input', instruction: null })
    assert.deepEqual(typed, [])
    await report('notification', { notificationType: 'idle_prompt' })
    assert.deepEqual(typed, ['\x1b[200~/model claude-haiku-5-5\x1b[201~\r'])
    assert.equal((await report('prompt')).body.state, 'working')
    assert.deepEqual((await report('stop')).body, { state: 'working', instruction: 'after the command' })
    // A new terminal has no Stop coming: its start types what waits. A compact starts mid-turn and types nothing.
    await send('queued while starting')
    assert.equal((await report('start', { source: 'compact' })).body.state, 'working')
    assert.equal(typed.length, 1)
    assert.equal((await report('start', { source: 'startup' })).body.state, 'waiting_input')
    assert.deepEqual(typed.at(-1), '\x1b[200~queued while starting\x1b[201~\r')

    const types = await call(humanToken, 'GET', '/sessions/job-types')
    assert.equal(types.status, 200)
    const [pair] = types.body.jobTypes
    assert.equal(pair.key, 'pair')
    assert.equal(pair.modelCommand, 'model')
    assert.ok(pair.commands.some((c: { name: string }) => c.name === 'compact'))
    assert.ok(pair.models.length > 0)

    // Telemetry (P5-T47) merges field by field: the commands of the start stay through later hooks, and a subagent's
    // stop changes neither the state nor the last report. A failing merge would fail the whole hook, unseen.
    const subagent = { id: 's1', description: 'Map', type: null, background: true, status: 'running' }
    const at = { startedAt: null, endedAt: null }
    await report('start', {
      telemetry: { model: 'claude-opus-5-5', commands: [{ name: 'ship', description: '', source: 'project' }] },
    })
    const lastReport = (await call(humanToken, 'GET', `/sessions/${opened.body.id}`)).body.lastReport
    await report('subagent', {
      telemetry: { context: { tokens: 50_000, window: 200_000 }, subagents: [{ ...subagent, ...at }] },
    })
    const detail = (await call(humanToken, 'GET', `/sessions/${opened.body.id}`)).body
    assert.equal(detail.state, 'waiting_input')
    assert.deepEqual(detail.lastReport, lastReport)
    assert.equal(detail.model, 'claude-opus-5-5')
    assert.deepEqual(detail.context, { tokens: 50_000, window: 200_000, percent: 25 })
    assert.deepEqual(detail.subagents, { running: 1, background: 1, total: 1 })
    assert.equal(detail.subagentList[0].description, 'Map')
    assert.deepEqual(detail.slashCommands, [{ name: 'ship', description: '', source: 'project' }])

    // A dialog open in the terminal (/mcp, P5-T126) holds what the panel sends: typed into it, the prompt would be
    // lost in the dialog. Fechar presses Esc; the mod's "closed" types what waited.
    const mcp = {
      command: 'mcp',
      since: Date.now() - 5_000,
      servers: [{ name: 'hub', scope: 'user', state: 'connected' }],
    }
    const before = typed.length
    await report('command', { telemetry: { openCommand: mcp } })
    await send('behind the dialog')
    assert.equal(typed.length, before)
    assert.deepEqual((await call(humanToken, 'GET', `/sessions/${opened.body.id}`)).body.openCommand, mcp)
    await call(humanToken, 'POST', `/sessions/${opened.body.id}/close-dialog`)
    assert.equal(typed.at(-1), '\x1b')
    await report('command', { telemetry: { openCommand: null } })
    assert.equal(typed.at(-1), '\x1b[200~behind the dialog\x1b[201~\r')
    assert.equal((await call(humanToken, 'GET', `/sessions/${opened.body.id}`)).body.openCommand, null)
  } finally {
    await own.close()
  }
})

// A session whose agent never runs a hook (a question in its hidden terminal nobody answers) shows `stalled` once its
// run has run FIRST_HOOK_S, instead of working forever; the agent's first hook (start) clears it: at its input box.
test('a running session with no hook since its run started shows stalled until one comes', async () => {
  const { call, running, open, humanToken } = await setup()
  const opened = await open(humanToken)
  const runId = opened.body.run.id
  const runToken = await running(runId)
  const show = async () => (await call(humanToken, 'GET', `/sessions/${opened.body.id}`)).body.state
  const startedAgo = (s: number) =>
    t.admin
      .updateTable('runs')
      .set({ started_at: new Date(Date.now() - s * 1000) })
      .where('id', '=', runId)
      .execute()
  await startedAgo(FIRST_HOOK_S - 30)
  assert.equal(await show(), 'working')
  await startedAgo(FIRST_HOOK_S + 30)
  assert.equal(await show(), 'stalled')
  assert.equal((await call(runToken, 'POST', '/sessions/report', { event: 'start' })).body.state, 'waiting_input')
  assert.equal(await show(), 'waiting_input')
})

// The terminal WebSocket the web view attaches through (P5-T17, api/session-routes.ts): a member of the session's
// tenant watches from the snapshot on, only a human types, and a member of another tenant gets DR201, as if the session
// did not exist. Over a socket, since the auth and the close codes are the contract the page reads.
test('a terminal attach relays to members of the tenant, takes input from a human only and is DR201 elsewhere', async () => {
  const { open, running, humanToken, agentToken, machineId } = await setup()
  const opened = await open(humanToken)
  const runId = opened.body.run.id
  await running(runId)
  const sent: ControlPlaneMessage[] = []
  // A connected machine that takes every message.
  const gateway = new (class extends Sessions {
    override send(_machine: string, message: ControlPlaneMessage) {
      sent.push(message)
      return true
    }
  })()
  const ptyApp = buildServer({ db: t.db, logger: false, sessions: gateway })
  // A real socket: the route's close handler (detach, audit) runs on the TCP close, which injectWS never delivers.
  const base = (await ptyApp.listen({ port: 0, host: '127.0.0.1' })).replace('http', 'ws')
  try {
    const attach = (token: string) => {
      const frames: (string | Buffer)[] = []
      const waiting: (() => void)[] = []
      const ws = new WebSocket(`${base}/api/projects/alpha/sessions/${opened.body.id}/pty?cols=100&rows=30`, {
        headers: { authorization: `Bearer ${token}` },
      })
      const closed = new Promise((resolve) => ws.on('close', (code, reason) => resolve({ code, reason: `${reason}` })))
      ws.on('message', (data: Buffer, binary) => {
        frames.push(binary ? data : data.toString('utf8'))
        for (const wake of waiting.splice(0)) wake()
      })
      const socket = new Promise<WebSocket>((resolve, reject) => {
        ws.once('open', () => resolve(ws))
        ws.once('error', reject)
      })
      const next = async () => {
        while (frames.length === 0) await new Promise<void>((resolve) => waiting.push(resolve))
        const frame = frames.shift() as string | Buffer
        return typeof frame === 'string' ? JSON.parse(frame) : frame
      }
      return { socket, next, closed: () => closed }
    }
    // Bounded: the relay and the audit run after the frame that triggers them, on the server's own turn.
    const eventually = async (check: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 200 && !(await check()); i++) await new Promise((resolve) => setTimeout(resolve, 10))
      assert.ok(await check())
    }

    const human = attach(humanToken)
    const humanSocket = await human.socket
    assert.deepEqual(await human.next(), { type: 'attached', session: opened.body.id, run: runId, canWrite: true })
    assert.deepEqual(sent, [{ type: 'PtyOpen', run: runId, cols: 100, rows: 30 }])
    const data = Buffer.from('$ ready').toString('base64')
    gateway.terminals.output(machineId, { type: 'PtyOutput', run: runId, offset: 0, data, snapshot: true })
    assert.deepEqual(await human.next(), { type: 'reset' })
    assert.equal(`${await human.next()}`, '$ ready')
    humanSocket.send(Buffer.from('ls\r'))
    humanSocket.send(JSON.stringify({ type: 'resize', cols: 90, rows: 20 }))
    await eventually(() => sent.some((m) => m.type === 'PtyResize'))
    assert.deepEqual(sent.slice(1), [
      { type: 'PtyInput', run: runId, data: Buffer.from('ls\r').toString('base64') },
      { type: 'PtyResize', run: runId, cols: 90, rows: 20 },
    ])
    // The console repaints at the new size; what was kept at the old one is gone (F-0027).
    gateway.terminals.output(machineId, { type: 'PtyOutput', run: runId, offset: 7, data, snapshot: false })
    assert.equal(`${await human.next()}`, '$ ready')

    // An agent member watches the same relay from what is kept, and its input is refused once and dropped.
    const agent = attach(agentToken)
    const agentSocket = await agent.socket
    assert.equal((await agent.next()).canWrite, false)
    assert.deepEqual(await agent.next(), { type: 'reset' })
    assert.equal(`${await agent.next()}`, '$ ready')
    agentSocket.send(Buffer.from('rm -rf\r'))
    assert.deepEqual(await agent.next(), { type: 'error', code: 'DR456' })
    agentSocket.close()

    // A human of another tenant, with a project of the same key: not found, never refused.
    const other = await t.newTenant()
    const otherHuman: Ctx = { db: t.db, tenantId: other.tenantId, actor: { id: other.human.id, kind: 'human' } }
    await createProject(otherHuman, { key: 'alpha', name: 'Alpha' })
    const stranger = attach(await createToken(t.admin, other.tenantId, 'stranger', 'human'))
    await stranger.socket
    assert.deepEqual(await stranger.closed(), { code: 4201, reason: 'DR201' })

    // The last viewer leaving closes the relay; the attach is audited with what it typed.
    humanSocket.close()
    await eventually(() => sent.some((m) => m.type === 'PtyClose'))
    const audit = () =>
      t.admin
        .selectFrom('session_attaches')
        .select(['can_write', 'input_bytes', 'resizes'])
        .where('session_id', '=', opened.body.id)
        .where('ended_at', 'is not', null)
        .orderBy('can_write', 'desc')
        .execute()
    await eventually(async () => (await audit()).length === 2)
    assert.deepEqual(await audit(), [
      { can_write: true, input_bytes: '3', resizes: 1 },
      { can_write: false, input_bytes: '0', resizes: 0 },
    ])
  } finally {
    await ptyApp.close()
  }
})

// The composer's queue (P5-T30, cx-env X / Juntar / Enviar agora): only an instruction the agent has not got changes,
// a merge keeps the earlier one's place, and "send now" types a prompt into a working agent's terminal at once. A
// cancelled instruction reaching the agent anyway would go unnoticed, so the Stop hook is the check.
test('waiting instructions cancel, merge and go out now; delivered ones do not change', async () => {
  const typed: string[] = []
  const gateway = new (class extends Sessions {
    override get() {
      return {} as NonNullable<ReturnType<Sessions['get']>>
    }
    override send(_machine: string, message: ControlPlaneMessage) {
      if (message.type === 'PtyInput') typed.push(Buffer.from(message.data, 'base64').toString('utf8'))
      return true
    }
  })()
  const own = buildServer({ db: t.db, logger: false, sessions: gateway })
  try {
    const { open, running, humanToken, agentToken } = await setup()
    const call = async (token: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => {
      const res = await own.inject({
        method,
        url: `/api/projects/alpha${url}`,
        headers: { authorization: `Bearer ${token}` },
        ...(payload ? { payload } : {}),
      })
      return { status: res.statusCode, body: res.json() }
    }
    const opened = await open(humanToken)
    const id = opened.body.id
    const runToken = await running(opened.body.run.id)
    const report = (event: string) => call(runToken, 'POST', '/sessions/report', { event })
    assert.equal((await report('prompt')).body.state, 'working')
    const send = async (body: string) =>
      (await call(humanToken, 'POST', `/sessions/${id}/instructions`, { body })).status
    for (const body of ['one', 'two', 'three', 'four', '/compact']) assert.equal(await send(body), 200)
    const waiting = async () => {
      const shown = await call(humanToken, 'GET', `/sessions/${id}`)
      const rows = shown.body.instructions as { id: string; body: string; delivered_at: string | null }[]
      return rows.filter((i) => i.delivered_at === null).reverse()
    }
    const idOf = async (body: string) => (await waiting()).find((i) => i.body === body)?.id ?? ''

    // Steering rules hold: an agent member changes nothing.
    assert.equal(
      (await call(agentToken, 'DELETE', `/sessions/${id}/instructions/${await idOf('two')}`)).body.code,
      'DR456',
    )
    assert.equal((await call(humanToken, 'DELETE', `/sessions/${id}/instructions/${await idOf('two')}`)).status, 200)
    assert.equal(
      (await call(humanToken, 'POST', `/sessions/${id}/instructions/${await idOf('four')}/merge`)).status,
      200,
    )
    const merge = (body: string) => call(humanToken, 'POST', `/sessions/${id}/instructions/${body}/merge`)
    assert.equal((await merge(await idOf('one'))).body.code, 'DR333')
    assert.equal((await merge(await idOf('/compact'))).body.code, 'DR333')
    assert.deepEqual(
      (await waiting()).map((i) => i.body),
      ['one', 'three\n\nfour', '/compact'],
    )

    // "Send now" types the prompt into the working agent; a command waits for idle.
    const now = (body: string) => call(humanToken, 'POST', `/sessions/${id}/instructions/${body}/send-now`)
    assert.equal((await now(await idOf('/compact'))).body.code, 'DR333')
    const merged = await idOf('three\n\nfour')
    assert.equal((await now(merged)).status, 200)
    assert.deepEqual(typed, ['\x1b[200~three\n\nfour\x1b[201~\r'])
    assert.equal((await now(merged)).body.code, 'DR333')
    assert.equal((await call(humanToken, 'DELETE', `/sessions/${id}/instructions/${merged}`)).body.code, 'DR333')

    // The Stop hook hands out what is left, in order; the cancelled one never.
    assert.deepEqual((await report('stop')).body, { state: 'working', instruction: 'one' })
    assert.deepEqual((await report('stop')).body, { state: 'waiting_input', instruction: null })

    // Interrupt is an Esc in the terminal.
    assert.equal((await call(humanToken, 'POST', `/sessions/${id}/interrupt`)).status, 200)
    assert.equal(typed.at(-1), '\x1b')
    // Not left waiting for input: this file's database outlives the run, and the park test's sweep on a later run
    // would park this session too.
    assert.equal((await call(humanToken, 'POST', `/sessions/${id}/close`)).status, 200)
  } finally {
    await own.close()
  }
})

// Park now (the end mode that keeps the conversation) and reopen of an ended session (cx-env "Reabrir"): neither
// starts a new run while the old one is still live, which would put two agents on one conversation.
test('a session parks now, resumes and reopens only once its run has stopped', async () => {
  const { call, open, running, humanToken } = await setup()
  const opened = await open(humanToken)
  const id = opened.body.id
  const firstRun = opened.body.run.id
  await running(firstRun)
  const stopped = (runId: string) =>
    t.admin.updateTable('runs').set({ state: 'stopped', finished_at: new Date() }).where('id', '=', runId).execute()

  // No executor is connected to `app`: the stop cannot go out, so the session stays as it was.
  assert.equal((await call(humanToken, 'POST', `/sessions/${id}/park`)).body.code, 'DR350')
  assert.equal((await call(humanToken, 'GET', `/sessions/${id}`)).body.state, 'working')
  const gateway = new (class extends Sessions {
    override get() {
      return {} as NonNullable<ReturnType<Sessions['get']>>
    }
    override send() {
      return true
    }
  })()
  const own = buildServer({ db: t.db, logger: false, sessions: gateway })
  try {
    const parked = await own.inject({
      method: 'POST',
      url: `/api/projects/alpha/sessions/${id}/park`,
      headers: { authorization: `Bearer ${humanToken}` },
    })
    assert.equal(parked.json().state, 'parked')
  } finally {
    await own.close()
  }
  // The Stop is on its way: resuming now would start a second agent on the same conversation.
  assert.equal((await call(humanToken, 'POST', `/sessions/${id}/resume`)).body.code, 'DR351')
  await stopped(firstRun)
  const resumed = await call(humanToken, 'POST', `/sessions/${id}/resume`)
  assert.equal(resumed.body.state, 'working')

  assert.equal((await call(humanToken, 'POST', `/sessions/${id}/reopen`)).body.code, 'DR316')
  await stopped(resumed.body.run.id)
  const ended = await call(humanToken, 'GET', `/sessions/${id}`)
  assert.equal(ended.body.state, 'ended')
  const reopened = await call(humanToken, 'POST', `/sessions/${id}/reopen`)
  assert.equal(reopened.body.state, 'working')
  assert.equal(reopened.body.endedAt, null)
  assert.notEqual(reopened.body.run.id, resumed.body.run.id)
  // Closed from the panel (state 'ended' with its ended_at, not just a stopped run), it reopens as well.
  assert.equal((await call(humanToken, 'POST', `/sessions/${id}/close`)).status, 200)
  await stopped(reopened.body.run.id)
  const reopenedClosed = await call(humanToken, 'POST', `/sessions/${id}/reopen`)
  assert.equal(reopenedClosed.body.state, 'working')
  assert.equal(reopenedClosed.body.endedAt, null)

  // Open again (a routine): a new session with the same inputs, the old one untouched.
  const again = await call(humanToken, 'POST', `/sessions/${id}/again`)
  assert.equal(again.status, 200)
  assert.notEqual(again.body.id, id)
  assert.deepEqual([again.body.jobType, again.body.cwd], [opened.body.jobType, opened.body.cwd])
})

// A file attached in the composer is read back by members and by the agent it was sent to, never by another session's
// run: its hub token reaches every session route, so the check is the service's.
test('a session file is read by members and its own run only', async () => {
  const { call, open, running, humanToken } = await setup()
  const opened = await open(humanToken)
  const ownRun = await running(opened.body.run.id)
  const other = await open(humanToken)
  const otherRun = await running(other.body.run.id)
  const content = Buffer.from('trace line\n')
  const file = { name: 'trace.log', mediaType: 'text/plain', content: content.toString('base64') }
  const added = await call(humanToken, 'POST', `/sessions/${opened.body.id}/attachments`, file)
  assert.equal(added.status, 200)
  // Attaching is instructing: the session's own run cannot.
  assert.equal((await call(ownRun, 'POST', `/sessions/${opened.body.id}/attachments`, file)).body.code, 'DR456')
  const read = async (token: string) => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/projects/alpha/sessions/${opened.body.id}/attachments/${added.body.id}`,
      headers: { authorization: `Bearer ${token}` },
    })
    return res.statusCode === 200 ? res.rawPayload.toString('utf8') : res.json().code
  }
  assert.equal(await read(humanToken), 'trace line\n')
  assert.equal(await read(ownRun), 'trace line\n')
  assert.equal(await read(otherRun), 'DR201')
})

// "Novo terminal" opens in one click (P5-T45): the project's defaults, or else its newest top-level session's job, with
// the prompt inputs empty; the model switch and the start commands are queued after the open, in that order.
test('a launch opens with the project defaults, else repeats the newest session, else is DR336', async () => {
  const { call, humanToken, agentToken, human } = await setup()
  await putJobType(
    human,
    'alpha',
    parseJobTypeFile(`key: term
agent: { runtime: claude-code, prompt: "{{input.prompt}}", result: { kind: text } }
terminal: { children: { max: 1, job_types: [term] } }
`),
  )
  assert.equal((await call(humanToken, 'POST', '/sessions/launch')).body.code, 'DR336')
  await call(humanToken, 'POST', '/sessions', { jobType: 'term', cwd: 'C:a', input: { prompt: 'hi' } })
  const repeated = await call(humanToken, 'POST', '/sessions/launch')
  assert.deepEqual([repeated.status, repeated.body.jobType, repeated.body.cwd], [200, 'term', 'C:a'])

  const defaults = { jobType: 'term', cwd: 'C:\b', model: 'claude-opus-5-5', startCommands: ['/clear'] }
  assert.equal((await call(agentToken, 'PUT', '/sessions/defaults', defaults)).body.code, 'DR453')
  assert.equal((await call(humanToken, 'PUT', '/sessions/defaults', defaults)).status, 200)
  const launched = await call(humanToken, 'POST', '/sessions/launch')
  assert.equal(launched.body.cwd, 'C:\b')
  const shown = await call(humanToken, 'GET', `/sessions/${launched.body.id}`)
  assert.deepEqual(shown.body.instructions.map((i: { body: string }) => i.body).reverse(), [
    '/model claude-opus-5-5',
    '/clear',
  ])
  // The projects dialog's skip box (P5-T124) opens the job in the runtime's "ask for nothing" mode, over the agent's.
  await t.admin.updateTable('session_defaults').set({ skip_permissions: true }).execute()
  const skipping = await call(humanToken, 'POST', '/sessions/launch')
  const job = await t.admin
    .selectFrom('sessions as s')
    .innerJoin('jobs as j', 'j.id', 's.job_id')
    .select('j.permission_mode')
    .where('s.id', '=', skipping.body.id)
    .executeTakeFirstOrThrow()
  assert.equal(job.permission_mode, 'bypassPermissions')
  await call(humanToken, 'POST', `/sessions/${skipping.body.id}/close`)
  assert.equal((await call(humanToken, 'DELETE', '/sessions/defaults')).body.launch.cwd, 'C:\b')

  // The Projetos ▶ (P5-T66): the card's /work comes last, and a second ▶ on the same card opens no second terminal.
  const played = await call(humanToken, 'POST', '/sessions/launch', { linearTag: 'ABC-12' })
  const queued = await call(humanToken, 'GET', `/sessions/${played.body.id}`)
  assert.equal(queued.body.instructions[0].body, '/work ABC-12 --auto')
  const again = await call(humanToken, 'POST', '/sessions/launch', { linearTag: 'ABC-12' })
  assert.deepEqual([again.status, again.body.code], [409, 'DR337'])
  // The page reads the open session from the text's end (web V1LinearWrites `playRefused`).
  assert.match(again.body.text, new RegExp(`session: ${played.body.id}\\.$`))
})
