import { type Static, Type } from '@sinclair/typebox'
import { sql } from 'kysely'
import type { FlowRunState, ItemKind, PullRequestCi, PullRequestState } from '../db/schema.ts'
import { fail } from '../errors/error.ts'
import { inputNames } from '../flows/document.ts'
import { latestFlowDocument, startFlowRunIn } from '../flows/service.ts'
import { TERMINAL } from '../runs/states.ts'
import { validate } from '../validate.ts'
import { openWorkTask } from './findings.ts'
import { type Ctx, findProject, findTask, run, type TenantCtx, type Trx } from './resolve.ts'
import { transition } from './service.ts'
import { AttachmentInput, addAttachment, MAX_ATTACHMENTS, TRIAGE_FLOW } from './triage.ts'

// The Agentes screen (P5-T53; P5 V2 shell spec, cx-env page.html `architectScreen`): cx-env's Architect board drawn on
// DevRounds' triage (planning/triage.ts). cx-env keeps one long-lived Opus triager tab and a board of its own; here a
// board item is a task with a kind, the triager is the project's `triage` flow (one run per turn), and "executing the
// route" is promoting the task to its delivery flow. This module only reads that state in the board's words and adds
// the board's own verbs (drop an item, reopen the triager, the Auto switch, discard, resolve).

/** cx-env's item statuses (page.html BOARD_STATUS), derived from the task, its plans and its runs. */
export type BoardStatus =
  | 'new'
  | 'triaged'
  | 'planning'
  | 'plan_ready'
  | 'answering'
  | 'answered'
  | 'needs_input'
  | 'in_terminal'
  | 'pr_open'
  | 'done'
  | 'discarded'

export type BoardRoute =
  | { kind: 'new'; reason: string }
  // Items of the same group run together ("Executar grupo" promotes each member).
  | { kind: 'group'; groupId: string; reason: string }
  // The item goes to a terminal already working on `task`, as a prompt in its newest open session.
  | { kind: 'attach'; task: string; sessionId: string; reason: string }

export type BoardMessage = { role: 'user' | 'triager'; text: string; at: number }

export type BoardItem = {
  id: string
  title: string
  text: string
  kind: ItemKind | null
  status: BoardStatus
  createdAt: number
  updatedAt: number
  // When the triager first read it (its first triage run); null = "na fila".
  deliveredAt: number | null
  attachments: { id: string; name: string; mediaType: string }[]
  // The plan versions and their answers, oldest first (cx-env `thread`).
  thread: BoardMessage[]
  // The newest plan's body (cx-env's "Plano" fold on a feature).
  plan: string | null
  // A plan ready to deliver proposes a route (cx-env's pill): "Terminal novo" (the delivery flow), "Grupo <id>" or
  // "Anexar a <terminal>". See routeOf for how the triager's plan picks the last two.
  proposedRoute: BoardRoute | null
  // The newest delivery (non-triage) run on the task.
  run: { id: string; status: FlowRunState } | null
  pr: {
    number: number
    url: string | null
    state: PullRequestState
    ci: PullRequestCi | null
    title: string | null
  } | null
  // The linked issue's ref (cx-env's TAG).
  tag: string | null
  // Why delivery stopped: cx-env's executor code words (page.html BOARD_BLOCK).
  blockedReason: string | null
}

export type ArchitectBoard = {
  summary: {
    open: number
    // A triage run working now; null = cx-env's "Triador fechado".
    triager: { runId: string } | null
    autoRun: boolean
    triageFlow: boolean
  }
  items: BoardItem[]
}

// Closed items shown under "Encerrados": the newest ones only, as cx-env's board keeps a bounded history.
const CLOSED_SHOWN = 30
const TITLE_CHARS = 90

export const BoardItemInput = Type.Object(
  {
    text: Type.String({ maxLength: 20000 }),
    images: Type.Optional(Type.Array(AttachmentInput, { maxItems: MAX_ATTACHMENTS })),
  },
  { additionalProperties: false },
)
export type BoardItemInput = Static<typeof BoardItemInput>

