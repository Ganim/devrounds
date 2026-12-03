import { createHash } from 'node:crypto'
import { type Static, Type } from '@sinclair/typebox'
import { sql } from 'kysely'
import type { FlowRunState, ItemKind } from '../db/schema.ts'
import { fail } from '../errors/error.ts'
import type { FlowDocument } from '../flows/document.ts'
import { inputNames } from '../flows/document.ts'
import { type FlowRunView, flowRunView, latestFlowDocument, startFlowRunIn } from '../flows/service.ts'
import { validate } from '../validate.ts'
import { ensureLink, LINK_KIND } from './findings.ts'
import { type Ctx, findProject, findTask, run, type TenantCtx, type Trx } from './resolve.ts'

// Triage (P5-T29; P5 design §2.3 row 28, cx-env's Architect board, the Clickmax sherlok agent): an item dropped on the
// work board (a T- task with a kind) gets a plan and questions from the project's triager agent; a person answers in
// the board-task modal, and each answer sends the item back to the triager; promoting it accepts the plan and starts
// the delivery flow on it at once.
//
// The engine knows no triager. A project opts in with a flow keyed TRIAGE_FLOW: each turn of the triager is one run of
// it on the task (usually one job node of an agent job type, roadmap/fixtures/flows/triage.yaml). The agent reads the
// item with `devrounds triage show <task>` and writes back with `devrounds triage plan <task>`, the same API a person
// uses, with its own member token. Plans and questions are any member's to write; answers and promotion are a human
// member's (DR453), so an agent can neither answer its own questions nor send its own plan to delivery.
//
// Turns are flow runs, not a resumed session: the plan, its questions and the answers live here, so a new run reads
// the whole thread whatever machine or session it gets, and a lost session loses nothing.

export const ITEM_KINDS: readonly ItemKind[] = ['bug', 'idea', 'feature', 'chore', 'question', 'other']
/** The flow whose runs are the triager's turns. */
export const TRIAGE_FLOW = 'triage'
/** The flow a promotion starts unless it names another. */
export const DELIVERY_FLOW = 'task-to-pr'
export const MAX_PLAN_CHARS = 65536
export const MAX_QUESTIONS = 20
export const MAX_ANSWER_CHARS = 4000
export const MAX_ATTACHMENTS = 20
// A screenshot or a log excerpt, not a build artifact; task_attachments.size checks the same bound (0049_triage.ts).
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024
// The versions a task's triage view answers, newest first: older ones are history nobody pages through in a modal.
const PLANS_SHOWN = 50

export type PlanVersionView = {
  version: number
  body: string
  questions: string[]
  // One per question, once a person answered; null before.
  answers: string[] | null
  writtenBy: string
  // An agent's plan is the triager's; a person may write one too.
  writtenByKind: 'human' | 'agent'
  createdAt: Date
  answeredBy: string | null
  answeredAt: Date | null
  acceptedBy: string | null
  acceptedAt: Date | null
}

export type AttachmentView = {
  id: string
  name: string
  mediaType: string
  size: number
  sha256: string
  createdBy: string
  createdAt: Date
}

export type TriageRunRef = { id: string; state: FlowRunState; startedAt: Date; reason: string | null }

export type TriageItem = {
  task: string
  itemKind: ItemKind | null
  // The project has a triage flow (TRIAGE_FLOW); without one nobody writes plans but people.
  triageFlow: boolean
  plans: PlanVersionView[]
  attachments: AttachmentView[]
  // The newest triage run of the task.
  run: TriageRunRef | null
}

export type TriageSummary = {
  task: string
  itemKind: ItemKind | null
  plan: { version: number; questions: number; answered: boolean; accepted: boolean } | null
  attachments: number
  run: { id: string; state: FlowRunState } | null
}

export type TriageBoard = { triageFlow: boolean; items: TriageSummary[] }

const Text = (max: number) => Type.String({ minLength: 1, maxLength: max })
const RunInput = Type.Record(Type.String({ pattern: '^[A-Za-z0-9_]{1,64}$' }), Type.String({ maxLength: 4096 }), {
  additionalProperties: false,
  maxProperties: 50,
})

