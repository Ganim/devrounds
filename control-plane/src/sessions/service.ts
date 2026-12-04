import { sql } from 'kysely'
import type { RunState, SessionMode, SessionState, TaskState } from '../db/schema.ts'
import type { AgentDef } from '../engines/agent-runtime/contract.ts'
import { promptInputs } from '../engines/agent-runtime/prompt.ts'
import type { RunCaller } from '../engines/hub/tokens.ts'
import { findAgentRuntime } from '../engines/registry.ts'
import { fail } from '../errors/error.ts'
import type { Sessions } from '../executor/gateway.ts'
import type { JobTypeTerminal } from '../job-types/file.ts'
import { type EnqueueInput, enqueueRun } from '../jobs/enqueue.ts'
import { queueRetry } from '../jobs/outcome.ts'
import { type Ctx, findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { runEvents, stopRun } from '../runs/dispatch.ts'
import { TERMINAL } from '../runs/states.ts'
import { isUuid } from '../runs/view.ts'
import { notifyScheduler } from '../scheduler/notify.ts'
import { runRedactor } from '../secrets/service.ts'
import type { Vault } from '../secrets/vault.ts'
import type { AskedQuestion, QuestionAnswersInput, StoredQuestion } from './questions.ts'
import { contextPercent, type OpenCommand, type SessionCommand, type Subagent, type Telemetry } from './telemetry.ts'
import { recordTurn } from './turns.ts'

// Terminal sessions (P4-T08, the cx-env model): an agent CLI running interactively in a run's pseudo console. A
// session is one job of a job type with a `terminal` block (job-types/file.ts); migrations/0042_sessions.ts has the
// tables. The agent reports through its hooks (`devrounds session hook`, report() here) with its run's hub token;
// members watch and type through the terminal relay (executor/terminals.ts, api/session-routes.ts).
//
// Who may do what: any member of the tenant opens, lists and watches sessions. Instructions, answers, terminal input
// and closing need a human member or the parent session's live run (DR456): an agent member's token, or a session
// steering itself or a sibling, is refused, so an agent cannot widen its own instructions. A session's own run only
// reports, and opens child sessions within its job type's `terminal.children`.

/**
 * Who calls: `run` is set for a run calling with its own hub token (engines/hub/tokens.ts resolveRunToken), whose
 * `ctx` then acts as an agent whoever created the run (runCtx), so no human-only check passes; null for a member.
 */
export type SessionCaller = { ctx: Ctx; run: RunCaller | null }

export type SessionView = {
  id: string
  mode: SessionMode
  // working, waiting_input or question as the agent last reported; parked; ended (closed, or its run ended); stalled
  // (viewState): working, but its agent has run no hook since its run started FIRST_HOOK_S ago.
  state: SessionState | 'stalled'
  stateAt: Date
  lastReport: unknown
  jobType: string
  // The job's working directory on its machine, and the task it was opened for.
  cwd: string
  task: string | null
  // The task's title and state, and how many of its criteria are checked: the card's description, stage and progress
  // (cx-env `cardOf`). Null without a task; progress is null for a task without criteria too.
  taskTitle: string | null
  taskState: TaskState | null
  progress: { done: number; total: number } | null
  // What the session's runs spent, summed over its runs; null while none reported usage. An interactive runtime
  // reports usage only when its run ends, so a live session usually shows none yet.
  costUsd: number | null
  tokens: number | null
  run: { id: string; state: RunState; machine: string | null }
  parent: string | null
  // Instructions not delivered yet.
  pending: number
  // What the agent's hooks last read on its machine (sessions/telemetry.ts); null before a runtime that reports them
  // ran a hook. model is the one its last reply ran on, so a `/model` switch shows after the next reply.
  model: string | null
  context: { tokens: number; window: number; percent: number } | null
  // Its subagents: running now, of those how many in the background, and all it started in the transcript's tail.
  subagents: { running: number; background: number; total: number }
  // The AskUserQuestion dialog the agent waits on (sessions/questions.ts), for the panel's question card; answered
  // once a member sent the answers and the agent has not taken them yet.
  question: { id: string; questions: AskedQuestion[]; answered: boolean } | null
  // The slash command running in the terminal (a dialog such as /mcp while it stays open); null for none.
  openCommand: OpenCommand | null
  // The conversation's last exchange, from its stored turns (sessions/turns.ts): the card's preview, as cx-env's
  // terminalPreview shows `você: <prompt>` over the answer. answer is null while the last prompt has none yet; both
  // are cut (PREVIEW_PROMPT, PREVIEW_ANSWER), as the card shows one line of the prompt and the answer's end.
  lastExchange: { prompt: string | null; answer: string | null }
  createdAt: Date
  endedAt: Date | null
}

export type OpenInput = Omit<EnqueueInput, 'projectKey' | 'cacheKey' | 'env'> & { mode: SessionMode }

const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'

/** The tenant context run `caller` acts in: as an agent, whoever created it. */
export function runCtx(db: Ctx['db'], caller: RunCaller): Ctx {
  return { db, tenantId: caller.tenantId, actor: { id: caller.memberId, kind: 'agent' } }
}

/** The prompt's head the list carries: the card shows a single line of it. */
const PREVIEW_PROMPT = 400
/** The answer's tail the list carries: the card shows its end, under a fade. */
const PREVIEW_ANSWER = 3000

type TurnTip = { seq: number; body: string; length: number }

// The newest turn of `role` in session `s`, cut to `keep` characters (the prompt's head, the answer's tail), in the
// one list query: a correlated subquery per session on session_turns' (tenant_id, session_id, seq) index, no N+1.
function lastTurn(role: 'user' | 'assistant', keep: number) {
  const cut = role === 'user' ? sql`left(q.body, ${keep})` : sql`right(q.body, ${keep})`
  return sql<TurnTip | null>`(select json_build_object('seq', q.seq, 'body', ${cut}, 'length', length(q.body))
    from session_turns q where q.tenant_id = s.tenant_id and q.session_id = s.id and q.role = ${role}
    order by q.seq desc limit 1)`
}

// An answer cut at its head starts mid-paragraph (maybe inside a code fence): from its first blank line on, whole
// paragraphs render, and the card shows the end anyway.
function answerTail(tip: TurnTip): string {
  if (tip.length <= tip.body.length) return tip.body
  const blank = tip.body.indexOf('\n\n')
  return blank >= 0 ? tip.body.slice(blank + 2) : tip.body
}

function exchangeOf(prompt: TurnTip | null, answer: TurnTip | null): SessionView['lastExchange'] {
  return {
    prompt: prompt?.body ?? null,
    answer: answer !== null && (prompt === null || answer.seq > prompt.seq) ? answerTail(answer) : null,
  }
}

function sessionRows(trx: Trx) {
  return trx
    .selectFrom('sessions as s')
    .innerJoin('runs as r', 'r.id', 's.run_id')
    .innerJoin('job_types as t', 't.id', 'r.job_type_id')
    .innerJoin('jobs as j', 'j.id', 's.job_id')
    .leftJoin('tasks as k', 'k.id', 'j.task_id')
    .leftJoin('machines as m', 'm.id', 'r.machine_id')
    .select((eb) => [
      's.id',
      's.mode',
      's.state',
      's.state_at',
      's.last_report',
      // Without the commands, which only the detail shows: a list of sessions should not carry hundreds of them each.
      sql<Telemetry | null>`s.telemetry - 'commands'`.as('telemetry'),
      's.parent_session_id',
      's.created_at',
      's.ended_at',
      's.project_id',
      's.job_id',
      's.run_id',
      'r.state as run_state',
      'r.started_at as run_started_at',
      'r.machine_id',
      'm.name as machine',
      't.key as job_type',
      't.terminal',
      'j.cwd',
      'j.task_id',
      'k.key as task',
      'k.title as task_title',
      'k.state as task_state',
      eb
        .selectFrom('criteria as c')
        .select(eb.fn.countAll<string>().as('n'))
        .whereRef('c.task_id', '=', 'j.task_id')
        .as('criteria_total'),
      eb
        .selectFrom('criteria as c')
        .select(eb.fn.countAll<string>().as('n'))
        .whereRef('c.task_id', '=', 'j.task_id')
        .where('c.checked_at', 'is not', null)
        .as('criteria_done'),
      eb
        .selectFrom('runs as u')
        .select((u) => u.fn.sum<string | null>('u.cost_usd').as('n'))
        .whereRef('u.job_id', '=', 's.job_id')
        .as('cost_usd'),
      eb
        .selectFrom('runs as u')
        .select(sql<string | null>`sum(u.tokens_in + u.tokens_out)`.as('n'))
        .whereRef('u.job_id', '=', 's.job_id')
        .as('tokens'),
      eb
        .selectFrom('session_instructions as i')
        .select(eb.fn.countAll<string>().as('n'))
        .whereRef('i.session_id', '=', 's.id')
        .where('i.delivered_at', 'is', null)
        .as('pending'),
      lastTurn('user', PREVIEW_PROMPT).as('last_prompt'),
      lastTurn('assistant', PREVIEW_ANSWER).as('last_answer'),
    ])
}

export type SessionRow = Awaited<ReturnType<ReturnType<typeof sessionRows>['executeTakeFirstOrThrow']>>

// A session whose run ended without a park or a close (the agent exited, the run failed or was stopped) has ended.
function effectiveState(row: SessionRow): SessionState {
  if (row.state === 'parked' || row.state === 'ended') return row.state
  return TERMINAL.includes(row.run_state) ? 'ended' : row.state
}

/**
 * Seconds a running session's agent has to run its first hook before the session shows `stalled`. The first one
 * comes once the runtime is up, in seconds; a session without one is stuck on something the runtime asks in its
 * terminal before it starts its hooks (a provider makes its runtime start unattended, but cannot foresee every
 * question), which nobody in a hidden console answers.
 */
export const FIRST_HOOK_S = 120

// A working session whose agent has run no hook since its run started FIRST_HOOK_S ago shows `stalled` instead of
// working, until a hook comes. Only shown: the state stays working, so instructions still queue for it.
function viewState(row: SessionRow): SessionView['state'] {
  const state = effectiveState(row)
  if (state !== 'working' || row.run_state !== 'running' || row.run_started_at === null) return state
  const started = row.run_started_at.getTime()
  if (Date.now() - started < FIRST_HOOK_S * 1000) return state
  const at = (row.last_report as { at?: unknown } | null)?.at
  const reported = typeof at === 'string' ? Date.parse(at) : Number.NaN
  return reported >= started ? state : 'stalled'
}

const numberOrNull = (value: string | null | undefined): number | null =>
  value === null || value === undefined ? null : Number(value)

function subagentCounts(list: Subagent[]): SessionView['subagents'] {
  const running = list.filter((agent) => agent.status === 'running')
  return { running: running.length, background: running.filter((a) => a.background).length, total: list.length }
}

// The dialog open in the terminal, only while its run is live: an agent that exited mid-dialog left its last reading.
function openCommandOf(row: SessionRow): OpenCommand | null {
  const state = effectiveState(row)
  return state === 'ended' || state === 'parked' ? null : (row.telemetry?.openCommand ?? null)
}

function viewOf(row: SessionRow): SessionView {
  return {
    id: row.id,
    mode: row.mode,
    state: viewState(row),
    stateAt: row.state_at,
    lastReport: row.last_report,
    jobType: row.job_type,
    cwd: row.cwd,
    task: row.task,
    taskTitle: row.task_title,
    taskState: row.task_state,
    progress:
      row.task === null || Number(row.criteria_total ?? 0) === 0
        ? null
        : { done: Number(row.criteria_done ?? 0), total: Number(row.criteria_total) },
    costUsd: numberOrNull(row.cost_usd),
    tokens: numberOrNull(row.tokens),
    run: { id: row.run_id, state: row.run_state, machine: row.machine },
    parent: row.parent_session_id,
    pending: Number(row.pending ?? 0),
    model: row.telemetry?.model ?? null,
    context: row.telemetry?.context
      ? { ...row.telemetry.context, percent: contextPercent(row.telemetry.context) ?? 0 }
      : null,
    subagents: subagentCounts(row.telemetry?.subagents ?? []),
    question: questionOf(row.telemetry),
    openCommand: openCommandOf(row),
    lastExchange: exchangeOf(row.last_prompt, row.last_answer),
    createdAt: row.created_at,
    endedAt: row.ended_at,
  }
}

function storedQuestion(telemetry: Telemetry | null): StoredQuestion | null {
  return (telemetry as { question?: StoredQuestion } | null)?.question ?? null
}

function questionOf(telemetry: Telemetry | null): SessionView['question'] {
  const question = storedQuestion(telemetry)
  return question ? { id: question.id, questions: question.questions, answered: question.answers !== null } : null
}

export async function findSession(trx: Trx, projectId: string, id: string, lock = false): Promise<SessionRow> {
  if (!isUuid(id)) fail('DR201', { kind: 'session', key: id })
  if (lock) await trx.selectFrom('sessions').select('id').where('id', '=', id).forNoKeyUpdate().execute()
  const row = await sessionRows(trx).where('s.id', '=', id).where('s.project_id', '=', projectId).executeTakeFirst()
  return row ?? fail('DR201', { kind: 'session', key: id })
}

/** The session run `runId` is the current run of; DR201 for a run that is none. */
async function sessionOfRun(trx: Trx, runId: string): Promise<SessionRow> {
  const row = await sessionRows(trx).where('s.run_id', '=', runId).executeTakeFirst()
  return row ?? fail('DR201', { kind: 'session', key: runId })
}

/**
 * DR456 unless `caller` may steer session `row`: a human member, or the live current run of its parent session.
 * `action` names what was refused.
 */
export async function requireSteer(trx: Trx, caller: SessionCaller, row: SessionRow, action: string): Promise<void> {
  if (caller.run === null) {
    if (caller.ctx.actor.kind !== 'human') fail('DR456', { action })
    return
  }
  if (row.parent_session_id === null) fail('DR456', { action })
  const parent = await trx
    .selectFrom('sessions')
    .select('run_id')
    .where('id', '=', row.parent_session_id)
    .executeTakeFirstOrThrow()
  if (parent.run_id !== caller.run.runId) fail('DR456', { action })
}

/** Whether `caller` may type into session `id`'s terminal (api/session-routes.ts); never throws for a refusal. */
export async function canSteer(caller: SessionCaller, projectKey: string, id: string) {
  return run(caller.ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await findSession(trx, project.id, id)
    const allowed = await requireSteer(trx, caller, row, 'type into').then(
      () => true,
      () => false,
    )
    return { session: viewOf(row), allowed, machineId: row.machine_id, terminal: row.terminal as JobTypeTerminal }
  })
}

