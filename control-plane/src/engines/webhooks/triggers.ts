import { type Static, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { type Kysely, sql } from 'kysely'
import type { Database, TriggerFireOutcome } from '../../db/schema.ts'
import { DevRoundsError, fail } from '../../errors/error.ts'
import { startFlowRun } from '../../flows/service.ts'
import { openFinding } from '../../planning/findings.ts'
import { type Ctx, findProject, findTask, run, type TenantCtx, type Trx } from '../../planning/resolve.ts'
import type { SchedulerLog } from '../../scheduler/scheduler.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { type Issue, parseYamlFile } from '../../yaml-file.ts'
import type { SourceEvent } from './contract.ts'
import { type PullRow, pullFields, pullSubject, safeInput } from './fields.ts'

// Triggers route webhook events to flows (P4 design §2.G 36, §3.G triggers). A trigger of a project matches an event of
// one provider by its event name, optionally its actions, and literal values of its fields; each pull request the
// event concerns is a subject (`<provider>:<owner/name>#<number>`; an event with none is the repository,
// `<provider>:<owner/name>`). A match starts the trigger's flow for the subject's task, with the subject as the flow
// run's source key, so one live run per pull request and flow. Every match is a trigger_fires row, whatever came of it.
//
// Pending fires (P4-T17): a trigger with `debounce_s` records its fire `pending` until debounce_s later, and a fire
// that meets a live run of its flow for the subject (DR314) waits `pending` until that run ends. The newest pending
// fire of a flow and subject supersedes the older ones (`superseded`): a burst of events, or the events that came
// during a round, start one run, on the latest event's fields and the pull request as it is then. The scheduler tick
// starts due ones (fireDueTriggers); a wait with wake_on_fire ends on one (flows/engine.ts), so a round that waits
// to recheck yields to the new event.
//
// The task, by `task`:
// - `linked`: the pull request's task (pull_requests.task_id, set by whoever opened it for a task); none: `no_task`.
// - `finding`: that task, else a finding opened for the subject (planning/findings.ts), linked to the pull request.
// - a task key: that task, for every subject.
//
// Throttle: at most `throttle_per_h` fires of the trigger's flow per subject in an hour, whichever trigger made them
// (throttled and superseded ones not counted), so a PR that churns cannot start rounds without end. A fire over the
// limit is `throttled` when a pending fire of the flow will start a run for the subject anyway; otherwise it waits
// `pending` until the hour frees one, so the last event of a PR always gets its run (F-0110).
//
// A trigger acts as the member who last set it (`updated_by`): its flow runs are that member's, which is why only a
// human sets one (DR453). The fields come from the code host, written by whoever can push to or comment on the
// repository; they are matched as literals and only those of a plain shape reach a flow's input (fields.ts safeInput).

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
    debounce_s: Type.Optional(Type.Integer({ minimum: 0, maximum: 3600 })),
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
  debounceS: number
  enabled: boolean
  updatedBy: string
  updatedAt: string
  // The flow's latest version, the one a fire starts (null: no version of it is stored).
  flowVersion: number | null
  fires24h: number
  // Fires waiting for their debounce or for a live run of the flow to end.
  pending: number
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
      .where('deleted_at', 'is', null)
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
      debounce_s: d.debounce_s ?? 0,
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
      't.debounce_s',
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
    .select((eb) =>
      eb
        .selectFrom('trigger_fires as f')
        .select((e) => e.fn.countAll<string>().as('n'))
        .whereRef('f.trigger_id', '=', 't.id')
        .where('f.outcome', '=', 'pending')
        .as('pending'),
    )
    .select((eb) =>
      eb
        .selectFrom('flows as fl')
        .select((e) => e.fn.max('fl.version').as('v'))
        .whereRef('fl.project_id', '=', 't.project_id')
        .whereRef('fl.key', '=', 't.flow_key')
        .as('flow_version'),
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
      debounceS: r.debounce_s,
      enabled: r.enabled,
      updatedBy: r.updated_by,
      updatedAt: new Date(r.updated_at).toISOString(),
      flowVersion: r.flow_version ?? null,
      fires24h: Number(r.fires24h ?? 0),
      pending: Number(r.pending ?? 0),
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

/**
 * Pauses or resumes trigger `key` without setting it again (P5-T41). Pausing keeps `updated_by`, the member its flow
 * runs act as, and any member may pause: it only stops runs. Resuming starts runs again, so it is a human's like
 * `trigger set` (DR453) and the runs then act as that human: the member who set it may have paused it on purpose, and
 * someone else turning it back on must not act in their name. Recorded in the project history.
 */
export function setTriggerEnabled(ctx: Ctx, projectKey: string, key: string, enabled: boolean): Promise<TriggerView> {
  if (enabled && ctx.actor.kind !== 'human') fail('DR453', { action: 'resume a trigger' })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    if (enabled) await ensureMemberActive(trx, ctx.actor.id)
    const row = await trx
      .updateTable('triggers')
      .set(enabled ? { enabled, updated_by: ctx.actor.id, updated_at: sql<Date>`now()` } : { enabled })
      .where('project_id', '=', project.id)
      .where('key', '=', key)
      .returning('id')
      .executeTakeFirst()
    if (!row) fail('DR201', { kind: 'trigger', key })
    await trx
      .insertInto('plan_events')
      .values({
        tenant_id: ctx.tenantId,
        project_id: project.id,
        actor_id: ctx.actor.id,
        kind: enabled ? 'trigger_resumed' : 'trigger_paused',
        data: JSON.stringify(ctx.via ? { trigger: key, via: ctx.via } : { trigger: key }),
      })
      .execute()
    return (await triggerViews(trx, project.id)).find((view) => view.key === key) as TriggerView
  })
}