export const PlanInput = Type.Object(
  { body: Text(MAX_PLAN_CHARS), questions: Type.Optional(Type.Array(Text(2000), { maxItems: MAX_QUESTIONS })) },
  { additionalProperties: false },
)
export type PlanInput = Static<typeof PlanInput>

export const AnswerInput = Type.Object(
  {
    answers: Type.Array(Text(MAX_ANSWER_CHARS), { minItems: 1, maxItems: MAX_QUESTIONS }),
    // The triage run's input; the previous turn's when omitted.
    input: Type.Optional(RunInput),
  },
  { additionalProperties: false },
)
export type AnswerInput = Static<typeof AnswerInput>

export const PromoteInput = Type.Object(
  {
    flow: Type.Optional(Text(200)),
    // The delivery run's input; what the task's newest triage run was given, by name, when omitted.
    input: Type.Optional(RunInput),
    // The issue a flow with requires_link needs, when the task has none yet (DR322 otherwise).
    link: Type.Optional(
      Type.Object({ kind: Type.String({ pattern: LINK_KIND }), ref: Text(200) }, { additionalProperties: false }),
    ),
  },
  { additionalProperties: false },
)
export type PromoteInput = Static<typeof PromoteInput>

export const AttachmentInput = Type.Object(
  {
    name: Text(200),
    mediaType: Type.String({ pattern: '^[a-z0-9][a-z0-9.+-]*/[a-z0-9][a-z0-9.+-]*$', maxLength: 100 }),
    // Base64 of the bytes.
    content: Type.String({ minLength: 1, maxLength: Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 }),
  },
  { additionalProperties: false },
)
export type AttachmentInput = Static<typeof AttachmentInput>

const requireHuman = (ctx: Ctx, action: string) => {
  if (ctx.actor.kind !== 'human') fail('DR453', { action })
}

function planRows(trx: Trx, taskId: string) {
  return trx
    .selectFrom('task_plans as p')
    .innerJoin('members as w', 'w.id', 'p.written_by')
    .leftJoin('members as a', 'a.id', 'p.answered_by')
    .leftJoin('members as c', 'c.id', 'p.accepted_by')
    .select([
      'p.id',
      'p.version',
      'p.body',
      'p.questions',
      'p.answers',
      'p.created_at',
      'p.answered_at',
      'p.accepted_at',
      'w.name as written_by',
      'w.kind as written_by_kind',
      'a.name as answered_by',
      'c.name as accepted_by',
    ])
    .where('p.task_id', '=', taskId)
}

type PlanRow = Awaited<ReturnType<ReturnType<typeof planRows>['executeTakeFirstOrThrow']>>

const planView = (r: PlanRow): PlanVersionView => ({
  version: r.version,
  body: r.body,
  questions: r.questions,
  answers: r.answers,
  writtenBy: r.written_by,
  writtenByKind: r.written_by_kind,
  createdAt: r.created_at,
  answeredBy: r.answered_by,
  answeredAt: r.answered_at,
  acceptedBy: r.accepted_by,
  acceptedAt: r.accepted_at,
})

async function newestPlan(trx: Trx, taskId: string): Promise<PlanRow | undefined> {
  return planRows(trx, taskId).orderBy('p.version', 'desc').limit(1).executeTakeFirst()
}