/**
 * Opens a terminal session: queues the job's first run and the session around it. A run caller opens a child of its
 * own session, within the parent job type's `terminal.children` (DR317); a member opens a top-level one.
 */
export async function openSession(caller: SessionCaller, projectKey: string, input: OpenInput) {
  const { ctx } = caller
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    let parent: SessionRow | null = null
    if (caller.run !== null) {
      parent = await sessionOfRun(trx, caller.run.runId)
      if (parent.project_id !== project.id) fail('DR201', { kind: 'session', key: caller.run.runId })
      // Locked so two children opened at once cannot both pass the count.
      await trx.selectFrom('sessions').select('id').where('id', '=', parent.id).forNoKeyUpdate().execute()
      const limits = (parent.terminal as JobTypeTerminal).children
      if (!limits.job_types.includes(input.jobTypeKey)) {
        fail('DR317', {
          session: parent.id,
          reason: `job type ${input.jobTypeKey} is not in terminal.children.job_types`,
        })
      }
      const open = await trx
        .selectFrom('sessions')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('parent_session_id', '=', parent.id)
        .where('state', '!=', 'ended')
        .executeTakeFirstOrThrow()
      if (Number(open.n) >= limits.max) {
        fail('DR317', { session: parent.id, reason: `it has ${open.n} open of at most ${limits.max}` })
      }
    }
    const type = await trx
      .selectFrom('job_types')
      .select('terminal')
      .where('project_id', '=', project.id)
      .where('key', '=', input.jobTypeKey)
      .executeTakeFirst()
    if (type && type.terminal === null) {
      fail('DR101', { path: '/jobType', reason: `job type ${input.jobTypeKey} has no terminal block` })
    }
    const { mode, ...job } = input
    const first = await enqueueRun({ ...ctx, trx }, { ...job, projectKey })
    const { job_id } = await trx
      .selectFrom('runs')
      .select('job_id')
      .where('id', '=', first.id)
      .executeTakeFirstOrThrow()
    const { id } = await trx
      .insertInto('sessions')
      .values({
        tenant_id: ctx.tenantId,
        project_id: project.id,
        job_id,
        run_id: first.id,
        parent_session_id: parent?.id ?? null,
        created_by: ctx.actor.id,
        mode,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return viewOf(await findSession(trx, project.id, id))
  })
}