// A member is active while it can still sign in: a web login (`devrounds-admin login remove` clears it) or an API
// token not revoked (`devrounds-admin token revoke`). Members are never deleted, so one left with neither is a removed
// one, and a trigger must not start runs, or come back on, in its name. DR201 names it as an active member not found.
async function ensureMemberActive(trx: Trx, memberId: string): Promise<void> {
  const member = await trx
    .selectFrom('members as m')
    .select([
      'm.name',
      (eb) =>
        eb
          .or([
            eb('m.user_id', 'is not', null),
            eb.exists(
              eb
                .selectFrom('api_tokens as k')
                .select('k.id')
                .whereRef('k.member_id', '=', 'm.id')
                .where('k.revoked_at', 'is', null),
            ),
          ])
          .as('active'),
    ])
    .where('m.id', '=', memberId)
    .executeTakeFirst()
  if (!member?.active) fail('DR201', { kind: 'active member', key: member?.name ?? memberId })
}

export type TriggerFireView = {
  id: string
  at: string
  subject: string
  outcome: TriggerFireOutcome
  errorCode: string | null
  errorData: unknown
  // A pending fire's: when it starts, unless a newer one supersedes it or a live run of the flow holds it.
  dueAt: string | null
  delivery: { event: string; action: string | null; repo: string | null }
  task: string | null
  flowRun: { id: string; version: number; state: string } | null
}

// The detail screen's numbers over the last `days` days (cx-env's trigger stats route). Every fire row is one event the
// trigger matched (`occurrences`, superseded ones included); `total` leaves out the superseded ones, which a later fire
// of the same burst stands for. Latency runs from the code host's delivery reaching DevRounds to the run it started.
export type TriggerStats = {
  days: number
  total: number
  occurrences: number
  byOutcome: Partial<Record<TriggerFireOutcome, number>>
  // One bucket per day, oldest first, the last one ending now.
  perDay: { start: number; counts: Partial<Record<TriggerFireOutcome, number>> }[]
  latencyP50Ms: number | null
  latencyP90Ms: number | null
  runOutcomes: Record<string, number>
  // The newest delivery of the trigger's event in the project, and when the next pending fire is due.
  lastEventAt: string | null
  nextDueAt: string | null
}

export type TriggerDetail = { trigger: TriggerView; fires: TriggerFireView[]; stats: TriggerStats }

const DAY_MS = 86_400_000

/** The `q` quantile of ascending `sorted` (nearest rank), null when empty. */
function quantile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] ?? null
}