async function newestTriageRun(trx: Trx, taskId: string) {
  return trx
    .selectFrom('flow_runs')
    .select(['id', 'state', 'started_at', 'reason', 'input'])
    .where('task_id', '=', taskId)
    .where('flow_key', '=', TRIAGE_FLOW)
    .orderBy('started_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()
}

/**
 * The input of a run of `doc`: `given` when the caller sent one, else the plain input entries (not the `task.*`
 * snapshot) of the task's newest triage run that `doc` reads. A delivery flow and the triage flow usually read the same
 * `repo`, so neither the second turn nor the promotion asks for it again; a name the earlier run lacked fails the start
 * with DR101 naming it, as `flow run` does.
 */
async function runInput(
  trx: Trx,
  taskId: string,
  doc: FlowDocument | null,
  given: Record<string, string> | undefined,
): Promise<Record<string, string>> {
  if (given !== undefined) return given
  const earlier = ((await newestTriageRun(trx, taskId))?.input ?? {}) as Record<string, string>
  const names = doc ? inputNames(doc) : new Map()
  return Object.fromEntries(Object.entries(earlier).filter(([name]) => names.has(name)))
}

const attachmentView = (r: {
  id: string
  name: string
  media_type: string
  size: number
  sha256: Buffer
  created_by: string
  created_at: Date
}): AttachmentView => ({
  id: r.id,
  name: r.name,
  mediaType: r.media_type,
  size: r.size,
  sha256: r.sha256.toString('hex'),
  createdBy: r.created_by,
  createdAt: r.created_at,
})

function attachmentRows(trx: Trx) {
  return trx
    .selectFrom('task_attachments as f')
    .innerJoin('members as m', 'm.id', 'f.created_by')
    .select(['f.id', 'f.name', 'f.media_type', 'f.size', 'f.sha256', 'm.name as created_by', 'f.created_at'])
}

/** Task `taskKey`'s triage: its kind, plan versions (newest first), attachments and newest triage run. */
export function triageItem(ctx: TenantCtx, projectKey: string, taskKey: string): Promise<TriageItem> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const task = await findTask(trx, project.id, taskKey)
    const { item_kind } = await trx
      .selectFrom('tasks')
      .select('item_kind')
      .where('id', '=', task.id)
      .executeTakeFirstOrThrow()
    const plans = await planRows(trx, task.id).orderBy('p.version', 'desc').limit(PLANS_SHOWN).execute()
    const attachments = await attachmentRows(trx)
      .where('f.task_id', '=', task.id)
      .orderBy('f.created_at')
      .orderBy('f.id')
      .execute()
    const triage = await newestTriageRun(trx, task.id)
    return {
      task: task.key,
      itemKind: item_kind,
      triageFlow: (await latestFlowDocument(trx, project.id, TRIAGE_FLOW)) !== null,
      plans: plans.map(planView),
      attachments: attachments.map(attachmentView),
      run: triage ? { id: triage.id, state: triage.state, startedAt: triage.started_at, reason: triage.reason } : null,
    }
  })
}

/**
 * The work board's triage read: every open task with a kind, a plan, an attachment or a triage run, with its newest
 * plan version and triage run in brief. One query per part, never one per task.
 */
export function triageBoard(ctx: TenantCtx, projectKey: string): Promise<TriageBoard> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const plans = await trx
      .selectFrom('task_plans as p')
      .innerJoin('tasks as t', 't.id', 'p.task_id')
      .select([
        't.key',
        'p.version',
        sql<number>`jsonb_array_length(p.questions)`.as('questions'),
        'p.answered_at',
        'p.accepted_at',
      ])
      .distinctOn('p.task_id')
      .where('t.project_id', '=', project.id)
      .where('t.state', 'not in', ['done', 'cancelled'])
      .orderBy('p.task_id')
      .orderBy('p.version', 'desc')
      .execute()
    const runs = await trx
      .selectFrom('flow_runs as r')
      .innerJoin('tasks as t', 't.id', 'r.task_id')
      .select(['t.key', 'r.id', 'r.state'])
      .distinctOn('r.task_id')
      .where('r.project_id', '=', project.id)
      .where('r.flow_key', '=', TRIAGE_FLOW)
      .where('t.state', 'not in', ['done', 'cancelled'])
      .orderBy('r.task_id')
      .orderBy('r.started_at', 'desc')
      .orderBy('r.id', 'desc')
      .execute()
    const files = await trx
      .selectFrom('task_attachments as f')
      .innerJoin('tasks as t', 't.id', 'f.task_id')
      .select(['t.key', (eb) => eb.fn.countAll<string>().as('n')])
      .where('t.project_id', '=', project.id)
      .where('t.state', 'not in', ['done', 'cancelled'])
      .groupBy('t.key')
      .execute()
    const kinds = await trx
      .selectFrom('tasks')
      .select(['key', 'item_kind'])
      .where('project_id', '=', project.id)
      .where('state', 'not in', ['done', 'cancelled'])
      .where('item_kind', 'is not', null)
      .execute()
    const keys = new Set([...plans, ...runs, ...files, ...kinds].map((r) => r.key))
    const planOf = new Map(plans.map((p) => [p.key, p]))
    const runOf = new Map(runs.map((r) => [r.key, r]))
    const filesOf = new Map(files.map((f) => [f.key, Number(f.n)]))
    const kindOf = new Map(kinds.map((k) => [k.key, k.item_kind]))
    const items = [...keys].sort().map((key): TriageSummary => {
      const plan = planOf.get(key)
      const triage = runOf.get(key)
      return {
        task: key,
        itemKind: kindOf.get(key) ?? null,
        plan: plan
          ? {
              version: plan.version,
              questions: Number(plan.questions),
              answered: plan.answered_at !== null,
              accepted: plan.accepted_at !== null,
            }
          : null,
        attachments: filesOf.get(key) ?? 0,
        run: triage ? { id: triage.id, state: triage.state } : null,
      }
    })
    return { triageFlow: (await latestFlowDocument(trx, project.id, TRIAGE_FLOW)) !== null, items }
  })
}