/** The project's sessions, newest first; `task` keeps those opened on that task (the task panel's sessions). */
export function listSessions(ctx: TenantCtx, projectKey: string, opts: { parent?: string; task?: string } = {}) {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    let query = sessionRows(trx).where('s.project_id', '=', project.id)
    if (opts.parent !== undefined) {
      if (!isUuid(opts.parent)) fail('DR201', { kind: 'session', key: opts.parent })
      query = query.where('s.parent_session_id', '=', opts.parent)
    }
    if (opts.task !== undefined) query = query.where('k.key', '=', opts.task)
    const rows = await query.orderBy('s.created_at', 'desc').limit(200).execute()
    return { sessions: rows.map(viewOf) }
  })
}

export function getSession(ctx: TenantCtx, projectKey: string, id: string) {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await findSession(trx, project.id, id)
    const instructions = await trx
      .selectFrom('session_instructions')
      .select(['id', 'kind', 'body', 'created_by', 'by_run_id', 'created_at', 'delivered_at', 'delivered_via'])
      .where('session_id', '=', id)
      .orderBy('created_at', 'desc')
      .limit(50)
      .execute()
    const attaches = await trx
      .selectFrom('session_attaches')
      .select(['member_id', 'by_run_id', 'can_write', 'started_at', 'ended_at', 'input_bytes', 'input_frames'])
      .where('session_id', '=', id)
      .orderBy('started_at', 'desc')
      .limit(50)
      .execute()
    // The PR of the session's task (cx-env's panel shows the PR of the terminal's branch): the one with the newest
    // event, as the webhook intake linked it to the task (engines/webhooks).
    const pullRequest =
      row.task_id === null
        ? null
        : ((await trx
            .selectFrom('pull_requests')
            .select(['id', 'repo', 'number', 'title', 'state', 'draft', 'ci', 'review'])
            .where('task_id', '=', row.task_id)
            .orderBy('last_event_at', 'desc')
            .limit(1)
            .executeTakeFirst()) ?? null)
    const commands = await trx
      .selectFrom('sessions')
      .select(sql<SessionCommand[] | null>`telemetry->'commands'`.as('commands'))
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    return {
      ...viewOf(row),
      instructions,
      attaches,
      pullRequest,
      // Each subagent (the panel's Subtarefas), the newest last.
      subagentList: row.telemetry?.subagents ?? [],
      // The slash commands the checkout, the user and the plugins add, read at the agent's start; the runtime's own
      // are the job type's (sessionJobTypes commands).
      slashCommands: commands.commands ?? [],
    }
  })
}