async function triggerStats(trx: Trx, projectId: string, trigger: TriggerView, days: number): Promise<TriggerStats> {
  const now = Date.now()
  const from = now - days * DAY_MS
  const rows = await trx
    .selectFrom('trigger_fires as f')
    .innerJoin('triggers as t', 't.id', 'f.trigger_id')
    .innerJoin('webhook_deliveries as d', 'd.id', 'f.delivery_id')
    .leftJoin('flow_runs as r', 'r.id', 'f.flow_run_id')
    .select(['f.outcome', 'f.at', 'd.received_at', 'r.started_at', 'r.state as run_state'])
    .where('t.project_id', '=', projectId)
    .where('t.key', '=', trigger.key)
    .where('f.at', '>', new Date(from))
    .execute()
  const byOutcome: TriggerStats['byOutcome'] = {}
  const runOutcomes: Record<string, number> = {}
  const perDay: TriggerStats['perDay'] = Array.from({ length: days }, (_, i) => ({
    start: from + i * DAY_MS,
    counts: {},
  }))
  const latencies: number[] = []
  for (const r of rows) {
    byOutcome[r.outcome] = (byOutcome[r.outcome] ?? 0) + 1
    const bucket = perDay[Math.min(days - 1, Math.floor((new Date(r.at).getTime() - from) / DAY_MS))]
    if (bucket) bucket.counts[r.outcome] = (bucket.counts[r.outcome] ?? 0) + 1
    if (r.run_state) runOutcomes[r.run_state] = (runOutcomes[r.run_state] ?? 0) + 1
    if (r.started_at) latencies.push(Math.max(0, new Date(r.started_at).getTime() - new Date(r.received_at).getTime()))
  }
  latencies.sort((a, b) => a - b)
  const last = await trx
    .selectFrom('webhook_deliveries')
    .select((eb) => eb.fn.max('received_at').as('at'))
    .where('project_id', '=', projectId)
    .where('provider', '=', trigger.on.provider)
    .where('event', '=', trigger.on.event)
    .executeTakeFirst()
  const due = await trx
    .selectFrom('trigger_fires as f')
    .innerJoin('triggers as t', 't.id', 'f.trigger_id')
    .select((eb) => eb.fn.min('f.due_at').as('at'))
    .where('t.project_id', '=', projectId)
    .where('t.key', '=', trigger.key)
    .where('f.outcome', '=', 'pending')
    .executeTakeFirst()
  return {
    days,
    total: rows.length - (byOutcome.superseded ?? 0),
    occurrences: rows.length,
    byOutcome,
    perDay,
    latencyP50Ms: quantile(latencies, 0.5),
    latencyP90Ms: quantile(latencies, 0.9),
    runOutcomes,
    lastEventAt: last?.at ? new Date(last.at).toISOString() : null,
    nextDueAt: due?.at ? new Date(due.at).toISOString() : null,
  }
}

/** One trigger with its newest `limit` fires and its numbers over `days` days; DR201 for a key the project lacks. */
export function getTrigger(
  ctx: TenantCtx,
  projectKey: string,
  key: string,
  limit: number,
  days = 14,
): Promise<TriggerDetail> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const trigger = (await triggerViews(trx, project.id)).find((view) => view.key === key)
    if (!trigger) fail('DR201', { kind: 'trigger', key })
    const rows = await trx
      .selectFrom('trigger_fires as f')
      .innerJoin('triggers as t', 't.id', 'f.trigger_id')
      .innerJoin('webhook_deliveries as d', 'd.id', 'f.delivery_id')
      .leftJoin('tasks as k', 'k.id', 'f.task_id')
      .leftJoin('flow_runs as r', 'r.id', 'f.flow_run_id')
      .leftJoin('flows as fl', 'fl.id', 'r.flow_id')
      .select([
        'f.id',
        'f.at',
        'f.subject',
        'f.outcome',
        'f.error_code',
        'f.error_data',
        'f.due_at',
        'd.event',
        'd.action',
        'd.repo',
        'k.key as task',
        'r.id as run_id',
        'r.state as run_state',
        'fl.version as run_version',
      ])
      .where('t.project_id', '=', project.id)
      .where('t.key', '=', key)
      .orderBy('f.at', 'desc')
      .orderBy('f.id', 'desc')
      .limit(limit)
      .execute()
    const fires = rows.map(
      (r): TriggerFireView => ({
        id: r.id,
        at: new Date(r.at).toISOString(),
        subject: r.subject,
        outcome: r.outcome,
        errorCode: r.error_code,
        errorData: r.error_data ?? null,
        dueAt: r.due_at ? new Date(r.due_at).toISOString() : null,
        delivery: { event: r.event, action: r.action, repo: r.repo },
        task: r.task,
        flowRun:
          r.run_id && r.run_state && r.run_version !== null
            ? { id: r.run_id, version: r.run_version, state: r.run_state }
            : null,
      }),
    )
    return { trigger, fires, stats: await triggerStats(trx, project.id, trigger, days) }
  })
}

