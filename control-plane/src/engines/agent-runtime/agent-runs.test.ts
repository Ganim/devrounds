import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { zstdCompressSync } from 'node:zlib'
import { buildServer } from '../../api/server.ts'
import { DevRoundsError } from '../../errors/error.ts'
import { Sessions } from '../../executor/gateway.ts'
import { FEATURES } from '../../executor/protocol.ts'
import type { JobTypeFile } from '../../job-types/file.ts'
import { putJobType } from '../../job-types/service.ts'
import { enqueueRun } from '../../jobs/enqueue.ts'
import { createPairingCode, PairingLimiter, redeemPairingCode } from '../../machines/pairing.ts'
import type { Ctx } from '../../planning/resolve.ts'
import { createProject } from '../../planning/service.ts'
import { NO_AGENT_SESSION_SUMMARY, waitForRun } from '../../runs/dispatch.ts'
import { readRunLog } from '../../runs/log-store.ts'
import { runView } from '../../runs/view.ts'
import { unplacedReasons } from '../../scheduler/placeable.ts'
import { Scheduler } from '../../scheduler/scheduler.ts'
import { kekFromBytes } from '../../secrets/kek.ts'
import { grantSecret, setSecret, storeManagedSecret } from '../../secrets/service.ts'
import { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { TEST_DATABASE_URL, type TestDb, testDb } from '../../test-support/db.ts'
import { EXECUTOR } from '../../test-support/rust-files.ts'
import { registerAgentRuntime } from '../registry.ts'
import { setBudget } from './budgets.ts'
import { AGENT_RUNTIME_CONTRACT, AGENT_RUNTIME_ENGINE, type SessionRuntimeProvider } from './contract.ts'
import { reportResult } from './results.ts'

// Agent runs end to end through the gateway and the scheduler, with test-support/fake-agent.ts as the runtime: the
// test plays the executor, runs the Offer's command itself and ships its stdout as the run's log segment.

const projectKey = 'devrounds'
const GIB = 1024 * 1024 * 1024
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const FAKE_AGENT = fileURLToPath(new URL('../../test-support/fake-agent.ts', import.meta.url))
const run = promisify(execFile)

let t: TestDb
let sessions: Sessions
let scheduler: Scheduler
let app: ReturnType<typeof buildServer>
let host: string
let scratch: string
// One vault for the scheduler and the gateway, as main.ts shares it: the gateway redacts what the Offer injected.
const vault = new Vault(kekFromBytes(randomBytes(32)))

before(async () => {
  t = await testDb()
  sessions = new Sessions()
  await mkdir(join(REPO_ROOT, '.superpowers', 'tmp'), { recursive: true })
  scratch = await mkdtemp(join(REPO_ROOT, '.superpowers', 'tmp', 'agent-runs-'))
  scheduler = new Scheduler({
    db: t.db,
    sessions,
    offerTimeoutS: 120,
    pollMs: 600_000,
    telemetry: null,
    vault,
    log: console,
  })
  app = buildServer({
    db: t.db,
    logger: false,
    sessions,
    scheduler,
    logsRoot: join(scratch, 'logs'),
    telemetry: null,
    vault,
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  host = `127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
  await scheduler.start(TEST_DATABASE_URL)
})

after(async () => {
  await scheduler.stop()
  await app.close()
  await rm(scratch, { recursive: true, force: true })
})

const code = (expected: string) => (err: unknown) => err instanceof DevRoundsError && err.code === expected

// An agent job type running the fake agent; `agent` and `rest` override the block and the file.
function agentType(key: string, agent: Partial<NonNullable<JobTypeFile['agent']>>, rest: Partial<JobTypeFile> = {}) {
  return {
    key,
    command: { program: process.execPath, args: [FAKE_AGENT] },
    env: ['PATH'],
    timeout_s: 600,
    stall_s: 900,
    args_from_job: true,
    agent: {
      runtime: 'claude-code',
      prompt: '{{input.prompt}}',
      result: { kind: 'reported' as const, done: ['shipped'], park: ['needs_human'] },
      ...agent,
    },
    ...rest,
  } satisfies JobTypeFile
}

async function setup() {
  const tenant = await t.newTenant()
  const ctx: Ctx = { db: t.db, tenantId: tenant.tenantId, actor: { id: tenant.human.id, kind: 'human' } }
  const agentCtx: Ctx = { ...ctx, actor: { id: tenant.agent.id, kind: 'agent' } }
  await createProject(ctx, { key: projectKey, name: 'DevRounds' })
  await putJobType(ctx, projectKey, agentType('work', {}))
  const { code: pairing } = await createPairingCode(ctx, 'build-01')
  const machine = await redeemPairingCode(
    t.db,
    new PairingLimiter(),
    pairing,
    { os: 'windows', version: '0.1.0' },
    '127.0.0.1',
  )
  const enqueue = (prompt: string, jobTypeKey = 'work') =>
    enqueueRun(agentCtx, { projectKey, jobTypeKey, cwd: 'C:\\work', input: { prompt } })
  return { tenant, ctx, agentCtx, machine, enqueue }
}

type Message = { type: string; [field: string]: unknown }
type Offer = {
  run: string
  job: { program: string; args: string[]; env_set: Record<string, string>; stall_s?: number }
  secret_env?: { name: string; secret: string; value: string }[]
}

async function executor(token: string, features: readonly string[] = FEATURES) {
  const ws = new WebSocket(`ws://${host}/api/executor/connect`, {
    headers: { authorization: `Bearer ${token}` },
  } as unknown as string[])
  const inbox: Message[] = []
  let wake: (() => void) | undefined
  ws.addEventListener('message', (event) => {
    inbox.push(JSON.parse(String(event.data)))
    wake?.()
  })
  await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve()))
  const next = async (): Promise<Message> => {
    while (inbox.length === 0) await new Promise<void>((resolve) => (wake = resolve))
    return inbox.shift() as Message
  }
  ws.send(JSON.stringify({ type: 'Hello', protocol: 1, version: '0.1.0', features: [...features], boot_id: 'boot-1' }))
  const ack = await next()
  assert.equal(ack.type, 'HelloAck')
  ws.send(
    JSON.stringify({
      type: 'MachineReport',
      total_memory: 32 * GIB,
      available_memory: 16 * GIB,
      commit_total: 8 * GIB,
      commit_limit: 64 * GIB,
      cpu_percent: 3,
      memory_pressure: 'normal',
      running: 0,
      executor_private_bytes: 18_000_000,
    }),
  )
  for (let i = 0; i < 200 && sessions.get(String(ack.machine_id))?.report === undefined; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  let seq = 0
  const event = async (body: Record<string, unknown>) => {
    seq += 1
    ws.send(JSON.stringify({ type: 'Event', seq, at: new Date().toISOString(), event: body }))
    assert.deepEqual(await next(), { type: 'Ack', seq })
  }
  /** Starts run `runId` and ships `lines` as its output, one segment sent twice. */
  const ship = async (runId: string, lines: string[]) => {
    await event({ kind: 'Admitted', run: runId })
    await event({ kind: 'RunStarted', run: runId, pid: 4321, start_time: '134077128011234567', boot_id: 'boot-1' })
    if (lines.length === 0) return
    const at = Date.now()
    const json = lines.map((text, i) => JSON.stringify({ seq: i + 1, timestamp_ms: at + i * 250, text, level: null }))
    const zstd_base64 = zstdCompressSync(Buffer.from(`${json.join('\n')}\n`)).toString('base64')
    const segment = { first_seq: 1, last_seq: lines.length, records: lines.length, zstd_base64 }
    await event({ kind: 'LogSegment', run: runId, ...segment })
    // A resent segment adds no event twice.
    await event({ kind: 'LogSegment', run: runId, ...segment })
  }
  return {
    next,
    event,
    ship,
    close: () => ws.close(),
    /** Runs the Offer's command and ships its output, as the executor would; returns the offer and its lines. */
    async start(): Promise<Offer & { lines: string[] }> {
      const offer = (await next()) as unknown as Offer & Message
      assert.equal(offer.type, 'Offer')
      assert.equal(offer.job.program, process.execPath)
      const { stdout } = await run(offer.job.program, offer.job.args)
      const lines = stdout.split('\n').filter((line) => line !== '')
      await ship(offer.run, lines)
      return { ...offer, lines }
    },
    finish: (runId: string, reason = 'exited', summary: string | null = null) =>
      event({
        kind: 'RunFinished',
        run: runId,
        reason,
        exit_code: reason === 'exited' ? 0 : null,
        peak: 1,
        p95: 1,
        p50: 1,
        cpu_seconds: 1,
        swept: 0,
        visible_windows: 0,
        tail: [],
        summary,
      }),
  }
}

const flag = (args: string[], name: string) => args[args.indexOf(name) + 1]

test('a fake agent runs as an agent job; its reported done label finishes the run with usage, cost and events', async () => {
  const { ctx, agentCtx, machine, enqueue } = await setup()
  const exec = await executor(machine.token)
  const queued = await enqueue('ship it')
  const offer = await exec.start()
  assert.equal(offer.run, queued.id)
  // The provider's flags after the job type's own args; the job's input became the prompt.
  assert.deepEqual(offer.job.args.slice(0, 6), [
    FAKE_AGENT,
    '-p',
    'ship it',
    '--output-format',
    'stream-json',
    '--verbose',
  ])
  assert.equal(offer.job.stall_s, 900)
  assert.equal(offer.job.env_set.DEVROUNDS_PROJECT, projectKey)
  const sessionId = flag(offer.job.args, '--session-id')

  await reportResult(agentCtx, vault, projectKey, queued.id, { label: 'shipped', data: { pr: 42 } })
  await assert.rejects(
    reportResult(agentCtx, vault, projectKey, queued.id, { label: 'shipped', data: {} }),
    code('DR353'),
  )
  await exec.finish(queued.id)

  const view = await runView(ctx, queued.id)
  assert.equal(view.state, 'finished')
  assert.deepEqual(view.agent, {
    sessionId,
    resumedFrom: null,
    // The result line's totals win over the per-message usage.
    usage: { source: 'result', tokensIn: 50, tokensOut: 12, cacheRead: 100, cacheWrite: 10, costUsd: 0.0123 },
    result: { label: 'shipped', data: { pr: 42 } },
  })
  const events = await t.admin
    .selectFrom('agent_events')
    .select(['kind', 'data'])
    .where('run_id', '=', queued.id)
    .orderBy('line_seq')
    .orderBy('position')
    .execute()
  assert.deepEqual(
    events.map((event) => event.kind),
    ['message', 'usage', 'tool_call', 'usage', 'tool_result', 'message', 'usage', 'permission_request', 'result'],
  )
  const toolResult = events.find((event) => event.kind === 'tool_result')?.data as Record<string, unknown>
  assert.deepEqual(toolResult, { call: 'toolu_1', status: 'ok', name: 'Bash', duration_ms: 250 })
  // Never a tool's input or output, and for a reported result not the final answer either.
  assert.doesNotMatch(JSON.stringify(events), /SECRET|ship it/)
  exec.close()
})

test('a park label fails the run as parked, and no report at all ends it no_outcome', async () => {
  const { ctx, agentCtx, machine, enqueue } = await setup()
  const exec = await executor(machine.token)
  const parked = await enqueue('park me')
  await exec.start()
  await reportResult(agentCtx, vault, projectKey, parked.id, { label: 'needs_human', data: {} })
  await exec.finish(parked.id)
  const parkedView = await runView(ctx, parked.id)
  assert.equal(parkedView.state, 'failed')
  assert.equal(parkedView.outcome.failureSummary, 'parked: needs_human')
  assert.equal(parkedView.outcome.failureClass, 'parked')

  const silent = await enqueue('ship it')
  await exec.start()
  // Exit 0 does not finish a reported-result run on its own.
  await exec.finish(silent.id)
  const view = await runView(ctx, silent.id)
  assert.equal(view.state, 'failed')
  assert.equal(view.outcome.failureClass, 'no_outcome')
  // Ended: a late report is refused.
  await assert.rejects(
    reportResult(agentCtx, vault, projectKey, silent.id, { label: 'shipped', data: {} }),
    code('DR351'),
  )
  exec.close()
})

test("a reported result is stored, answered and shown with the run's secret values redacted", async () => {
  const { ctx, agentCtx, machine, enqueue } = await setup()
  await putJobType(ctx, projectKey, agentType('work', {}, { secrets: [{ name: 'gh-token' }] }))
  const canary = 'dr-result-canary-4f2a9c1e7b'
  const tenantWide = { project: null, environment: 'default' }
  await setSecret(ctx, vault, { name: 'gh-token', scope: tenantWide, value: canary })
  await grantSecret(ctx, 'gh-token', tenantWide, { jobType: { project: projectKey, key: 'work' } })
  const exec = await executor(machine.token)
  const queued = await enqueue('ship it')
  await exec.start()
  const base64 = Buffer.from(canary).toString('base64')
  const answer = await reportResult(agentCtx, vault, projectKey, queued.id, {
    label: 'shipped',
    data: { note: `pushed with ${canary}`, [canary]: [{ auth: `Basic ${base64}` }], pr: 7 },
  })
  await exec.finish(queued.id)

  const redacted = {
    note: 'pushed with [secret:gh-token]',
    '[secret:gh-token]': [{ auth: 'Basic [secret:gh-token]' }],
    pr: 7,
  }
  assert.deepEqual(answer.data, redacted)
  const stored = await t.admin.selectFrom('run_results').select('data').where('run_id', '=', queued.id).execute()
  assert.deepEqual(
    stored.map((row) => row.data),
    [redacted],
  )
  const view = await runView(ctx, queued.id)
  assert.equal(view.state, 'finished')
  assert.deepEqual(view.agent?.result, { label: 'shipped', data: redacted })
  exec.close()
})

// The agent's post can beat the executor's Admitted and RunStarted (REPORTABLE in results.ts).
test('a result reported for an offered or admitted run is recorded; a queued run is DR351', async () => {
  const { agentCtx, machine, enqueue } = await setup()
  const queued = await enqueue('ship it')
  const report = (runId: string) => reportResult(agentCtx, vault, projectKey, runId, { label: 'shipped', data: {} })
  await assert.rejects(report(queued.id), code('DR351'))
  const exec = await executor(machine.token)
  const offered = (await exec.next()) as unknown as Offer
  assert.equal(offered.run, queued.id)
  assert.equal((await report(offered.run)).label, 'shipped')
  await exec.ship(offered.run, [])
  await exec.finish(offered.run)

  const second = await enqueue('ship it')
  const admitted = (await exec.next()) as unknown as Offer
  assert.equal(admitted.run, second.id)
  await exec.event({ kind: 'Admitted', run: second.id })
  assert.equal((await report(second.id)).label, 'shipped')
  exec.close()
})

test('silence ends stalled with the last agent event in the summary; a runtime limit ends limit', async () => {
  const { ctx, machine, enqueue } = await setup()
  const exec = await executor(machine.token)
  const stalled = await enqueue('no-result')
  await exec.start()
  await exec.finish(stalled.id, 'stalled', 'DR154 {"stall_s":900}')
  const view = await runView(ctx, stalled.id)
  assert.equal(view.outcome.failureClass, 'stalled')
  assert.match(view.outcome.failureSummary ?? '', /last agent event: usage/)

  const limited = await enqueue('limit')
  await exec.start()
  await exec.finish(limited.id)
  assert.equal((await runView(ctx, limited.id)).outcome.failureClass, 'limit')
  exec.close()
})

test('without a result line, usage comes from the transcript, each message counted once', async () => {
  const { ctx, machine, enqueue } = await setup()
  const exec = await executor(machine.token)
  const queued = await enqueue('no-result')
  await exec.start()
  await exec.finish(queued.id)
  const view = await runView(ctx, queued.id)
  // msg_1 (20 in, 5 out) is on two lines, msg_2 (30, 7) on one.
  assert.deepEqual(view.agent?.usage, {
    source: 'transcript',
    tokensIn: 50,
    tokensOut: 12,
    cacheRead: 200,
    cacheWrite: 20,
    costUsd: null,
  })
  exec.close()
})

test("a text result is the runtime's final answer", async () => {
  const { ctx, machine, enqueue } = await setup()
  await putJobType(ctx, projectKey, agentType('answer', { result: { kind: 'text' } }))
  const exec = await executor(machine.token)
  const queued = await enqueue('forty-two', 'answer')
  await exec.start()
  await exec.finish(queued.id)
  const view = await runView(ctx, queued.id)
  assert.equal(view.state, 'finished')
  assert.deepEqual(view.agent?.result, { label: 'text', data: { text: 'forty-two' } })
  exec.close()
})

test('a spent daily budget keeps the next agent run queued with reason budget, while other runs go on', async () => {
  const { ctx, agentCtx, machine, enqueue } = await setup()
  await putJobType(ctx, projectKey, { key: 'check', command: { program: process.execPath, args: ['-v'] } })
  await setBudget(ctx, { projectKey, jobType: 'work', usdPerDay: 0.01, tokensPerDay: null, usdPerRun: 0.5 })
  const exec = await executor(machine.token)
  const first = await enqueue('ship it')
  const offer = await exec.start()
  // The per-run cap reaches the runtime.
  assert.equal(flag(offer.job.args, '--max-budget-usd'), '0.5')
  await reportResult(agentCtx, vault, projectKey, first.id, { label: 'shipped', data: {} })
  await exec.finish(first.id)

  // 0.0123 spent of 0.01.
  const held = await enqueue('ship it again')
  const plain = await enqueueRun(ctx, { projectKey, jobTypeKey: 'check', cwd: 'C:\\work' })
  // Placement goes oldest first, so the plain run's Offer means the agent run was passed over.
  assert.equal((await exec.next()).run, plain.id)
  assert.equal((await runView(ctx, held.id)).state, 'queued')
  assert.deepEqual((await unplacedReasons(ctx, sessions, [held.id])).get(held.id), { reason: 'budget' })
  exec.close()
})

test("a retry resumes the session its run left, on the run's machine, up to resume.max", async () => {
  const { ctx, machine, enqueue } = await setup()
  await putJobType(
    ctx,
    projectKey,
    agentType('work', { resume: { max: 1 } }, { retry: { max_attempts: 3, backoff_s: 0, on: ['no_outcome'] } }),
    // setup() stored `work` with another agent block; changing it needs an experiment or a human's reason (DR371).
    { noExperimentReason: 'test changes the block setup stored' },
  )
  const exec = await executor(machine.token)
  const first = await enqueue('no-result')
  const firstOffer = await exec.start()
  const sessionId = flag(firstOffer.job.args, '--session-id')
  await exec.finish(first.id)

  const second = await exec.start()
  assert.equal(flag(second.job.args, '--resume'), sessionId)
  assert.equal(second.job.args.includes('--session-id'), false)
  // The fake agent echoes the session it was given.
  assert.match(second.lines[0], new RegExp(`"session_id":"${sessionId}","resumed":true`))
  await exec.finish(second.run)
  const resumed = await runView(ctx, second.run)
  assert.equal(resumed.agent?.sessionId, sessionId)
  assert.equal(resumed.agent?.resumedFrom, first.id)
  const pinned = await t.admin
    .selectFrom('runs')
    .select('pinned_machine_id')
    .where('id', '=', second.run)
    .executeTakeFirst()
  assert.equal(pinned?.pinned_machine_id, machine.machineId)

  // resume.max reached: the third attempt is a new session.
  const third = await exec.start()
  assert.notEqual(flag(third.job.args, '--session-id'), sessionId)
  await exec.finish(third.run)
  assert.equal((await waitForRun(ctx, third.run, 0)).outcome.failureClass, 'no_outcome')
  exec.close()
})

// A session runtime: the executor drives the loop and writes AgentEvent lines (executor/crates/agent-session). Most
// session tests use a stand-in, so they read the shipped fixture whatever model it names; its credential comes from
// the vault as TEST_MODEL_KEY.
const testSession: SessionRuntimeProvider = {
  mode: 'session',
  manifest: {
    id: 'test-session',
    engine: AGENT_RUNTIME_ENGINE,
    version: '1.0.0',
    contract: AGENT_RUNTIME_CONTRACT,
    capabilities: [],
    secrets: [{ name: 'test-model-key', as: 'TEST_MODEL_KEY' }],
    tools: [],
  },
  credentialEnv: 'TEST_MODEL_KEY',
  checkAgent: () => null,
  model: (launch) => launch.model ?? 'test-model',
}
registerAgentRuntime(testSession)

// The lines the executor's session test writes with a scripted model and the real host tool executor: a shell call
// and a file read that ran in the checkout, a read outside it refused (DR155), then the final answer.
const SESSION_LINES = join(EXECUTOR, 'crates', 'agent-session', 'fixtures', 'session.jsonl')

function sessionType(key: string) {
  return {
    key,
    env: ['PATH'],
    timeout_s: 600,
    stall_s: 900,
    agent: {
      runtime: 'test-session',
      prompt: '{{input.prompt}}',
      tools: ['shell' as const, 'read_file' as const],
      max_turns: 5,
      result: { kind: 'text' as const },
    },
  } satisfies JobTypeFile
}

test("a session-mode run: the Offer carries the session, and the executor's event lines give result, usage and tools", async () => {
  const { ctx, agentCtx, machine } = await setup()
  await putJobType(ctx, projectKey, {
    ...sessionType('judge'),
    agent: { ...sessionType('judge').agent, max_budget_usd: 3 },
  })
  await setBudget(ctx, { projectKey, jobType: 'judge', usdPerDay: null, tokensPerDay: null, usdPerRun: 2 })
  // The model credential is a vault secret granted to the provider, as any runtime's (P4-T01).
  const credential = 'dr-model-canary-7d1e4b9a2c'
  const tenantWide = { project: null, environment: 'default' }
  await setSecret(ctx, vault, { name: 'test-model-key', scope: tenantWide, value: credential })
  await grantSecret(ctx, 'test-model-key', tenantWide, { provider: 'test-session' })
  const exec = await executor(machine.token)
  const queued = await enqueueRun(agentCtx, {
    projectKey,
    jobTypeKey: 'judge',
    cwd: 'C:\\work',
    input: { prompt: 'Build it and read the notes.' },
  })
  const offer = (await exec.next()) as unknown as Offer & { job: { agent_session?: Record<string, unknown> } }
  assert.equal(offer.run, queued.id)
  assert.deepEqual(
    offer.secret_env?.map(({ name, value }) => ({ name, value })),
    [{ name: 'TEST_MODEL_KEY', value: credential }],
  )
  assert.equal(offer.job.program, 'devrounds-executor')
  assert.deepEqual(offer.job.args, [])
  const dispatched = offer.job.agent_session?.session_id
  assert.deepEqual(offer.job.agent_session, {
    client: 'test-session',
    model: 'test-model',
    credential_env: 'TEST_MODEL_KEY',
    session_id: dispatched,
    prompt: 'Build it and read the notes.',
    tools: ['shell', 'read_file'],
    max_turns: 5,
    tool_timeout_s: 300,
    // The lower of the agent's max_budget_usd and the job type's usd_per_run: the executor's loop stops at it.
    max_budget_usd: 2,
  })

  const lines = (await readFile(SESSION_LINES, 'utf8')).split('\n').filter((line) => line.trim() !== '')
  // A session that printed its credential: the stored log gets the redaction marker, as for any run.
  await exec.ship(queued.id, [`a stray print is no event: ${credential}`, ...lines])
  await exec.finish(queued.id)

  const view = await runView(ctx, queued.id)
  assert.equal(view.state, 'finished')
  assert.deepEqual(view.agent, {
    // The session's own id, from its result event.
    sessionId: '6a1f3c2e-0d4b-4f8a-9e7c-5b2d1a0f9e8d',
    resumedFrom: null,
    usage: { source: 'result', tokensIn: 250, tokensOut: 30, cacheRead: 0, cacheWrite: 0, costUsd: 0.75 },
    result: { label: 'text', data: { text: 'Built; the notes say hello.' } },
  })
  const events = await t.admin
    .selectFrom('agent_events')
    .select(['kind', 'data'])
    .where('run_id', '=', queued.id)
    .orderBy('line_seq')
    .orderBy('position')
    .execute()
  assert.deepEqual(
    events.map((event) => event.kind),
    [
      'message',
      'message',
      'usage',
      ...['tool_call', 'tool_result', 'tool_call', 'tool_result', 'tool_call', 'tool_result'],
      'message',
      'usage',
      'result',
    ],
  )
  const refused = events.filter((event) => event.kind === 'tool_result').at(-1)?.data
  assert.deepEqual(refused, { call: 'call_3', status: 'error', name: 'read_file', duration_ms: 250 })
  const log = JSON.stringify(
    await readRunLog({ ...ctx, logsRoot: join(scratch, 'logs') }, queued.id, { maxBytes: 1 << 20 }),
  )
  assert.ok(!log.includes(credential), log)
  assert.ok(log.includes('a stray print is no event: [secret:test-model-key]'), log)
  exec.close()
})

test('an anthropic-api triage run: its vault key reaches only secret_env, its schema the session, its JSON answer the result', async () => {
  const { ctx, agentCtx, machine } = await setup()
  const schema = {
    type: 'object',
    properties: { class: { type: 'string', enum: ['flaky', 'regression', 'infra'] }, evidence: { type: 'string' } },
    required: ['class', 'evidence'],
    additionalProperties: false,
  }
  await putJobType(ctx, projectKey, {
    key: 'triage',
    env: ['PATH'],
    timeout_s: 600,
    agent: { runtime: 'anthropic-api', prompt: 'Triage this log: {{input.log}}', result: { kind: 'json', schema } },
  })
  const key = 'sk-ant-canary-5b0c1f9e3a'
  const tenantWide = { project: null, environment: 'default' }
  await setSecret(ctx, vault, { name: 'anthropic-api-key', scope: tenantWide, value: key })
  await grantSecret(ctx, 'anthropic-api-key', tenantWide, { provider: 'anthropic-api' })
  const exec = await executor(machine.token)
  const queued = await enqueueRun(agentCtx, {
    projectKey,
    jobTypeKey: 'triage',
    cwd: 'C:\\work',
    input: { log: 'FAIL src/a.test.ts: timeout after 5000 ms' },
  })
  const offer = (await exec.next()) as unknown as Offer & { job: { agent_session?: Record<string, unknown> } }
  assert.deepEqual(
    offer.secret_env?.map(({ name, value }) => ({ name, value })),
    [{ name: 'ANTHROPIC_API_KEY', value: key }],
  )
  const spec = offer.job.agent_session
  assert.deepEqual(spec, {
    client: 'anthropic-api',
    model: 'claude-opus-5-5',
    credential_env: 'ANTHROPIC_API_KEY',
    session_id: spec?.session_id,
    prompt: 'Triage this log: FAIL src/a.test.ts: timeout after 5000 ms',
    tools: [],
    max_turns: 50,
    tool_timeout_s: 300,
    result_schema: schema,
  })
  assert.ok(!JSON.stringify(offer.job).includes(key))

  const answer = { class: 'flaky', evidence: 'timeout after 5000 ms' }
  const event = (agent_event: Record<string, unknown>) => JSON.stringify({ agent_event })
  const usage = { tokensIn: 900, tokensOut: 120, cacheRead: 0, cacheWrite: 0 }
  await exec.ship(queued.id, [
    event({ kind: 'message', role: 'user', chars: 57 }),
    event({ kind: 'usage', message: 'msg_1', ...usage }),
    event({
      kind: 'result',
      outcome: 'success',
      sessionId: spec?.session_id,
      costUsd: 0.006,
      usage,
      text: JSON.stringify(answer),
      structured: null,
    }),
  ])
  await exec.finish(queued.id)

  const view = await runView(ctx, queued.id)
  assert.equal(view.state, 'finished')
  assert.deepEqual(view.agent?.usage, {
    source: 'result',
    tokensIn: 900,
    tokensOut: 120,
    cacheRead: 0,
    cacheWrite: 0,
    costUsd: 0.006,
  })
  assert.deepEqual(view.agent?.result, { label: 'json', data: { value: answer } })
  assert.ok(!JSON.stringify(view).includes(key))
  exec.close()
})

test('an executor without agent-session never gets a session run: it fails at the claim, class environment', async () => {
  const { ctx, agentCtx, machine } = await setup()
  await putJobType(ctx, projectKey, sessionType('judge'))
  const exec = await executor(
    machine.token,
    FEATURES.filter((feature) => feature !== 'agent-session'),
  )
  const queued = await enqueueRun(agentCtx, {
    projectKey,
    jobTypeKey: 'judge',
    cwd: 'C:\\work',
    input: { prompt: 'x' },
  })
  const view = await waitForRun(ctx, queued.id, 10)
  assert.equal(view.state, 'failed')
  assert.equal(view.outcome.failureClass, 'environment')
  assert.equal(view.outcome.failureSummary, NO_AGENT_SESSION_SUMMARY)
  exec.close()
})

// The shape of a Clickmax `/ship` job type (P4 design §2.C 22): hub client, `gh` reading GH_TOKEN from the vault. The
// token is a user login's (engines/credentials), stored with its end; dispatch hands it over while it lives and
// refuses the run once it has ended (DR320), before anything spawns.
test('a ship-shaped run gets only the hub (--strict-mcp-config) and GH_TOKEN from the login token; an ended token is DR320', async () => {
  const { ctx, agentCtx, machine } = await setup()
  await putJobType(
    ctx,
    projectKey,
    agentType(
      'ship',
      { result: { kind: 'reported', done: ['pr_opened'], park: ['aborted'] } },
      {
        secrets: [{ name: 'github-user', as: 'GH_TOKEN' }],
        hub: { families: ['linear', 'github', 'sentry', 'browser'], max_risk: 'write-internal' },
      },
    ),
  )
  const login = async (value: string, expiresAt: Date) =>
    withTenant(t.db, ctx.tenantId, (trx) =>
      storeManagedSecret(trx, vault, ctx.tenantId, {
        name: 'github-user',
        value,
        expiresAt,
        managedBy: 'github',
        memberId: ctx.actor.id,
      }),
    )
  const token = 'ghu_ship_login_token_5e1c'
  await login(token, new Date(Date.now() + 8 * 3600_000))
  await grantSecret(
    ctx,
    'github-user',
    { project: null, environment: 'default' },
    { jobType: { project: projectKey, key: 'ship' } },
  )

  const exec = await executor(machine.token)
  const ship = (tag: string) =>
    enqueueRun(agentCtx, { projectKey, jobTypeKey: 'ship', cwd: 'C:work', input: { prompt: `/ship ${tag} --auto` } })
  // No hub runs on the machine: the run fails at the claim, before any session, naming the fix (F-0018).
  const hubless = await waitForRun(ctx, (await ship('FLOWS-0')).id, 10)
  assert.equal(hubless.state, 'failed')
  assert.equal(hubless.outcome.failureClass, 'environment')
  assert.match(
    hubless.outcome.failureSummary ?? '',
    /^DR354 Machine build-01 has no running hub.*devrounds run start hub/,
  )
  await putJobType(ctx, projectKey, {
    key: 'hub',
    command: { program: 'devrounds-hub' },
    env: ['PATH'],
    hub: { serve: true },
  })
  const hub = await enqueueRun(ctx, { projectKey, jobTypeKey: 'hub', cwd: 'C:work' })
  const hubOffer = (await exec.next()) as unknown as Offer
  assert.equal(hubOffer.run, hub.id)
  await exec.ship(hub.id, [])
  const queued = await ship('FLOWS-1')
  // Only offered: the fake agent does not take the hub flags, and what is checked here is the Offer itself.
  const offer = (await exec.next()) as unknown as Offer
  await exec.ship(offer.run, [])
  assert.equal(offer.run, queued.id)
  const mcp = JSON.parse(flag(offer.job.args, '--mcp-config')) as { mcpServers: Record<string, { url: string }> }
  assert.deepEqual(Object.keys(mcp.mcpServers), ['devrounds'])
  assert.ok(offer.job.args.includes('--strict-mcp-config'))
  // The token reaches the run only through secret_env, never argv; the hub token rides along.
  assert.deepEqual(offer.secret_env?.map((e) => e.name).sort(), ['DEVROUNDS_HUB_TOKEN', 'GH_TOKEN'])
  assert.equal(offer.secret_env?.find((e) => e.name === 'GH_TOKEN')?.value, token)
  assert.doesNotMatch(JSON.stringify(offer.job), new RegExp(token))
  await reportResult(agentCtx, vault, projectKey, queued.id, { label: 'pr_opened', data: { tag: 'FLOWS-1', pr: 101 } })
  await exec.finish(queued.id)
  assert.equal((await runView(ctx, queued.id)).state, 'finished')

  // The login lapsed (refresh token revoked): the run fails at the claim, class environment, naming the fix.
  await login('ghu_ship_login_token_dead', new Date(Date.now() - 60_000))
  const refused = await ship('FLOWS-2')
  const view = await waitForRun(ctx, refused.id, 10)
  assert.equal(view.state, 'failed')
  assert.equal(view.outcome.failureClass, 'environment')
  assert.match(view.outcome.failureSummary ?? '', /^DR320 Secret github-user expired at /)
  exec.close()
})