export type SessionDetail = Awaited<ReturnType<typeof getSession>>

// Resumes parked session `row` in a new run of its job, which continues the agent's session (engines/agent-runtime
// resumeOf) on the same machine, starting with the oldest waiting instruction (sessions/launch.ts).
async function resumeRow(trx: Trx, tenantId: string, row: SessionRow): Promise<string> {
  const runId = await queueRetry(trx, tenantId, row.job_id)
  await trx
    .updateTable('sessions')
    // ended_at clears in the same statement: sessions_check ties it to state 'ended', so a closed session reopened
    // (reopenSession) would break it between two updates.
    .set({ run_id: runId, state: 'working', state_at: sql<Date>`now()`, ended_at: null })
    .where('id', '=', row.id)
    .execute()
  await notifyScheduler(trx, tenantId)
  return runId
}

type Delivery = { instruction: string; runId: string; machineId: string; text: string; size: JobTypeTerminal }

// A prompt is pasted (bracketed, so its newlines do not submit it early), an answer typed as keys; Enter sends either.
function deliveryOf(
  row: SessionRow,
  machineId: string,
  next: { id: string; kind: 'prompt' | 'answer'; body: string },
): Delivery {
  const text = next.kind === 'prompt' ? `${PASTE_START}${next.body}${PASTE_END}\r` : `${next.body}\r`
  return { instruction: next.id, runId: row.run_id, machineId, text, size: row.terminal as JobTypeTerminal }
}

/**
 * Whether instruction `body` is one of the runtime's slash commands (`/model x`, `/compact`). The runtime runs a
 * command only from its input box between turns (the cx-env panel held them for an idle session, src/ui/terminals.ts
 * releaseHeldNow): handed to the Stop hook it would reach the model as plain text, so a command waits until the agent
 * is idle and is typed into its terminal (report()).
 */
export const isCommand = (body: string): boolean => /^\/[a-z]/i.test(body)

/**
 * Queues an instruction (a prompt) or an answer (to the agent's question) for session `id`. A parked session
 * resumes with it. An agent waiting for input gets it typed into its terminal at once; a working one gets it from its
 * Stop hook when the turn ends (report()).
 */
export async function instruct(
  caller: SessionCaller,
  gateway: Sessions,
  vault: Vault,
  projectKey: string,
  id: string,
  input: { kind: 'prompt' | 'answer'; body: string },
) {
  const { ctx } = caller
  const body = input.body.trim()
  if (body === '') fail('DR101', { path: '/body', reason: 'must not be empty' })
  let delivery: Delivery | null = null
  const view = await run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await findSession(trx, project.id, id, true)
    await requireSteer(trx, caller, row, input.kind === 'answer' ? 'answer' : 'instruct')
    const state = effectiveState(row)
    if (state === 'ended') fail('DR316', { session: id, state })
    const { id: instruction } = await trx
      .insertInto('session_instructions')
      .values({
        tenant_id: ctx.tenantId,
        session_id: id,
        kind: input.kind,
        body,
        created_by: ctx.actor.id,
        by_run_id: caller.run?.runId ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    if (state === 'parked') await resumeRow(trx, ctx.tenantId, row)
    // An answer goes to the question in front of the agent; a prompt to an idle agent is the oldest one waiting, so a
    // prompt whose typing found the machine offline is not overtaken.
    // A dialog open in the terminal (/mcp) holds the prompt: it is typed when the dialog closes (report()).
    const answering = input.kind === 'answer' && state === 'question'
    const idle = input.kind === 'prompt' && state === 'waiting_input' && !row.telemetry?.openCommand
    if ((answering || idle) && row.machine_id !== null) {
      const next = answering
        ? { id: instruction, kind: input.kind, body }
        : await trx
            .selectFrom('session_instructions')
            .select(['id', 'kind', 'body'])
            .where('session_id', '=', id)
            .where('delivered_at', 'is', null)
            .orderBy('created_at')
            .limit(1)
            .executeTakeFirstOrThrow()
      delivery = deliveryOf(row, row.machine_id, next)
    }
    return viewOf(await findSession(trx, project.id, id))
  })
  if (delivery) await typeInstruction(ctx, gateway, vault, delivery)
  return view
}

// Typed after the instruction committed, claimed first so the Stop hook cannot hand it out too; released again when
// the machine is not connected, for the Stop hook or a later instruction to deliver.
// `taken` when the Stop hook or another typing claimed it first; `offline` when the machine was not connected.
async function typeInstruction(
  ctx: Ctx,
  gateway: Sessions,
  vault: Vault,
  d: Delivery,
): Promise<'typed' | 'taken' | 'offline'> {
  const claimed = await run(ctx, (trx) => claim(trx, d.instruction, 'typed'))
  if (!claimed) return 'taken'
  const redact = await runRedactor(ctx, vault, d.runId)
  const size = { cols: d.size.cols, rows: d.size.rows }
  if (gateway.terminals.type(d.machineId, d.runId, size, redact, Buffer.from(d.text, 'utf8'))) return 'typed'
  await run(ctx, (trx) =>
    trx
      .updateTable('session_instructions')
      .set({ delivered_at: null, delivered_via: null })
      .where('id', '=', d.instruction)
      .execute(),
  )
  return 'offline'
}