/** Sets or clears (null) what task `taskKey` is. Any member: the triager classifies an item it reads. */
export function setItemKind(
  ctx: Ctx,
  projectKey: string,
  taskKey: string,
  itemKind: ItemKind | null,
): Promise<{ task: string; itemKind: ItemKind | null }> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const task = await findTask(trx, project.id, taskKey)
    await trx.updateTable('tasks').set({ item_kind: itemKind }).where('id', '=', task.id).execute()
    return { task: task.key, itemKind }
  })
}

/**
 * Adds the next version of task `taskKey`'s plan, with the writer's open questions. Any member: the triager agent
 * writes it with its own token. Versions of one task are numbered under the task's row lock, so two writers at once
 * get two versions; the unique (task, version) is the guarantee behind it.
 */
export function writePlan(ctx: Ctx, projectKey: string, taskKey: string, i: PlanInput): Promise<PlanVersionView> {
  validate(PlanInput, i)
  const body = i.body.trim()
  const questions = (i.questions ?? []).map((q) => q.trim())
  if (body === '') fail('DR101', { path: '/body', reason: 'must not be blank' })
  const blank = questions.indexOf('')
  if (blank >= 0) fail('DR101', { path: `/questions/${blank}`, reason: 'must not be blank' })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const task = await findTask(trx, project.id, taskKey, { lock: true })
    const version = ((await newestPlan(trx, task.id))?.version ?? 0) + 1
    await trx
      .insertInto('task_plans')
      .values({
        tenant_id: ctx.tenantId,
        task_id: task.id,
        version,
        body,
        questions: JSON.stringify(questions),
        written_by: ctx.actor.id,
      })
      .execute()
    await autoPromote(ctx, trx, project.id, projectKey, task.id, task.key, questions.length)
    return planView(await planRows(trx, task.id).where('p.version', '=', version).executeTakeFirstOrThrow())
  })
}

/**
 * The Agentes board's "Auto" switch (P5-T53, 0061_architect): a plan that asks nothing, on an item that is not a
 * question, goes to delivery at once, promoted as the human who turned Auto on (they delegated that decision; the
 * agent still cannot answer its own questions). Off, or with no delivery flow stored, the plan waits for a person.
 */
async function autoPromote(
  ctx: Ctx,
  trx: Trx,
  projectId: string,
  projectKey: string,
  taskId: string,
  taskKey: string,
  questions: number,
): Promise<void> {
  if (questions > 0) return
  const project = await trx
    .selectFrom('projects')
    .select('triage_auto_run_by')
    .where('id', '=', projectId)
    .executeTakeFirstOrThrow()
  if (project.triage_auto_run_by === null) return
  const task = await trx.selectFrom('tasks').select('item_kind').where('id', '=', taskId).executeTakeFirstOrThrow()
  if (task.item_kind === 'question') return
  if ((await latestFlowDocument(trx, projectId, DELIVERY_FLOW)) === null) return
  const actor = { id: project.triage_auto_run_by, kind: 'human' as const }
  await promoteTask({ ...ctx, trx, actor }, projectKey, taskKey, {})
}

/**
 * A person's answers to the questions of plan version `version` (one per question, in order), then the triager's next
 * turn: a run of the triage flow with the previous turn's input (runInput). Human only (DR453). Only the newest
 * version takes answers, once, and only when it asked something (DR326). A triage run still live refuses the start
 * (DR314) and the answers with it, so they always reach a turn that reads them. Without a triage flow the answers are
 * kept and `run` is null.
 */