const ms = (d: Date | null | undefined) => (d ? d.getTime() : null)

// The triager picks the route in its plan, as cx-env's triager does: a line `Route: group <id>` or
// `Route: attach <task key>` (the first one wins). No line, or an attach to a task with no open session, is a new
// terminal: a route to nothing would leave the item with no way to run.
const ROUTE_LINE = /^\s*route:\s*(group|attach)\s+([A-Za-z0-9._-]+)\s*$/im

export function routeOf(planBody: string, openSession: (task: string) => string | null): BoardRoute {
  const asked = ROUTE_LINE.exec(planBody)
  if (asked?.[1].toLowerCase() === 'group')
    return {
      kind: 'group',
      groupId: asked[2],
      reason: `O plano agrupa este item em "${asked[2]}": os itens do grupo rodam juntos.`,
    }
  if (asked?.[1].toLowerCase() === 'attach') {
    const sessionId = openSession(asked[2])
    if (sessionId)
      return {
        kind: 'attach',
        task: asked[2],
        sessionId,
        reason: `O plano manda este item para o terminal que já trabalha em ${asked[2]}.`,
      }
  }
  return { kind: 'new', reason: 'O plano está pronto: o fluxo de entrega abre um terminal novo para ele.' }
}

function statusOf(
  state: string,
  kind: ItemKind | null,
  plan: { questions: number; answered: boolean } | undefined,
  triageRunning: boolean,
  delivery: { state: FlowRunState } | undefined,
  pr: { state: PullRequestState } | undefined,
): BoardStatus {
  if (state === 'done') return 'done'
  if (state === 'cancelled') return 'discarded'
  if (pr?.state === 'open') return 'pr_open'
  if (delivery) return 'in_terminal'
  // An item sent to a terminal ("Anexar") starts its task without a flow run.
  if (state === 'in_progress') return 'in_terminal'
  if (triageRunning) return kind === 'question' ? 'answering' : 'planning'
  if (!plan) return 'new'
  if (plan.questions > 0) return plan.answered ? 'triaged' : 'needs_input'
  return kind === 'question' ? 'answered' : 'plan_ready'
}