async function claim(trx: Trx, instruction: string, via: 'hook' | 'typed'): Promise<string | null> {
  const row = await trx
    .updateTable('session_instructions')
    .set({ delivered_at: sql<Date>`now()`, delivered_via: via })
    .where('id', '=', instruction)
    .where('delivered_at', 'is', null)
    .returning('body')
    .executeTakeFirst()
  return row?.body ?? null
}

// start (SessionStart) only reports that the agent is up; the state stays what it was. subagent (SubagentStop) only
// brings telemetry: the main agent goes on working, and its last report stays.
// ask (PreToolUse on AskUserQuestion) records the questions and makes the state question; asked (its PostToolUse), a
// prompt, a stop or a start clear them: the dialog is over either way. command comes from the session mod
// (control-plane/mods/session), not a hook: the slash command open in the terminal (telemetry.openCommand), or none.
export type HookEvent = 'start' | 'prompt' | 'notification' | 'stop' | 'subagent' | 'ask' | 'asked' | 'command'

const CLEARS_QUESTION: HookEvent[] = ['asked', 'prompt', 'stop', 'start']

// The runtime's notification types (hook input `notification_type`): a permission prompt is a question to answer, an
// idle prompt an agent waiting for its next instruction.
const NOTIFICATION_STATES: Record<string, SessionState> = {
  permission_prompt: 'question',
  elicitation_dialog: 'question',
  idle_prompt: 'waiting_input',
}

const MAX_REPORT_TEXT = 500

/**
 * One hook of the agent of run `caller.runId` (`devrounds session hook <event>`): records the session's state and
 * report, and at Stop hands out the oldest waiting instruction as the hook's `block` reason, which makes the agent
 * go on with it instead of waiting. The report keeps the hook's message, cut, never the transcript.
 *
 * A slash command (isCommand) is never handed to the hook: at Stop it leaves the agent waiting, and the idle
 * notification that follows types the oldest waiting instruction into the terminal, as instruct() does for an agent
 * already idle. Typing at Stop itself would land inside the turn that is ending.
 */
export async function report(
  db: Ctx['db'],
  gateway: Sessions,
  vault: Vault,
  caller: RunCaller,
  event: HookEvent,
  input: {
    message?: string
    notificationType?: string
    source?: string
    telemetry?: Telemetry
    turn?: string
    question?: { id: string; questions: AskedQuestion[] }
  },
): Promise<{ state: SessionState; instruction: string | null }> {
  const ctx = runCtx(db, caller)
  let delivery: Delivery | null = null
  const answer = await run(ctx, async (trx) => {
    const row = await sessionOfRun(trx, caller.runId)
    await trx.selectFrom('sessions').select('id').where('id', '=', row.id).forNoKeyUpdate().execute()
    if (row.state === 'ended' || row.state === 'parked') fail('DR316', { session: row.id, state: row.state })
    const next = await trx
      .selectFrom('session_instructions')
      .select(['id', 'kind', 'body'])
      .where('session_id', '=', row.id)
      .where('delivered_at', 'is', null)
      .orderBy('created_at')
      .limit(1)
      .executeTakeFirst()
    let instruction: string | null = null
    let state: SessionState = row.state
    // The dialog open in the terminal after this report. A start, prompt or stop means none is (the dialog takes the
    // input box), so a reading a mod never cleared (it crashed mid-dialog) does not hold the queue forever.
    const wasOpen = row.telemetry?.openCommand ?? null
    const endsDialog = event === 'start' || event === 'prompt' || event === 'stop'
    const dialog = event === 'command' ? (input.telemetry?.openCommand ?? null) : endsDialog ? null : wasOpen
    const telemetry = endsDialog && wasOpen !== null ? { ...input.telemetry, openCommand: null } : input.telemetry
    if (event === 'command' && dialog === null && state === 'waiting_input' && next && row.machine_id !== null) {
      // The dialog closed: what waited behind it is typed now, as for an agent that just went idle.
      delivery = deliveryOf(row, row.machine_id, next)
    }
    if (event === 'prompt' || event === 'asked') state = 'working'
    if (event === 'ask') state = 'question'
    // A started, resumed or cleared agent sits at its input box (a launch's first prompt comes right after as its own
    // prompt event), so what the panel queued for a new terminal is typed now: no Stop would ever hand it out. A
    // compact starts mid-turn.
    if (event === 'start' && input.source !== 'compact') {
      state = 'waiting_input'
      if (next && row.machine_id !== null) delivery = deliveryOf(row, row.machine_id, next)
    }
    if (event === 'notification') {
      state = NOTIFICATION_STATES[input.notificationType ?? ''] ?? row.state
      if (state === 'waiting_input' && dialog === null && next && row.machine_id !== null) {
        delivery = deliveryOf(row, row.machine_id, next)
      }
    }
    // The conversation (sessions/turns.ts): the prompt the person typed at prompt, the agent's answer at stop. An
    // instruction the Stop hook hands out never passes UserPromptSubmit, so it is recorded here, after the answer.
    if (input.turn && (event === 'prompt' || event === 'stop')) {
      await recordTurn(trx, ctx.tenantId, row.id, event === 'prompt' ? 'user' : 'assistant', input.turn)
    }
    if (event === 'stop') {
      instruction = next && !isCommand(next.body) ? await claim(trx, next.id, 'hook') : null
      if (instruction !== null) await recordTurn(trx, ctx.tenantId, row.id, 'user', instruction)
      state = instruction === null ? 'waiting_input' : 'working'
    }
    const message = input.message?.slice(0, MAX_REPORT_TEXT)
    const question: StoredQuestion | null =
      event === 'ask' && input.question ? { ...input.question, askedAt: new Date().toISOString(), answers: null } : null
    // A field the hook left out keeps its last reading (the commands come only at the start).
    const merged = { ...(telemetry ?? {}), ...(question ? { question } : {}) }
    const clears = CLEARS_QUESTION.includes(event)
    const base = clears ? sql`(coalesce(telemetry, '{}'::jsonb) - 'question')` : sql`coalesce(telemetry, '{}'::jsonb)`
    await trx
      .updateTable('sessions')
      .set({
        state,
        ...(event === 'subagent' || event === 'command'
          ? {}
          : {
              last_report: JSON.stringify({ event, ...(message ? { message } : {}), at: new Date().toISOString() }),
            }),
        ...(state === row.state ? {} : { state_at: sql<Date>`now()` }),
        ...(Object.keys(merged).length > 0 || clears
          ? { telemetry: sql<string>`${base} || ${JSON.stringify(merged)}::jsonb` }
          : {}),
      })
      .where('id', '=', row.id)
      .execute()
    return { state, instruction }
  })
  if (delivery) await typeInstruction(ctx, gateway, vault, delivery)
  return answer
}