export async function answerPlan(
  ctx: Ctx,
  projectKey: string,
  taskKey: string,
  version: number,
  i: AnswerInput,
): Promise<{ plan: PlanVersionView; run: FlowRunView | null }> {
  requireHuman(ctx, 'answer the triager')
  validate(AnswerInput, i)
  const answers = i.answers.map((a) => a.trim())
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const task = await findTask(trx, project.id, taskKey, { lock: true })
    const newest = await newestPlan(trx, task.id)
    const plan =
      newest?.version === version
        ? newest
        : await planRows(trx, task.id).where('p.version', '=', version).executeTakeFirst()
    if (!plan) fail('DR201', { kind: 'plan', key: `${task.key} v${version}` })
    const refuse = (reason: string) => fail('DR326', { task: task.key, version, reason })
    if (newest && newest.version !== version) refuse(`v${newest.version} is newer`)
    if (plan.questions.length === 0) refuse('it asks nothing')
    if (plan.answers !== null) refuse('it was answered already')
    if (answers.length !== plan.questions.length) {
      fail('DR101', {
        path: '/answers',
        reason: `has ${answers.length} answers for ${plan.questions.length} questions`,
      })
    }
    const blank = answers.indexOf('')
    if (blank >= 0) fail('DR101', { path: `/answers/${blank}`, reason: 'must not be blank' })
    await trx
      .updateTable('task_plans')
      .set({ answers: JSON.stringify(answers), answered_by: ctx.actor.id, answered_at: sql<Date>`now()` })
      .where('id', '=', plan.id)
      .execute()
    const doc = await latestFlowDocument(trx, project.id, TRIAGE_FLOW)
    let started: FlowRunView | null = null
    if (doc) {
      // startFlowRunIn refuses a second live run only per source key, and a task with no issue link has none; one
      // turn at a time per task is what keeps answers from reaching a turn that already read the plan.
      const live = await newestTriageRun(trx, task.id)
      if (live?.state === 'running') fail('DR314', { flow: TRIAGE_FLOW, source: task.key, run: live.id })
      const input = await runInput(trx, task.id, doc, i.input)
      const id = await startFlowRunIn(trx, ctx.tenantId, ctx.actor.id, project.id, TRIAGE_FLOW, {
        task: task.key,
        input,
      })
      started = await flowRunView({ ...ctx, trx }, projectKey, id)
    }
    const answered = await planRows(trx, task.id).where('p.version', '=', version).executeTakeFirstOrThrow()
    return { plan: planView(answered), run: started }
  })
}

/**
 * Promotes task `taskKey` out of triage: accepts its newest plan version (when it has one not accepted yet) and starts
 * the delivery flow (`flow`, DELIVERY_FLOW by default) on it, in one transaction, so a start the flow refuses leaves
 * the plan unaccepted. Human only (DR453): sending work to delivery is a person's decision, never the triager's.
 *
 * A flow with `requires_link` refuses a task without that link (DR322, whose hint says how to add it). `link`, when
 * given, is added first, so the person who promotes names the issue in the same step. Creating the issue in the
 * tracker is left to the person or to the tracker's own flow: it publishes outside DevRounds, which no promotion
 * should do on its own.
 */
export async function promoteTask(
  ctx: Ctx,
  projectKey: string,
  taskKey: string,
  i: PromoteInput,
): Promise<{ plan: PlanVersionView | null; run: FlowRunView }> {
  requireHuman(ctx, 'promote a triaged task')
  validate(PromoteInput, i)
  const flow = i.flow ?? DELIVERY_FLOW
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const task = await findTask(trx, project.id, taskKey, { lock: true })
    if (task.state === 'done' || task.state === 'cancelled') {
      fail('DR101', { path: '/task', reason: `${task.key} is ${task.state}` })
    }
    if (i.link) await ensureLink(ctx, trx, projectKey, task.key, { kind: i.link.kind, ref: i.link.ref.trim() })
    const newest = await newestPlan(trx, task.id)
    if (newest && newest.accepted_at === null) {
      await trx
        .updateTable('task_plans')
        .set({ accepted_by: ctx.actor.id, accepted_at: sql<Date>`now()` })
        .where('id', '=', newest.id)
        .execute()
    }
    const doc = (await latestFlowDocument(trx, project.id, flow)) ?? fail('DR201', { kind: 'flow', key: flow })
    const input = await runInput(trx, task.id, doc, i.input)
    const id = await startFlowRunIn(trx, ctx.tenantId, ctx.actor.id, project.id, flow, { task: task.key, input })
    const accepted = newest
      ? planView(await planRows(trx, task.id).where('p.version', '=', newest.version).executeTakeFirstOrThrow())
      : null
    return { plan: accepted, run: await flowRunView({ ...ctx, trx }, projectKey, id) }
  })
}