/**
 * "Disparar agora" of the trigger's screen: fires the trigger once more for the subject of its newest event, as a
 * pending fire due now that the scheduler's next tick starts (fireDueTriggers) with the pull request's fields as they
 * are then. A DevRounds trigger listens to code host events, so there is no empty input to fire with as in cx-env:
 * replaying the newest event is what a person means. Human only (DR453); DR338 while the trigger is paused, DR339 when
 * it never matched an event.
 */
export function fireTriggerNow(ctx: Ctx, projectKey: string, key: string): Promise<{ fire: string; subject: string }> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'fire a trigger' })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const trigger = await trx
      .selectFrom('triggers')
      .select(['id', 'enabled'])
      .where('project_id', '=', project.id)
      .where('key', '=', key)
      .executeTakeFirst()
    if (!trigger) fail('DR201', { kind: 'trigger', key })
    if (!trigger.enabled) fail('DR338', { trigger: key })
    await ensureMemberActive(trx, ctx.actor.id)
    const last = await trx
      .selectFrom('trigger_fires')
      .select(['delivery_id', 'subject', 'input', 'pull_request_id'])
      .where('trigger_id', '=', trigger.id)
      .orderBy('at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst()
    if (!last) fail('DR339', { trigger: key })
    // A fire that started at once kept neither its input nor its pull request: the subject names the pull request
    // (`github:owner/repo#12`, pullSubject) and the flow gets the subject and delivery, as routeEvent gives them.
    const number = /^[^:]+:(.+)#(\d+)$/.exec(last.subject)
    const pr =
      last.pull_request_id ??
      (number
        ? ((
            await trx
              .selectFrom('pull_requests')
              .select('id')
              .where('project_id', '=', project.id)
              .where('repo', '=', number[1])
              .where('number', '=', Number(number[2]))
              .executeTakeFirst()
          )?.id ?? null)
        : null)
    const input = (last.input as Record<string, string> | null) ?? { subject: last.subject, delivery: last.delivery_id }
    const fired = await trx
      .insertInto('trigger_fires')
      .values({
        tenant_id: ctx.tenantId,
        trigger_id: trigger.id,
        delivery_id: last.delivery_id,
        subject: last.subject,
        outcome: 'pending',
        due_at: sql<Date>`now()`,
        input: JSON.stringify(input),
        pull_request_id: pr,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await trx
      .insertInto('plan_events')
      .values({
        tenant_id: ctx.tenantId,
        project_id: project.id,
        actor_id: ctx.actor.id,
        kind: 'trigger_fired',
        data: JSON.stringify({ trigger: key, subject: last.subject }),
      })
      .execute()
    return { fire: fired.id, subject: last.subject }
  })
}