/**
 * A member answers the AskUserQuestion dialog session `id` waits on (the panel's question card, cx-env questionCard):
 * the answers wait in the session until the agent's `ask` hook reads them (pendingAnswers). One answer per question,
 * keyed by the question's text. DR364 when the dialog is not the one the card showed, or was answered already.
 */
export async function answerQuestion(
  caller: SessionCaller,
  projectKey: string,
  id: string,
  input: { questionId: string; answers: QuestionAnswersInput },
) {
  const { ctx } = caller
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await findSession(trx, project.id, id, true)
    await requireSteer(trx, caller, row, 'answer')
    if (row.state === 'ended') fail('DR316', { session: id, state: row.state })
    const question = storedQuestion(row.telemetry)
    if (question === null || question.id !== input.questionId) {
      fail('DR364', { session: id, reason: 'the agent is not asking it any more' })
    }
    if (question.answers !== null) fail('DR364', { session: id, reason: 'it was answered already' })
    const missing = question.questions.find((q) => (input.answers[q.question] ?? '').trim() === '')
    if (missing) fail('DR101', { path: '/answers', reason: `no answer to "${missing.question.slice(0, 80)}"` })
    const answers = Object.fromEntries(question.questions.map((q) => [q.question, input.answers[q.question].trim()]))
    await trx
      .updateTable('sessions')
      .set({ telemetry: sql<string>`jsonb_set(telemetry, '{question,answers}', ${JSON.stringify(answers)}::jsonb)` })
      .where('id', '=', id)
      .execute()
    return viewOf(await findSession(trx, project.id, id))
  })
}

/**
 * What the agent's `ask` hook polls for (run caller): the answers to dialog `questionId` once a member sent them; gone
 * when the session no longer waits on it (a later hook cleared it, or it ended), so the hook stops waiting and the
 * agent shows its own dialog.
 */
export function pendingAnswers(db: Ctx['db'], caller: RunCaller, questionId: string) {
  return run(runCtx(db, caller), async (trx) => {
    const row = await sessionOfRun(trx, caller.runId)
    const question = storedQuestion(row.telemetry)
    if (row.state === 'ended' || question === null || question.id !== questionId) {
      return { gone: true, answers: null }
    }
    return { gone: false, answers: question.answers }
  })
}

/**
 * The terminal job types of project `projectKey`, for the launch dialog and a session's composer: the model a new
 * session starts on (the agent block's, null: the runtime's default), and what its runtime offers besides plain text
 * (engines/agent-runtime/contract.ts TerminalCatalog; empty for a runtime without one).
 */
export function sessionJobTypes(ctx: TenantCtx, projectKey: string) {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await trx
      .selectFrom('job_types')
      .select(['key', 'agent'])
      .where('project_id', '=', project.id)
      .where('terminal', 'is not', null)
      .orderBy('key')
      .execute()
    const jobTypes = rows.map((row) => {
      const agent = row.agent as AgentDef | null
      const runtime = agent ? findAgentRuntime(agent.runtime) : undefined
      const catalog = runtime?.mode === 'cli' ? runtime.terminalCatalog : undefined
      return {
        key: row.key,
        runtime: agent?.runtime ?? null,
        model: agent?.model ?? null,
        // The launch dialog asks for these; without them enqueue refuses the session (DR101 at /input).
        inputs: agent ? promptInputs(agent.prompt) : [],
        commands: catalog?.commands ?? [],
        models: catalog?.models ?? [],
        modelCommand: catalog?.modelCommand ?? null,
      }
    })
    return { jobTypes }
  })
}

export type SessionJobType = Awaited<ReturnType<typeof sessionJobTypes>>['jobTypes'][number]

/** Ends session `id`: its run is stopped if live. Closing steers it, so it needs a human or the parent run. */
export async function closeSession(caller: SessionCaller, gateway: Sessions, projectKey: string, id: string) {
  const { ctx } = caller
  const { live, runId } = await run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await findSession(trx, project.id, id, true)
    await requireSteer(trx, caller, row, 'close')
    if (row.state === 'ended') fail('DR316', { session: id, state: row.state })
    await trx
      .updateTable('sessions')
      .set({ state: 'ended', state_at: sql<Date>`now()`, ended_at: sql<Date>`now()` })
      .where('id', '=', id)
      .execute()
    return { live: !TERMINAL.includes(row.run_state), runId: row.run_id }
  })
  if (live) await stopRun(ctx, gateway, runId, projectKey)
  return getSession(ctx, projectKey, id)
}

/** Resumes parked session `id` without an instruction; the agent comes back where it stopped. */
export async function resumeSession(caller: SessionCaller, projectKey: string, id: string) {
  const { ctx } = caller
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await findSession(trx, project.id, id, true)
    await requireSteer(trx, caller, row, 'resume')
    if (row.state !== 'parked') fail('DR316', { session: id, state: effectiveState(row) })
    // A park stops its run asynchronously: resuming before the stop lands would run two agents on one conversation,
    // and the stopped run's settle would end the job the resume just reopened.
    if (!TERMINAL.includes(row.run_state)) fail('DR351', { run: row.run_id, state: row.run_state })
    const runId = await resumeRow(trx, ctx.tenantId, row)
    runEvents.emit('changed', runId)
    return viewOf(await findSession(trx, project.id, id))
  })
}

/**
 * Parks session `sessionId` of tenant `tenantId` if it still waits for input (sessions/park.ts): marks it parked and
 * stops its run. Its agent session stays on the machine for a resume.
 */