/** Project `projectKey`'s board: the open items, then the newest closed ones. */
export function architectBoard(ctx: TenantCtx, projectKey: string): Promise<ArchitectBoard> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const { triage_auto_run_by } = await trx
      .selectFrom('projects')
      .select('triage_auto_run_by')
      .where('id', '=', project.id)
      .executeTakeFirstOrThrow()
    const open = await trx
      .selectFrom('tasks')
      .select(['id', 'key', 'title', 'description', 'state', 'item_kind'])
      .where('project_id', '=', project.id)
      .where('item_kind', 'is not', null)
      .where('state', 'not in', ['done', 'cancelled'])
      .execute()
    const closed = await trx
      .selectFrom('tasks')
      .select(['id', 'key', 'title', 'description', 'state', 'item_kind'])
      .where('project_id', '=', project.id)
      .where('item_kind', 'is not', null)
      .where('state', 'in', ['done', 'cancelled'])
      .orderBy('finished_at', 'desc')
      .limit(CLOSED_SHOWN)
      .execute()
    const tasks = [...open, ...closed]
    const ids = tasks.map((t) => t.id)
    const triageFlow = (await latestFlowDocument(trx, project.id, TRIAGE_FLOW)) !== null
    const live = await trx
      .selectFrom('flow_runs')
      .select('id')
      .where('project_id', '=', project.id)
      .where('flow_key', '=', TRIAGE_FLOW)
      .where('state', '=', 'running')
      .orderBy('started_at', 'desc')
      .limit(1)
      .executeTakeFirst()
    const summary = {
      open: open.length,
      triager: live ? { runId: live.id } : null,
      autoRun: triage_auto_run_by !== null,
      triageFlow,
    }
    if (ids.length === 0) return { summary, items: [] }

    const events = await trx
      .selectFrom('plan_events')
      .select(['task_id', sql<Date>`min(at)`.as('first'), sql<Date>`max(at)`.as('last')])
      .where('task_id', 'in', ids)
      .groupBy('task_id')
      .execute()
    const plans = await trx
      .selectFrom('task_plans')
      .select(['task_id', 'version', 'body', 'questions', 'answers', 'created_at', 'answered_at'])
      .where('task_id', 'in', ids)
      .orderBy('version')
      .execute()
    const runs = await trx
      .selectFrom('flow_runs')
      .select(['id', 'task_id', 'flow_key', 'state', 'reason', 'started_at'])
      .where('task_id', 'in', ids)
      .orderBy('started_at')
      .orderBy('id')
      .execute()
    const files = await trx
      .selectFrom('task_attachments')
      .select(['id', 'task_id', 'name', 'media_type'])
      .where('task_id', 'in', ids)
      .orderBy('created_at')
      .orderBy('id')
      .execute()
    const pulls = await trx
      .selectFrom('pull_requests')
      .select(['task_id', 'provider', 'repo', 'number', 'state', 'ci', 'title'])
      .where('task_id', 'in', ids)
      .orderBy('last_event_at')
      .execute()
    const issues = await trx
      .selectFrom('links')
      .select(['task_id', 'ref'])
      .where('task_id', 'in', ids)
      .where('kind', '!=', 'pull')
      .orderBy('id')
      .execute()

    // The newest open session of each task a plan may attach to (an ended one takes no prompt).
    const wanted = new Set<string>()
    for (const p of plans) {
      const asked = ROUTE_LINE.exec(p.body)
      if (asked?.[1].toLowerCase() === 'attach') wanted.add(asked[2])
    }
    const openSessions =
      wanted.size === 0
        ? []
        : await trx
            .selectFrom('sessions as s')
            .innerJoin('runs as r', 'r.id', 's.run_id')
            .innerJoin('jobs as j', 'j.id', 's.job_id')
            .innerJoin('tasks as k', 'k.id', 'j.task_id')
            .select(['s.id', 'k.key'])
            .where('s.project_id', '=', project.id)
            .where('k.key', 'in', [...wanted])
            .where('s.state', '!=', 'ended')
            .where('r.state', 'not in', TERMINAL)
            .orderBy('s.created_at', 'desc')
            .execute()
    const openSession = (task: string) => openSessions.find((s) => s.key === task)?.id ?? null

    const items = tasks.map((t): BoardItem => {
      const span = events.find((e) => e.task_id === t.id)
      const versions = plans.filter((p) => p.task_id === t.id)
      const newest = versions.at(-1)
      const taskRuns = runs.filter((r) => r.task_id === t.id)
      const triageRuns = taskRuns.filter((r) => r.flow_key === TRIAGE_FLOW)
      const delivery = taskRuns.filter((r) => r.flow_key !== TRIAGE_FLOW).at(-1)
      const pull = pulls.filter((p) => p.task_id === t.id).at(-1)
      const status = statusOf(
        t.state,
        t.item_kind,
        newest && { questions: newest.questions.length, answered: newest.answers !== null },
        triageRuns.some((r) => r.state === 'running'),
        delivery,
        pull,
      )
      const thread: BoardMessage[] = versions.flatMap((p) => {
        const asked = p.questions.length > 0 ? `\n\n${p.questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}` : ''
        const said: BoardMessage[] = [{ role: 'triager', text: `${p.body}${asked}`, at: p.created_at.getTime() }]
        // One reply answers every question (the board's single "Responder" box), so the first answer is the reply.
        if (p.answers && p.answered_at)
          said.push({ role: 'user', text: p.answers[0] ?? '', at: p.answered_at.getTime() })
        return said
      })
      const firstLine = t.description.split('\n').find((l) => l.trim() !== '') ?? t.title
      const created = ms(span?.first) ?? Date.now()
      return {
        id: t.key,
        title: t.title || (firstLine.length > TITLE_CHARS ? `${firstLine.slice(0, TITLE_CHARS)}…` : firstLine),
        text: t.description,
        kind: t.item_kind,
        status,
        createdAt: created,
        updatedAt: ms(span?.last) ?? created,
        deliveredAt: ms(triageRuns[0]?.started_at),
        attachments: files
          .filter((f) => f.task_id === t.id)
          .map((f) => ({ id: f.id, name: f.name, mediaType: f.media_type })),
        thread,
        plan: newest?.body ?? null,
        proposedRoute:
          status === 'plan_ready' || status === 'triaged' ? routeOf(newest?.body ?? '', openSession) : null,
        run: delivery ? { id: delivery.id, status: delivery.state } : null,
        pr: pull
          ? {
              number: pull.number,
              url: pull.provider === 'github' ? `https://github.com/${pull.repo}/pull/${pull.number}` : null,
              state: pull.state,
              ci: pull.ci,
              title: pull.title,
            }
          : null,
        tag: issues.find((l) => l.task_id === t.id)?.ref ?? null,
        blockedReason:
          delivery && delivery.state === 'parked'
            ? `RUN_PARKED: ${delivery.reason ?? ''}`.trim()
            : delivery && delivery.state === 'cancelled' && t.state !== 'done' && t.state !== 'cancelled'
              ? `RUN_PARKED: ${delivery.reason ?? 'cancelled'}`
              : null,
      }
    })
    return { summary, items }
  })
}

