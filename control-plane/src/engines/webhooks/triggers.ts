import { type Static, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { type Kysely, type Selectable, sql } from 'kysely'
import type { Database, PullRequestsTable, TriggerFireOutcome } from '../../db/schema.ts'
import { DevRoundsError, fail } from '../../errors/error.ts'
import { startFlowRun } from '../../flows/service.ts'
import { openFinding } from '../../planning/findings.ts'
import { type Ctx, findProject, findTask, run, type TenantCtx, type Trx } from '../../planning/resolve.ts'
import { type Issue, parseYamlFile } from '../../yaml-file.ts'
import type { SourceEvent } from './contract.ts'

// Triggers route webhook events to flows (P4 design §2.G 36, §3.G triggers). A trigger of a project matches an event of
// one provider by its event name, optionally its actions, and literal values of its fields; each pull request the
// event concerns is a subject (`<provider>:<owner/name>#<number>`; an event with none is the repository,
// `<provider>:<owner/name>`). A match starts the trigger's flow for the subject's task, with the subject as the flow
// run's source key, so one live run per pull request and flow (DR314 is recorded as outcome `running`; waking a
// running flow on an event is P4-T17's `wait`). Every match is a trigger_fires row, whatever came of it.
//
// The task, by `task`:
// - `linked`: the pull request's task (pull_requests.task_id, set by whoever opened it for a task); none: `no_task`.
// - `finding`: that task, else a finding opened for the subject (planning/findings.ts), linked to the pull request.
// - a task key: that task, for every subject.
//
// Throttle: at most `throttle_per_h` fires per trigger and subject in an hour (throttled ones not counted), so a PR
// that churns cannot start rounds without end. Debounce and event waits come with pr-round (P4-T17).
//
// A trigger acts as the member who last set it (`updated_by`): its flow runs are that member's, which is why only a
// human sets one (DR453). The fields come from the code host, written by whoever can push to or comment on the
// repository; they are matched as literals and only those of a plain shape reach a flow's input (SAFE_INPUT).

const Key = Type.String({ pattern: '^[a-z][a-z0-9-]{0,99}$' })
const FieldName = Type.String({ pattern: '^[A-Za-z0-9_]{1,64}$' })
const FieldValue = Type.String({ maxLength: 200 })

export const TriggerDef = Type.Object(
  {
    key: Key,
    flow: Key,
    on: Type.Object(
      {
        provider: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' }),
        event: Type.String({ pattern: '^[a-z_]{1,64}$' }),
        actions: Type.Optional(Type.Array(Type.String({ pattern: '^[a-z_]{1,64}$' }), { maxItems: 20 })),
        // Every named field must equal the value, or one of the list.
        where: Type.Optional(
          Type.Record(FieldName, Type.Union([FieldValue, Type.Array(FieldValue, { minItems: 1, maxItems: 20 })]), {
            additionalProperties: false,
            maxProperties: 20,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    task: Type.String({ minLength: 1, maxLength: 200 }),
    throttle_per_h: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
    enabled: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

export type TriggerDef = Static<typeof TriggerDef>

export const DEFAULT_THROTTLE_PER_H = 20

function findTriggerIssue(value: unknown): Issue | null {
  const first = Value.Errors(TriggerDef, value).First()
  return first ? { path: first.path || '/', reason: first.message } : null
}

/** Parses a trigger file (YAML); the first problem is DR101 with its path. */
export function parseTriggerFile(text: string): TriggerDef {
  return parseYamlFile<TriggerDef>(text, findTriggerIssue)
}

export type TriggerView = {
  key: string
  flow: string
  on: TriggerDef['on']
  task: string
  throttlePerH: number
  enabled: boolean
  updatedBy: string
  updatedAt: string
  fires24h: number
  lastFire: { at: string; subject: string; outcome: TriggerFireOutcome; errorCode: string | null } | null
}

/**
 * Sets trigger `def.key` of project `projectKey`, replacing it. Human only (DR453). The flow must exist (DR201), and
 * a task key, when `task` names one, must be one of the project's (DR201).
 */
export function putTrigger(ctx: Ctx, projectKey: string, def: unknown): Promise<TriggerView> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'set a trigger' })
  const issue = findTriggerIssue(def)
  if (issue) fail('DR101', issue)
  const d = def as TriggerDef
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const flow = await trx
      .selectFrom('flows')
      .select('id')
      .where('project_id', '=', project.id)
      .where('key', '=', d.flow)
      .executeTakeFirst()
    if (!flow) fail('DR201', { kind: 'flow', key: d.flow })
    if (d.task !== 'linked' && d.task !== 'finding') await findTask(trx, project.id, d.task)
    const values = {
      provider: d.on.provider,
      event: d.on.event,
      actions: d.on.actions ?? [],
      filter: JSON.stringify(d.on.where ?? {}),
      flow_key: d.flow,
      task: d.task,
      throttle_per_h: d.throttle_per_h ?? DEFAULT_THROTTLE_PER_H,
      enabled: d.enabled ?? true,
      updated_by: ctx.actor.id,
    }
    await trx
      .insertInto('triggers')
      .values({ tenant_id: ctx.tenantId, project_id: project.id, key: d.key, ...values })
      .onConflict((oc) => oc.columns(['project_id', 'key']).doUpdateSet({ ...values, updated_at: sql`now()` }))
      .execute()
    return (await triggerViews(trx, project.id)).find((view) => view.key === d.key) as TriggerView
  })
}

async function triggerViews(trx: Trx, projectId: string): Promise<TriggerView[]> {
  const rows = await trx
    .selectFrom('triggers as t')
    .innerJoin('members as m', 'm.id', 't.updated_by')
    .select([
      't.id',
      't.key',
      't.flow_key',
      't.provider',
      't.event',
      't.actions',
      't.filter',
      't.task',
      't.throttle_per_h',
      't.enabled',
      't.updated_at',
      'm.name as updated_by',
    ])
    .select((eb) =>
      eb
        .selectFrom('trigger_fires as f')
        .select((e) => e.fn.countAll<string>().as('n'))
        .whereRef('f.trigger_id', '=', 't.id')
        .where('f.at', '>', sql<Date>`now() - interval '24 hours'`)
        .as('fires24h'),
    )
    .where('t.project_id', '=', projectId)
    .orderBy('t.key')
    .execute()
  const views: TriggerView[] = []
  for (const r of rows) {
    const last = await trx
      .selectFrom('trigger_fires')
      .select(['at', 'subject', 'outcome', 'error_code'])
      .where('trigger_id', '=', r.id)
      .orderBy('at', 'desc')
      .limit(1)
      .executeTakeFirst()
    const where = r.filter as Record<string, string | string[]>
    views.push({
      key: r.key,
      flow: r.flow_key,
      on: {
        provider: r.provider,
        event: r.event,
        ...(r.actions.length > 0 ? { actions: r.actions } : {}),
        ...(Object.keys(where).length > 0 ? { where } : {}),
      },
      task: r.task,
      throttlePerH: r.throttle_per_h,
      enabled: r.enabled,
      updatedBy: r.updated_by,
      updatedAt: new Date(r.updated_at).toISOString(),
      fires24h: Number(r.fires24h ?? 0),
      lastFire: last
        ? {
            at: new Date(last.at).toISOString(),
            subject: last.subject,
            outcome: last.outcome,
            errorCode: last.error_code,
          }
        : null,
    })
  }
  return views
}

/** The project's triggers with their use in the last 24 h and their last fire. */
export function listTriggers(ctx: TenantCtx, projectKey: string): Promise<TriggerView[]> {
  return run(ctx, async (trx) => triggerViews(trx, (await findProject(trx, projectKey)).id))
}

export type PullRow = Selectable<PullRequestsTable>

export type Routed = {
  db: Kysely<Database>
  // webhook_deliveries.id
  deliveryId: string
  provider: string
  projectId: string
  event: SourceEvent
  pulls: PullRow[]
}

// Flow input values of this shape only: identifiers, refs, shas, numbers. A title or a comment never reaches a job's
// argv or env through a template.
const SAFE_INPUT = /^[A-Za-z0-9_.:/#@+-]{0,200}$/
const MAX_INPUT = 50

/** The fields of a pull request a trigger can match and a flow can read. */
function pullFields(pr: PullRow): Record<string, string> {
  return {
    number: String(pr.number),
    state: pr.state,
    ci: pr.ci ?? '',
    review: pr.review ?? '',
    head_sha: pr.head_sha ?? '',
    head_ref: pr.head_ref ?? '',
    base_ref: pr.base_ref ?? '',
    draft: pr.draft === null ? '' : String(pr.draft),
    title: pr.title ?? '',
  }
}

const matches = (where: Record<string, string | string[]>, fields: Record<string, string>) =>
  Object.entries(where).every(([name, want]) => {
    const value = fields[name]
    return value !== undefined && (Array.isArray(want) ? want.includes(value) : want === value)
  })

/**
 * Fires every enabled trigger of the delivery's project that matches its event, once per subject, in `trx`. Returns
 * how many fires were recorded (throttled and failed ones included). A fire that fails (its flow refused the input,
 * a job type gone) rolls back to before it and is recorded as `failed` with the code; the delivery still commits.
 */
export async function routeEvent(trx: Trx, tenantId: string, routed: Routed): Promise<number> {
  const { event } = routed
  const triggers = await trx
    .selectFrom('triggers as t')
    .innerJoin('members as m', 'm.id', 't.updated_by')
    .innerJoin('projects as p', 'p.id', 't.project_id')
    .select(['t.id', 't.flow_key', 't.actions', 't.filter', 't.task', 't.throttle_per_h', 't.updated_by', 'm.kind'])
    .select('p.key as project_key')
    .where('t.project_id', '=', routed.projectId)
    .where('t.provider', '=', routed.provider)
    .where('t.event', '=', event.event)
    .where('t.enabled', '=', true)
    .orderBy('t.key')
    .execute()
  let fires = 0
  for (const trigger of triggers) {
    if (trigger.actions.length > 0 && !trigger.actions.includes(event.action ?? '')) continue
    const base = { ...event.fields, event: event.event, action: event.action ?? '', repo: event.repo ?? '' }
    const subjects =
      routed.pulls.length > 0
        ? routed.pulls.map((pr) => ({ key: `${routed.provider}:${event.repo}#${pr.number}`, pr }))
        : [{ key: `${routed.provider}:${event.repo}`, pr: null }]
    for (const subject of subjects) {
      const fields = { ...base, ...(subject.pr ? pullFields(subject.pr) : {}) }
      if (!matches(trigger.filter as Record<string, string | string[]>, fields)) continue
      await fire(trx, tenantId, routed, trigger, subject, fields)
      fires++
    }
  }
  return fires
}

type TriggerRow = {
  id: string
  flow_key: string
  task: string
  throttle_per_h: number
  updated_by: string
  kind: Ctx['actor']['kind']
  project_key: string
}

async function fire(
  trx: Trx,
  tenantId: string,
  routed: Routed,
  trigger: TriggerRow,
  subject: { key: string; pr: PullRow | null },
  fields: Record<string, string>,
): Promise<void> {
  const record = (
    outcome: TriggerFireOutcome,
    extra: { flowRun?: string; task?: string; error?: DevRoundsError } = {},
  ) =>
    trx
      .insertInto('trigger_fires')
      .values({
        tenant_id: tenantId,
        trigger_id: trigger.id,
        delivery_id: routed.deliveryId,
        subject: subject.key,
        outcome,
        flow_run_id: extra.flowRun ?? null,
        task_id: extra.task ?? null,
        error_code: extra.error?.code ?? null,
        error_data: extra.error ? JSON.stringify(extra.error.data) : null,
      })
      .execute()
      .then(() => undefined)
  const { rows } = await sql<{ n: string }>`
    select count(*) as n from trigger_fires
    where trigger_id = ${trigger.id} and subject = ${subject.key} and outcome <> 'throttled'
      and at > now() - interval '1 hour'`.execute(trx)
  if (Number(rows[0].n) >= trigger.throttle_per_h) return record('throttled')
  const ctx: Ctx = { db: routed.db, tenantId, trx, actor: { id: trigger.updated_by, kind: trigger.kind } }
  // Everything a fire writes (a finding, the pull request's link, the flow run) goes, or none of it.
  await sql`savepoint trigger_fire`.execute(trx)
  const linkedBefore = subject.pr?.task_id ?? null
  try {
    const taskKey = await taskFor(trx, ctx, trigger, subject)
    if (taskKey === null) {
      await sql`release savepoint trigger_fire`.execute(trx)
      return record('no_task')
    }
    const input: Record<string, string> = { subject: subject.key, delivery: routed.deliveryId }
    for (const [name, value] of Object.entries(fields)) {
      if (Object.keys(input).length >= MAX_INPUT) break
      if (SAFE_INPUT.test(value)) input[name] = value
    }
    const view = await startFlowRun(ctx, trigger.project_key, trigger.flow_key, {
      task: taskKey,
      input,
      sourceKey: subject.key,
    })
    await sql`release savepoint trigger_fire`.execute(trx)
    const task = await trx.selectFrom('flow_runs').select('task_id').where('id', '=', view.id).executeTakeFirstOrThrow()
    return record('started', { flowRun: view.id, task: task.task_id })
  } catch (err) {
    if (!(err instanceof DevRoundsError)) throw err
    await sql`rollback to savepoint trigger_fire`.execute(trx)
    if (subject.pr) subject.pr.task_id = linkedBefore
    if (err.code === 'DR314') return record('running', { flowRun: String(err.data.run) })
    return record('failed', { error: err })
  }
}

// The key of the task a fire runs for, or null (`linked` with no linked task).
async function taskFor(
  trx: Trx,
  ctx: Ctx,
  trigger: TriggerRow,
  subject: { key: string; pr: PullRow | null },
): Promise<string | null> {
  if (trigger.task !== 'linked' && trigger.task !== 'finding') return trigger.task
  if (subject.pr?.task_id) {
    const task = await trx
      .selectFrom('tasks')
      .select('key')
      .where('id', '=', subject.pr.task_id)
      .executeTakeFirstOrThrow()
    return task.key
  }
  if (trigger.task === 'linked') return null
  const title = subject.pr?.title ? `${subject.key}: ${subject.pr.title}`.slice(0, 200) : subject.key
  const opened = await openFinding(ctx, trigger.project_key, { sourceKey: subject.key, title })
  if (subject.pr) {
    const task = await trx
      .selectFrom('tasks as t')
      .innerJoin('projects as p', 'p.id', 't.project_id')
      .select('t.id')
      .where('p.key', '=', trigger.project_key)
      .where('t.key', '=', opened.key)
      .executeTakeFirstOrThrow()
    await trx.updateTable('pull_requests').set({ task_id: task.id }).where('id', '=', subject.pr.id).execute()
    subject.pr.task_id = task.id
  }
  return opened.key
}