export async function parkSession(db: Ctx['db'], gateway: Sessions, tenantId: string, sessionId: string) {
  const ctx: TenantCtx = { db, tenantId }
  const parked = await run(ctx, async (trx) => {
    const before = await trx
      .selectFrom('sessions')
      .select('state_at')
      .where('id', '=', sessionId)
      .where('state', '=', 'waiting_input')
      .forNoKeyUpdate()
      .executeTakeFirst()
    if (!before) return null
    const row = await trx
      .updateTable('sessions')
      .set({ state: 'parked', state_at: sql<Date>`now()` })
      .where('id', '=', sessionId)
      .returning('run_id')
      .executeTakeFirstOrThrow()
    return { runId: row.run_id, stateAt: before.state_at }
  })
  if (parked === null) return null
  try {
    await stopRun(ctx, gateway, parked.runId)
  } catch (err) {
    // The machine went away (DR350): the run may still be alive, so the session waits for input again. It keeps its
    // old state_at, so idle_sessions() lists it on the next tick instead of after another park_after_s (F-0071).
    await run(ctx, (trx) =>
      trx
        .updateTable('sessions')
        .set({ state: 'waiting_input', state_at: parked.stateAt })
        .where('id', '=', sessionId)
        .where('state', '=', 'parked')
        .execute(),
    )
    throw err
  }
  return parked.runId
}

// --- Steering from the sessions page (P5-T30): the queue of waiting instructions, unsticking, park and reopen. ---

/** The longest instruction body (0042_sessions.ts check); a merge cannot go past it. */
export const MAX_INSTRUCTION_CHARS = 20000

type PendingRow = { id: string; kind: 'prompt' | 'answer'; body: string; created_at: Date }

// Instruction `instruction` of session `id`, still waiting; DR201 for none of this session, DR333 once delivered.
async function pendingInstruction(trx: Trx, id: string, instruction: string): Promise<PendingRow> {
  if (!isUuid(instruction)) fail('DR201', { kind: 'instruction', key: instruction })
  const row = await trx
    .selectFrom('session_instructions')
    .select(['id', 'kind', 'body', 'created_at', 'delivered_at'])
    .where('id', '=', instruction)
    .where('session_id', '=', id)
    .executeTakeFirst()
  if (!row) fail('DR201', { kind: 'instruction', key: instruction })
  if (row.delivered_at !== null) fail('DR333', { instruction, reason: 'the agent already got it' })
  return row
}

/**
 * Withdraws waiting instruction `instruction` of session `id` (cx-env's X on a held message). Only one the agent has
 * not got: the session row lock orders this against the Stop hook and the typing claim, which both take it first.
 */
export function cancelInstruction(caller: SessionCaller, projectKey: string, id: string, instruction: string) {
  const { ctx } = caller
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await findSession(trx, project.id, id, true)
    await requireSteer(trx, caller, row, 'instruct')
    await pendingInstruction(trx, id, instruction)
    await trx.deleteFrom('session_instructions').where('id', '=', instruction).execute()
    return viewOf(await findSession(trx, project.id, id))
  })
}

/**
 * Merges waiting instruction `instruction` into the waiting one queued just before it (cx-env "Juntar"): the earlier
 * one keeps its place in the queue and gets both texts, a blank line apart, so the agent reads them as one request.
 * A slash command runs alone (isCommand), so it never merges.
 */
export function mergeInstruction(caller: SessionCaller, projectKey: string, id: string, instruction: string) {
  const { ctx } = caller
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await findSession(trx, project.id, id, true)
    await requireSteer(trx, caller, row, 'instruct')
    const later = await pendingInstruction(trx, id, instruction)
    const earlier = await trx
      .selectFrom('session_instructions')
      .select(['id', 'kind', 'body'])
      .where('session_id', '=', id)
      .where('delivered_at', 'is', null)
      .where((eb) =>
        eb.or([
          eb('created_at', '<', later.created_at),
          eb.and([eb('created_at', '=', later.created_at), eb('id', '<', later.id)]),
        ]),
      )
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst()
    if (!earlier) fail('DR333', { instruction, reason: 'no waiting instruction comes before it' })
    if (earlier.kind !== later.kind) fail('DR333', { instruction, reason: 'an answer and a prompt do not merge' })
    if (isCommand(earlier.body) || isCommand(later.body)) {
      fail('DR333', { instruction, reason: 'a slash command runs alone' })
    }
    const body = `${earlier.body}\n\n${later.body}`
    if (body.length > MAX_INSTRUCTION_CHARS) {
      fail('DR333', { instruction, reason: `together they are over ${MAX_INSTRUCTION_CHARS} characters` })
    }
    await trx.updateTable('session_instructions').set({ body }).where('id', '=', earlier.id).execute()
    await trx.deleteFrom('session_instructions').where('id', '=', later.id).execute()
    return viewOf(await findSession(trx, project.id, id))
  })
}

// The live terminal of session `row`: its run running on a machine (DR355 otherwise).
function liveTerminal(row: SessionRow): { machineId: string } {
  const state = effectiveState(row)
  if (state === 'ended' || state === 'parked' || row.run_state !== 'running' || row.machine_id === null) {
    fail('DR355', { run: row.run_id })
  }
  return { machineId: row.machine_id }
}

/**
 * Types waiting prompt `instruction` into session `id`'s terminal now, without waiting for the agent's turn to end
 * (cx-env "Enviar agora"). The runtime queues text submitted mid-turn and reads it at its next step, so a working
 * agent gets it sooner than from the Stop hook. A slash command still waits: typed mid-turn it would reach the model as
 * text (isCommand). DR350 when the machine is not connected; the instruction then stays waiting.
 */
export async function sendInstructionNow(
  caller: SessionCaller,
  gateway: Sessions,
  vault: Vault,
  projectKey: string,
  id: string,
  instruction: string,
) {
  const { ctx } = caller
  const { delivery, machine } = await run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await findSession(trx, project.id, id, true)
    await requireSteer(trx, caller, row, 'instruct')
    const next = await pendingInstruction(trx, id, instruction)
    if (isCommand(next.body)) fail('DR333', { instruction, reason: 'a slash command waits until the agent is idle' })
    if (row.telemetry?.openCommand) {
      fail('DR333', { instruction, reason: `/${row.telemetry.openCommand.command} is open in the terminal` })
    }
    const { machineId } = liveTerminal(row)
    return { delivery: deliveryOf(row, machineId, next), machine: row.machine ?? machineId }
  })
  if ((await typeInstruction(ctx, gateway, vault, delivery)) === 'offline') fail('DR350', { machine })
  return getSession(ctx, projectKey, id)
}

/**
 * Presses Esc in session `id`'s terminal (cx-env "Interromper"): the runtime cuts its turn and waits for input, as if
 * someone pressed it in the console. DR350 when the machine is not connected.
 */