/**
 * The input of a triage turn on a new item: the plain input of the project's newest triage run that the flow still
 * reads (the repository checkout, usually), so the board never asks for it again; a name it lacks fails the start with
 * DR101 as `flow run` does.
 */
async function projectTriageInput(trx: Trx, projectId: string): Promise<Record<string, string>> {
  const doc = await latestFlowDocument(trx, projectId, TRIAGE_FLOW)
  const newest = await trx
    .selectFrom('flow_runs')
    .select('input')
    .where('project_id', '=', projectId)
    .where('flow_key', '=', TRIAGE_FLOW)
    .orderBy('started_at', 'desc')
    .limit(1)
    .executeTakeFirst()
  const names = doc ? inputNames(doc) : new Map()
  return Object.fromEntries(
    Object.entries((newest?.input ?? {}) as Record<string, string>).filter(([name]) => names.has(name)),
  )
}

async function startTriage(ctx: Ctx, trx: Trx, projectId: string, taskKey: string): Promise<string> {
  const input = await projectTriageInput(trx, projectId)
  return startFlowRunIn(trx, ctx.tenantId, ctx.actor.id, projectId, TRIAGE_FLOW, { task: taskKey, input })
}

/**
 * cx-env's "Novo item": a T- task of kind `other` with the text and the dropped files, then the triager's first turn
 * when the project has a triage flow (cx-env opens its triager on a new item). Without one the item waits, "na fila".
 */
export async function addBoardItem(
  ctx: Ctx,
  projectKey: string,
  i: BoardItemInput,
): Promise<{ task: string; triageRun: string | null }> {
  validate(BoardItemInput, i)
  const text = i.text.trim()
  const images = i.images ?? []
  if (text === '' && images.length === 0) fail('DR101', { path: '/text', reason: 'write something or attach a file' })
  const firstLine = text.split('\n').find((l) => l.trim() !== '') ?? ''
  const title =
    firstLine === ''
      ? (images[0]?.name ?? 'Item')
      : firstLine.length > TITLE_CHARS
        ? `${firstLine.slice(0, TITLE_CHARS)}…`
        : firstLine
  return run(ctx, async (trx) => {
    const inner = { ...ctx, trx }
    const opened = await openWorkTask(inner, projectKey, { title, description: text, itemKind: 'other' })
    for (const image of images) await addAttachment(inner, projectKey, opened.key, image)
    const project = await findProject(trx, projectKey)
    const triageRun =
      (await latestFlowDocument(trx, project.id, TRIAGE_FLOW)) === null
        ? null
        : await startTriage(inner, trx, project.id, opened.key)
    return { task: opened.key, triageRun }
  })
}