/**
 * Stores a file on task `taskKey` (a screenshot of a bug, a log excerpt). Any member: a person drops it, an agent may
 * attach what it found. At most MAX_ATTACHMENTS per task and MAX_ATTACHMENT_BYTES each (DR101).
 */
export function addAttachment(
  ctx: Ctx,
  projectKey: string,
  taskKey: string,
  i: AttachmentInput,
): Promise<AttachmentView> {
  validate(AttachmentInput, i)
  const name = i.name.trim()
  if (name === '' || /[\\/\p{Cc}]/u.test(name)) {
    fail('DR101', { path: '/name', reason: 'must be a file name without slashes or control characters' })
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(i.content)) fail('DR101', { path: '/content', reason: 'is not base64' })
  const content = Buffer.from(i.content, 'base64')
  if (content.length === 0 || content.length > MAX_ATTACHMENT_BYTES) {
    fail('DR101', { path: '/content', reason: `must be 1 byte to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB` })
  }
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const task = await findTask(trx, project.id, taskKey, { lock: true })
    const { n } = await trx
      .selectFrom('task_attachments')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('task_id', '=', task.id)
      .executeTakeFirstOrThrow()
    if (Number(n) >= MAX_ATTACHMENTS) {
      fail('DR101', { path: '/content', reason: `${task.key} has ${MAX_ATTACHMENTS} attachments, the most it keeps` })
    }
    const { id } = await trx
      .insertInto('task_attachments')
      .values({
        tenant_id: ctx.tenantId,
        task_id: task.id,
        name,
        media_type: i.mediaType,
        size: content.length,
        sha256: createHash('sha256').update(content).digest(),
        created_by: ctx.actor.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await trx
      .insertInto('task_attachment_contents')
      .values({ tenant_id: ctx.tenantId, attachment_id: id, content })
      .execute()
    return attachmentView(await attachmentRows(trx).where('f.id', '=', id).executeTakeFirstOrThrow())
  })
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function findAttachment(trx: Trx, projectKey: string, taskKey: string, id: string) {
  const project = await findProject(trx, projectKey)
  const task = await findTask(trx, project.id, taskKey)
  const row = UUID.test(id)
    ? await attachmentRows(trx).where('f.id', '=', id).where('f.task_id', '=', task.id).executeTakeFirst()
    : undefined
  return row ?? fail('DR201', { kind: 'attachment', key: id })
}

/** One attachment of task `taskKey` with its bytes; DR201 for an id not on that task. */
export function readAttachment(
  ctx: TenantCtx,
  projectKey: string,
  taskKey: string,
  id: string,
): Promise<AttachmentView & { content: Buffer }> {
  return run(ctx, async (trx) => {
    const row = await findAttachment(trx, projectKey, taskKey, id)
    const { content } = await trx
      .selectFrom('task_attachment_contents')
      .select('content')
      .where('attachment_id', '=', row.id)
      .executeTakeFirstOrThrow()
    return { ...attachmentView(row), content }
  })
}

/** Removes an attachment of task `taskKey`. Human only (DR453): what a person dropped stays until a person says so. */
export async function removeAttachment(
  ctx: Ctx,
  projectKey: string,
  taskKey: string,
  id: string,
): Promise<{ removed: string }> {
  requireHuman(ctx, 'remove an attachment')
  return run(ctx, async (trx) => {
    const row = await findAttachment(trx, projectKey, taskKey, id)
    await trx.deleteFrom('task_attachments').where('id', '=', row.id).execute()
    return { removed: row.id }
  })
}