export async function interruptSession(
  caller: SessionCaller,
  gateway: Sessions,
  vault: Vault,
  projectKey: string,
  id: string,
) {
  const { ctx } = caller
  const target = await run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await findSession(trx, project.id, id)
    await requireSteer(trx, caller, row, 'interrupt')
    const { machineId } = liveTerminal(row)
    return { machineId, runId: row.run_id, size: row.terminal as JobTypeTerminal, machine: row.machine ?? machineId }
  })
  const redact = await runRedactor(ctx, vault, target.runId)
  const size = { cols: target.size.cols, rows: target.size.rows }
  if (!gateway.terminals.type(target.machineId, target.runId, size, redact, Buffer.from('\x1b', 'utf8'))) {
    fail('DR350', { machine: target.machine })
  }
  return getSession(ctx, projectKey, id)
}

// A dialog that takes Esc as "back" (a submenu of /mcp) needs a second press (cx-env cockpit closeDialog).
const CLOSE_DIALOG_RECHECK_MS = 700

/**
 * Closes the dialog open in session `id`'s terminal (cx-env "Fechar /mcp"): Esc into its console, as a person closes
 * it, and once more if the mod still reports the same dialog open a moment later. DR350 when the machine is not
 * connected. The card goes with the mod's next report.
 */
export async function closeSessionDialog(
  caller: SessionCaller,
  gateway: Sessions,
  vault: Vault,
  projectKey: string,
  id: string,
) {
  const { ctx } = caller
  const openNow = async () =>
    run(ctx, async (trx) => {
      const project = await findProject(trx, projectKey)
      return findSession(trx, project.id, id)
    })
  const row = await openNow()
  await run(ctx, (trx) => requireSteer(trx, caller, row, 'close-dialog'))
  const open = openCommandOf(row)
  // Closed on its own since the card was drawn: nothing to press.
  if (open === null) return getSession(ctx, projectKey, id)
  const { machineId } = liveTerminal(row)
  const redact = await runRedactor(ctx, vault, row.run_id)
  const size = { cols: (row.terminal as JobTypeTerminal).cols, rows: (row.terminal as JobTypeTerminal).rows }
  const esc = () => gateway.terminals.type(machineId, row.run_id, size, redact, Buffer.from('\x1b', 'utf8'))
  if (!esc()) fail('DR350', { machine: row.machine ?? machineId })
  await new Promise((resolve) => setTimeout(resolve, CLOSE_DIALOG_RECHECK_MS))
  if (openCommandOf(await openNow())?.since === open.since) esc()
  return getSession(ctx, projectKey, id)
}

/**
 * Parks session `id` now, whatever its agent is doing (the end-session mode that keeps the conversation): its run is
 * stopped and the agent's session stays on the machine, so an instruction or a resume brings it back where it was.
 * The page's restart is this park followed by a resume once the run has stopped.
 */
export async function parkSessionNow(caller: SessionCaller, gateway: Sessions, projectKey: string, id: string) {
  const { ctx } = caller
  const parked = await run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await findSession(trx, project.id, id, true)
    await requireSteer(trx, caller, row, 'park')
    const state = effectiveState(row)
    if (state === 'ended' || state === 'parked') fail('DR316', { session: id, state })
    await trx
      .updateTable('sessions')
      .set({ state: 'parked', state_at: sql<Date>`now()` })
      .where('id', '=', id)
      .execute()
    return { runId: row.run_id, before: row.state, stateAt: row.state_at }
  })
  try {
    await stopRun(ctx, gateway, parked.runId, projectKey)
  } catch (err) {
    // The machine went away (DR350): the run may still be alive, so the session goes back to what it was, since when
    // it was (F-0071).
    await run(ctx, (trx) =>
      trx
        .updateTable('sessions')
        .set({ state: parked.before, state_at: parked.stateAt })
        .where('id', '=', id)
        .where('state', '=', 'parked')
        .execute(),
    )
    throw err
  }
  return getSession(ctx, projectKey, id)
}

/**
 * Opens a new session with the inputs session `id` was opened with: job type, directory, machine pin, queue, task,
 * args, inputs and mode (a saved routine of the sessions page opens its sessions this way each day). The agent starts
 * a fresh conversation; reopenSession continues the old one.
 */
export async function openSessionAgain(caller: SessionCaller, projectKey: string, id: string) {
  const job = await run(caller.ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await findSession(trx, project.id, id)
    return trx
      .selectFrom('jobs as j')
      .innerJoin('queues as q', 'q.id', 'j.queue_id')
      .leftJoin('machines as m', 'm.id', 'j.machine_id')
      .select(['j.cwd', 'j.args', 'j.input', 'q.key as queue', 'm.name as machine'])
      .where('j.id', '=', row.job_id)
      .executeTakeFirstOrThrow()
      .then((j) => ({ ...j, jobType: row.job_type, task: row.task, mode: row.mode }))
  })
  return openSession(caller, projectKey, {
    jobTypeKey: job.jobType,
    cwd: job.cwd,
    mode: job.mode,
    queueKey: job.queue,
    ...(job.machine ? { machineName: job.machine } : {}),
    ...(job.task ? { taskKey: job.task } : {}),
    ...(Array.isArray(job.args) && job.args.length > 0 ? { args: job.args as string[] } : {}),
    ...(job.input && typeof job.input === 'object' ? { input: job.input as Record<string, string> } : {}),
  })
}

/**
 * Reopens ended session `id` in a new run of its job, with the same job type, directory, machine, task and inputs
 * (cx-env "Reabrir" on a closed tab). A runtime that resumes continues the agent's conversation on the machine that
 * holds it (resumeOf); otherwise the agent starts again from the job's prompt.
 */
export async function reopenSession(caller: SessionCaller, projectKey: string, id: string) {
  const { ctx } = caller
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = await findSession(trx, project.id, id, true)
    await requireSteer(trx, caller, row, 'reopen')
    const state = effectiveState(row)
    if (state !== 'ended') fail('DR316', { session: id, state })
    if (!TERMINAL.includes(row.run_state)) fail('DR351', { run: row.run_id, state: row.run_state })
    const runId = await resumeRow(trx, ctx.tenantId, row)
    runEvents.emit('changed', runId)
    return viewOf(await findSession(trx, project.id, id))
  })
}