/**
 * cx-env's "Reabrir": a triager turn on every open item still waiting for one (no plan and no triage run live). DR201
 * when the project has no triage flow.
 */
export function launchTriager(ctx: Ctx, projectKey: string): Promise<{ started: string[] }> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    if ((await latestFlowDocument(trx, project.id, TRIAGE_FLOW)) === null)
      fail('DR201', { kind: 'flow', key: TRIAGE_FLOW })
    const waiting = await trx
      .selectFrom('tasks as t')
      .select('t.key')
      .where('t.project_id', '=', project.id)
      .where('t.item_kind', 'is not', null)
      .where('t.state', 'not in', ['done', 'cancelled'])
      .where((eb) =>
        eb.not(eb.exists(eb.selectFrom('task_plans as p').select('p.id').whereRef('p.task_id', '=', 't.id'))),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('flow_runs as r')
              .select('r.id')
              .whereRef('r.task_id', '=', 't.id')
              .where('r.state', '=', 'running'),
          ),
        ),
      )
      .orderBy('t.key')
      .execute()
    const started: string[] = []
    for (const { key } of waiting) started.push(await startTriage({ ...ctx, trx }, trx, project.id, key))
    return { started }
  })
}

/** The "Auto" switch: on = promote a plan without questions as this member (0061_architect). A human's (DR453). */
export function setAutoRun(ctx: Ctx, projectKey: string, on: boolean): Promise<{ autoRun: boolean }> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'switch the board to run on its own' })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey, { lock: true })
    await trx
      .updateTable('projects')
      .set({ triage_auto_run_by: on ? ctx.actor.id : null })
      .where('id', '=', project.id)
      .execute()
    return { autoRun: on }
  })
}

/** The member Auto promotes as, when it is on. */
export async function autoRunMember(trx: Trx, projectId: string): Promise<string | null> {
  const row = await trx
    .selectFrom('projects')
    .select('triage_auto_run_by')
    .where('id', '=', projectId)
    .executeTakeFirst()
  return row?.triage_auto_run_by ?? null
}

/** "Descartar" (cancelled) and "Resolvido" (done) close an item; a person's word, as the board's buttons are. */
export async function closeBoardItem(
  ctx: Ctx,
  projectKey: string,
  taskKey: string,
  verb: 'discard' | 'resolve',
): Promise<{ task: string; state: 'done' | 'cancelled' }> {
  if (ctx.actor.kind !== 'human')
    fail('DR453', { action: verb === 'discard' ? 'discard a board item' : 'resolve a board item' })
  const to = verb === 'discard' ? 'cancelled' : 'done'
  const reason = verb === 'discard' ? 'Descartado no quadro do Architect' : 'Resolvido no quadro do Architect'
  return run(ctx, async (trx) => {
    const inner = { ...ctx, trx }
    const project = await findProject(trx, projectKey)
    const task = await findTask(trx, project.id, taskKey)
    if (task.state === 'done' || task.state === 'cancelled') fail('DR301', { from: task.state, to })
    // A task only reaches done from in_progress (planning/rules.ts): resolving an item nobody started starts it first.
    if (to === 'done' && task.state !== 'in_progress')
      await transition(inner, { projectKey, taskKey, to: 'in_progress', reason })
    await transition(inner, { projectKey, taskKey, to, reason })
    return { task: taskKey, state: to }
  })
}