export type Routed = {
  db: Kysely<Database>
  // webhook_deliveries.id
  deliveryId: string
  provider: string
  projectId: string
  event: SourceEvent
  pulls: PullRow[]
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
    .select(TRIGGER_COLUMNS)
    .select(['t.actions', 't.filter'])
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
        ? routed.pulls.map((pr) => ({ key: pullSubject(routed.provider, event.repo as string, pr.number), pr }))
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

const TRIGGER_COLUMNS = [
  't.id',
  't.project_id',
  't.flow_key',
  't.task',
  't.throttle_per_h',
  't.debounce_s',
  't.updated_by',
  'm.kind',
  'p.key as project_key',
] as const

type TriggerRow = {
  id: string
  project_id: string
  flow_key: string
  task: string
  throttle_per_h: number
  debounce_s: number
  updated_by: string
  kind: Ctx['actor']['kind']
  project_key: string
}

type Subject = { key: string; pr: PullRow | null }

type Fired = { outcome: TriggerFireOutcome; flowRun?: string; task?: string; error?: DevRoundsError }

const fireColumns = (fired: Fired) => ({
  outcome: fired.outcome,
  flow_run_id: fired.flowRun ?? null,
  task_id: fired.task ?? null,
  error_code: fired.error?.code ?? null,
  error_data: fired.error ? JSON.stringify(fired.error.data) : null,
})

async function fire(
  trx: Trx,
  tenantId: string,
  routed: Routed,
  trigger: TriggerRow,
  subject: Subject,
  fields: Record<string, string>,
): Promise<void> {
  const base = { tenant_id: tenantId, trigger_id: trigger.id, delivery_id: routed.deliveryId, subject: subject.key }
  const record = (fired: Fired) =>
    trx
      .insertInto('trigger_fires')
      .values({ ...base, ...fireColumns(fired) })
      .execute()
      .then(() => undefined)
  // The fires counted toward the throttle, and when the oldest of them leaves the hour.
  const { rows } = await sql<{ n: string; frees_in_s: string | null }>`
    select count(*) as n, extract(epoch from min(f.at) + interval '1 hour' - now()) as frees_in_s
    from trigger_fires f join triggers t on t.id = f.trigger_id
    where t.project_id = ${trigger.project_id} and t.flow_key = ${trigger.flow_key} and f.subject = ${subject.key}
      and f.outcome not in ('throttled', 'superseded') and f.at > now() - interval '1 hour'`.execute(trx)
  const throttled = Number(rows[0].n) >= trigger.throttle_per_h
  const input = safeInput({ subject: subject.key, delivery: routed.deliveryId }, fields)
  // Pending until due_at: the newest pending fire of the flow and subject is the one that starts it.
  const hold = async (delayS: number) => {
    await trx
      .updateTable('trigger_fires')
      .set({ outcome: 'superseded' })
      .where('outcome', '=', 'pending')
      .where('subject', '=', subject.key)
      .where('trigger_id', 'in', (eb) =>
        eb
          .selectFrom('triggers')
          .select('id')
          .where('project_id', '=', trigger.project_id)
          .where('flow_key', '=', trigger.flow_key),
      )
      .execute()
    await trx
      .insertInto('trigger_fires')
      .values({
        ...base,
        outcome: 'pending',
        due_at: sql<Date>`now() + make_interval(secs => ${delayS})`,
        input: JSON.stringify(input),
        pull_request_id: subject.pr?.id ?? null,
      })
      .execute()
  }
  if (throttled) {
    // A pending fire of the flow for the subject starts a run on the pull request as it is then, so this event is
    // carried by it. With none, dropping this one would lose the event: a red suite after green ones spent the hour
    // got no round until the next event (F-0110). It waits instead until the oldest counted fire leaves the hour.
    const pending = await trx
      .selectFrom('trigger_fires as f')
      .innerJoin('triggers as t', 't.id', 'f.trigger_id')
      .select('f.id')
      .where('f.outcome', '=', 'pending')
      .where('f.subject', '=', subject.key)
      .where('t.project_id', '=', trigger.project_id)
      .where('t.flow_key', '=', trigger.flow_key)
      .executeTakeFirst()
    if (pending) return record({ outcome: 'throttled' })
    return hold(Math.max(1, Math.ceil(Number(rows[0].frees_in_s ?? 1))))
  }
  if (trigger.debounce_s > 0) return hold(trigger.debounce_s)
  const ctx: Ctx = { db: routed.db, tenantId, trx, actor: { id: trigger.updated_by, kind: trigger.kind } }
  const fired = await startFor(trx, ctx, trigger, subject, input)
  // Due at once: it starts as soon as the live run ends (endFlowRun notifies the scheduler).
  if (fired.outcome === 'running') return hold(0)
  return record(fired)
}

// Starts the trigger's flow for the subject's task with `input`. Everything it writes (a finding, the pull request's
// link, the flow run) goes, or none of it: a refusal rolls back to before it and comes back as `failed` with the
// error, a live run of the flow for the subject as `running`.
async function startFor(trx: Trx, ctx: Ctx, trigger: TriggerRow, subject: Subject, input: Record<string, string>) {
  await sql`savepoint trigger_fire`.execute(trx)
  const linkedBefore = subject.pr?.task_id ?? null
  try {
    await ensureMemberActive(trx, trigger.updated_by)
    const taskKey = await taskFor(trx, ctx, trigger, subject)
    if (taskKey === null) {
      await sql`release savepoint trigger_fire`.execute(trx)
      return { outcome: 'no_task' } satisfies Fired
    }
    const view = await startFlowRun(ctx, trigger.project_key, trigger.flow_key, {
      task: taskKey,
      input,
      sourceKey: subject.key,
    })
    await sql`release savepoint trigger_fire`.execute(trx)
    const task = await trx.selectFrom('flow_runs').select('task_id').where('id', '=', view.id).executeTakeFirstOrThrow()
    return { outcome: 'started', flowRun: view.id, task: task.task_id } satisfies Fired
  } catch (err) {
    if (!(err instanceof DevRoundsError)) throw err
    await sql`rollback to savepoint trigger_fire`.execute(trx)
    if (subject.pr) subject.pr.task_id = linkedBefore
    if (err.code === 'DR314') return { outcome: 'running', flowRun: String(err.data.run) } satisfies Fired
    return { outcome: 'failed', error: err } satisfies Fired
  }
}

/**
 * Starts every pending trigger fire due at `now` whose flow has no live run for its subject, each in its own
 * transaction, and returns how many were settled (started, no_task, failed). The input is the one the fire was given
 * with the pull request's fields as they are now, so a debounced fire sees the state the burst left. The scheduler
 * runs it in every tick after the waits (a wait woken by a fire ends its run first). Rows come from due_trigger_fires
 * (0044) across tenants; each fire is locked with skip locked and checked again inside its tenant. A fire that meets a
 * run started meanwhile stays pending for that run.
 */
export async function fireDueTriggers(db: Kysely<Database>, now: Date, log: SchedulerLog): Promise<number> {
  const { rows } = await sql<{ tenant_id: string; fire_id: string }>`
    select tenant_id, fire_id from due_trigger_fires(${now})`.execute(db)
  let settled = 0
  for (const row of rows) {
    try {
      const done = await withTenant(db, row.tenant_id, async (trx) => {
        const pending = await trx
          .selectFrom('trigger_fires')
          .select(['id', 'trigger_id', 'subject', 'input', 'pull_request_id'])
          .where('id', '=', row.fire_id)
          .where('outcome', '=', 'pending')
          .forUpdate()
          .skipLocked()
          .executeTakeFirst()
        if (!pending) return false
        const trigger = await trx
          .selectFrom('triggers as t')
          .innerJoin('members as m', 'm.id', 't.updated_by')
          .innerJoin('projects as p', 'p.id', 't.project_id')
          .select(TRIGGER_COLUMNS)
          .where('t.id', '=', pending.trigger_id)
          .executeTakeFirstOrThrow()
        const pr = pending.pull_request_id
          ? await trx
              .selectFrom('pull_requests')
              .selectAll()
              .where('id', '=', pending.pull_request_id)
              .executeTakeFirstOrThrow()
          : null
        const given = pending.input as Record<string, string>
        const input = pr
          ? safeInput({ subject: given.subject, delivery: given.delivery }, { ...given, ...pullFields(pr) })
          : given
        const ctx: Ctx = { db, tenantId: row.tenant_id, trx, actor: { id: trigger.updated_by, kind: trigger.kind } }
        const fired = await startFor(trx, ctx, trigger, { key: pending.subject, pr }, input)
        if (fired.outcome === 'running') return false
        await trx.updateTable('trigger_fires').set(fireColumns(fired)).where('id', '=', pending.id).execute()
        return true
      })
      if (done) settled++
    } catch (err) {
      // The database, usually; the fire is still pending, so the next tick tries again.
      log.error({ err, fire: row.fire_id }, 'trigger fire failed')
    }
  }
  return settled
}

// The key of the task a fire runs for, or null (`linked` with no linked task).
async function taskFor(trx: Trx, ctx: Ctx, trigger: TriggerRow, subject: Subject): Promise<string | null> {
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
