import { type Static, Type } from '@sinclair/typebox'
import { type Kysely, type Selectable, sql } from 'kysely'
import type { Database, FlowRunState, JobState, SchedulesTable } from '../db/schema.ts'
import { DevRoundsError, explain, fail } from '../errors/error.ts'
import { FlowRunInput, flowPin, startFlowRunIn } from '../flows/service.ts'
import { resolver } from '../jobs/enqueue.ts'
import { recordOpsEvent } from '../planning/ops-event.ts'
import { type Ctx, findProject, findTask, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { withTenant } from '../tenancy/scope.ts'
import { validate } from '../validate.ts'
import { notifyScheduler } from './notify.ts'
import type { SchedulerLog } from './scheduler.ts'

const INT_MAX = 2147483647
// Lower than a minute would only pile up jobs: the tick that fires them runs on a poll of seconds.
const MIN_EVERY_S = 60

/** What `PUT /schedules/:schedule` takes. It replaces the whole definition: an omitted `queue` is `default`, an omitted
 * `machine` is any machine, an omitted `enabled` is true. Exactly one of `everyS` and `dailyAt`. It fires either a job
 * (`jobType` in `cwd`, on `queue` and `machine`) or a run of flow `flow` for task `task` with `input` (P4-T22). */
export const ScheduleSettings = Type.Object(
  {
    jobType: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
    flow: Type.Optional(Type.String({ pattern: '^[a-z][a-z0-9-]{0,99}$' })),
    // The version of `flow` the schedule fires, the latest when omitted. Fires start only that version: after a
    // `flow set` they are refused (DR330) until the schedule is put again, so a schedule never runs, as the member who
    // put it, a flow that member did not see.
    flowVersion: Type.Optional(Type.Integer({ minimum: 1, maximum: INT_MAX })),
    task: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    input: FlowRunInput.properties.input,
    queue: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    machine: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    everyS: Type.Optional(Type.Integer({ minimum: MIN_EVERY_S, maximum: INT_MAX })),
    // Wall clock of the tenant time zone.
    dailyAt: Type.Optional(Type.String({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' })),
    enabled: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

export type ScheduleSettings = Static<typeof ScheduleSettings>

export type ScheduleView = {
  key: string
  // Null on a flow schedule.
  jobType: string | null
  // The definition PUT /schedules/:schedule replaces, so a caller can send it back with one field changed (the web
  // view's pause and resume). `machine` null: any machine. A flow schedule has no cwd, queue or machine.
  cwd: string | null
  queue: string | null
  machine: string | null
  // A flow schedule's flow, the task its runs are for and their input; null on a job schedule.
  flow: string | null
  // The pinned version of `flow`; null on a job schedule.
  flowVersion: number | null
  task: string | null
  input: Record<string, string> | null
  every: number | null
  // HH:MM in the tenant time zone.
  dailyAt: string | null
  enabled: boolean
  nextDueAt: Date
  timeZone: string
  lastJob: { id: string; state: JobState } | null
  lastFlowRun: { id: string; state: FlowRunState } | null
}

type Timing = { every_s: number | null; daily_at: string | null }

/**
 * The first fire time after `after`. `every_s` counts from `after`; `daily_at` is the next HH:MM strictly after it on
 * the wall clock of `timezone`, worked out in SQL so the zone's rules (daylight saving included) apply: the day is
 * added to the local time, not to the instant.
 */
export async function nextDue(trx: Trx, schedule: Timing, after: Date, timezone: string): Promise<Date> {
  if (schedule.every_s !== null) return new Date(after.getTime() + schedule.every_s * 1000)
  const { rows } = await sql<{ due: Date }>`
    with local as (
      select date_trunc('day', ${after}::timestamptz at time zone ${timezone}::text) + ${schedule.daily_at}::time as at
    )
    select (case when (at at time zone ${timezone}::text) > ${after}::timestamptz then at else at + interval '1 day' end)
      at time zone ${timezone}::text as due
    from local`.execute(trx)
  return rows[0].due
}

async function tenantTimezone(trx: Trx, tenantId: string): Promise<string> {
  const { timezone } = await trx
    .selectFrom('tenants')
    .select('timezone')
    .where('id', '=', tenantId)
    .executeTakeFirstOrThrow()
  return timezone
}

/**
 * Fires every enabled schedule due at `now`, each in its own transaction, and returns how many made a job or started
 * a flow run (fireFlow). The
 * scheduler runs it in every tick. A schedule whose previous job is still open fires nothing (the clock moves on, so
 * runs never pile up behind a slow one). The next fire is counted from `now`, not from the missed time, so a schedule
 * missed several times while serve was down fires once.
 *
 * The rows come from due_schedules (0014) across tenants; each is locked with skip locked and checked again inside its
 * tenant, so two ticks at once (or a tick of another serve) fire a schedule once.
 */
export async function fireDueSchedules(db: Kysely<Database>, now: Date, log: SchedulerLog): Promise<number> {
  const { rows } = await sql<{ tenant_id: string; schedule_id: string }>`
    select tenant_id, schedule_id from due_schedules(${now})`.execute(db)
  let fired = 0
  for (const row of rows) {
    try {
      if (await withTenant(db, row.tenant_id, (trx) => fireOne(trx, row.tenant_id, row.schedule_id, now, log))) fired++
    } catch (err) {
      // The database, usually; the schedule is still due, so the next tick tries again.
      log.error({ err, schedule: row.schedule_id }, 'schedule fire failed')
    }
  }
  return fired
}

async function fireOne(trx: Trx, tenantId: string, scheduleId: string, now: Date, log: SchedulerLog): Promise<boolean> {
  const schedule = await trx
    .selectFrom('schedules')
    .selectAll()
    .where('id', '=', scheduleId)
    .where('enabled', '=', true)
    .where('next_due_at', '<=', now)
    .forUpdate()
    .skipLocked()
    .executeTakeFirst()
  if (!schedule) return false
  const nextDueAt = await nextDue(trx, schedule, now, await tenantTimezone(trx, tenantId))
  if (schedule.flow_key !== null) return fireFlow(trx, tenantId, schedule, nextDueAt, log)
  const previous =
    schedule.last_job_id === null
      ? undefined
      : await trx.selectFrom('jobs').select('state').where('id', '=', schedule.last_job_id).executeTakeFirst()
  if (previous?.state === 'open') {
    await trx.updateTable('schedules').set({ next_due_at: nextDueAt }).where('id', '=', scheduleId).execute()
    log.warn({ schedule: scheduleId, job: schedule.last_job_id }, 'schedule skipped; its previous job is still open')
    return false
  }
  // A job pinned to a revoked machine could never run and would stay open, blocking every later fire.
  if (schedule.machine_id !== null) {
    const machine = await trx
      .selectFrom('machines')
      .select('revoked_at')
      .where('id', '=', schedule.machine_id)
      .executeTakeFirst()
    if (machine?.revoked_at) {
      await trx.updateTable('schedules').set({ next_due_at: nextDueAt }).where('id', '=', scheduleId).execute()
      log.warn(
        { schedule: scheduleId, machine: schedule.machine_id },
        'schedule skipped; the machine it is pinned to is revoked',
      )
      return false
    }
  }
  const job = await insertScheduledJob(trx, tenantId, schedule, schedule.created_by)
  await trx
    .updateTable('schedules')
    .set({ last_job_id: job.id, next_due_at: nextDueAt })
    .where('id', '=', scheduleId)
    .execute()
  await notifyScheduler(trx, tenantId)
  return true
}

// The job of one fire of a job schedule and its first run, made by member `createdBy`.
async function insertScheduledJob(
  trx: Trx,
  tenantId: string,
  schedule: ScheduleRow,
  createdBy: string,
): Promise<{ id: string; runId: string }> {
  const job = await trx
    .insertInto('jobs')
    .values({
      tenant_id: tenantId,
      project_id: schedule.project_id,
      // A job schedule has all three (the target check of 0052).
      job_type_id: schedule.job_type_id as string,
      queue_id: schedule.queue_id as string,
      machine_id: schedule.machine_id,
      cwd: schedule.cwd as string,
      created_by: createdBy,
      schedule_id: schedule.id,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  const firstRun = await trx
    .insertInto('runs')
    .values({
      tenant_id: tenantId,
      project_id: schedule.project_id,
      job_id: job.id,
      job_type_id: schedule.job_type_id as string,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return { id: job.id, runId: firstRun.id }
}

type ScheduleRow = Selectable<SchedulesTable>

/**
 * A flow schedule's fire: a run of its flow for its task, started in this transaction (so it moves until its first
 * wait, as `flow run` does), as the schedule's creator. While the run the previous fire started is still running it
 * starts nothing, as a job schedule waits on its open job. A start the flow refuses (DR314: a run of that flow and
 * source key started some other way is running; a flow or job type deleted since; DR330: the flow changed since the
 * schedule was put) is rolled back and logged, and the
 * clock moves on either way, so one bad fire never repeats on every tick.
 */
async function fireFlow(
  trx: Trx,
  tenantId: string,
  schedule: ScheduleRow,
  nextDueAt: Date,
  log: SchedulerLog,
): Promise<boolean> {
  const moveClock = (lastFlowRun?: string) =>
    trx
      .updateTable('schedules')
      .set({ next_due_at: nextDueAt, ...(lastFlowRun && { last_flow_run_id: lastFlowRun }) })
      .where('id', '=', schedule.id)
      .execute()
  const previous =
    schedule.last_flow_run_id === null
      ? undefined
      : await trx.selectFrom('flow_runs').select('state').where('id', '=', schedule.last_flow_run_id).executeTakeFirst()
  if (previous?.state === 'running') {
    await moveClock()
    log.warn({ schedule: schedule.id, flowRun: schedule.last_flow_run_id }, 'schedule skipped; its flow run is running')
    return false
  }
  const task = await trx
    .selectFrom('tasks')
    .select('key')
    .where('id', '=', schedule.task_id as string)
    .executeTakeFirstOrThrow()
  await sql`savepoint schedule_flow`.execute(trx)
  try {
    const id = await startFlowRunIn(
      trx,
      tenantId,
      schedule.created_by,
      schedule.project_id,
      schedule.flow_key as string,
      {
        task: task.key,
        input: (schedule.input ?? {}) as Record<string, string>,
      },
      schedule.flow_id as string,
    )
    await sql`release savepoint schedule_flow`.execute(trx)
    await moveClock(id)
    return true
  } catch (err) {
    if (!(err instanceof DevRoundsError)) throw err
    await sql`rollback to savepoint schedule_flow`.execute(trx)
    await moveClock()
    log.warn(
      { schedule: schedule.id, code: err.code, reason: explain(err.code, err.data).text },
      'schedule skipped; its flow did not start',
    )
    return false
  }
}

// Schedules a patrol owns (patrols/service.ts): only arming and disarming the patrol put them, so what a person armed
// is what fires, and fires as that person.
export const PATROL_SCHEDULE_PREFIX = 'patrol:'

export type FiredSchedule = {
  schedule: ScheduleView
  // What the fire made: a job and its first run, or a flow run.
  job: { id: string; runId: string } | null
  flowRun: string | null
}

/**
 * Fires schedule `key` now, once, as the clock would: a job schedule makes its job, a flow schedule starts its flow run
 * (startFlowRunIn, which refuses with DR314 or DR330 as a clock fire would be). The clock is not moved, so the next due
 * fire stays where it was, and a paused schedule may be fired too (pausing stops the clock, not a person). Where a clock
 * fire would skip silently (its previous job still open, its flow run still running, its machine revoked), a person's
 * fire answers DR335 with the reason. The fire is made by the member who asks, not the schedule's creator: it is that
 * member's run, and their budget. Any member may, as with `schedule set`. Recorded in the project history. A patrol's
 * schedule is refused (DR101): `devrounds patrol run` sweeps a patrol now.
 */
export function fireSchedule(ctx: Ctx, projectKey: string, key: string): Promise<FiredSchedule> {
  if (key.startsWith(PATROL_SCHEDULE_PREFIX)) {
    fail('DR101', { path: '/key', reason: 'is a patrol schedule: sweep the patrol now with devrounds patrol run' })
  }
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    // Locked as a clock fire locks it, so a tick and a person's fire never both read the previous job as ended.
    const schedule =
      (await trx
        .selectFrom('schedules')
        .selectAll()
        .where('project_id', '=', project.id)
        .where('key', '=', key)
        .forUpdate()
        .executeTakeFirst()) ?? fail('DR201', { kind: 'schedule', key })
    const refuse = (reason: string): never => fail('DR335', { schedule: key, reason })
    let job: FiredSchedule['job'] = null
    let flowRun: string | null = null
    if (schedule.flow_key !== null) {
      const previous =
        schedule.last_flow_run_id === null
          ? undefined
          : await trx
              .selectFrom('flow_runs')
              .select('state')
              .where('id', '=', schedule.last_flow_run_id)
              .executeTakeFirst()
      if (previous?.state === 'running') refuse(`its flow run ${schedule.last_flow_run_id} is still running`)
      const task = await trx
        .selectFrom('tasks')
        .select('key')
        .where('id', '=', schedule.task_id as string)
        .executeTakeFirstOrThrow()
      flowRun = await startFlowRunIn(
        trx,
        ctx.tenantId,
        ctx.actor.id,
        project.id,
        schedule.flow_key,
        { task: task.key, input: (schedule.input ?? {}) as Record<string, string> },
        schedule.flow_id as string,
      )
      await trx.updateTable('schedules').set({ last_flow_run_id: flowRun }).where('id', '=', schedule.id).execute()
    } else {
      const previous =
        schedule.last_job_id === null
          ? undefined
          : await trx.selectFrom('jobs').select('state').where('id', '=', schedule.last_job_id).executeTakeFirst()
      if (previous?.state === 'open') refuse(`its previous job ${schedule.last_job_id} is still open`)
      if (schedule.machine_id !== null) {
        const machine = await trx
          .selectFrom('machines')
          .select(['name', 'revoked_at'])
          .where('id', '=', schedule.machine_id)
          .executeTakeFirst()
        if (machine?.revoked_at) refuse(`machine ${machine.name}, which it is pinned to, is revoked`)
      }
      job = await insertScheduledJob(trx, ctx.tenantId, schedule, ctx.actor.id)
      await trx.updateTable('schedules').set({ last_job_id: job.id }).where('id', '=', schedule.id).execute()
      await notifyScheduler(trx, ctx.tenantId)
    }
    await recordOpsEvent(trx, ctx, {
      projectId: project.id,
      kind: 'schedule_fire',
      data: { schedule: key, ...(job && { job: job.id }), ...(flowRun && { flowRun }) },
    })
    const [view] = await scheduleViews(trx, project.id, key)
    return { schedule: view, job, flowRun }
  })
}

/** Creates the schedule `i.key` of the project, or replaces its definition. Its clock restarts only when the timing
 * changes or it is enabled again, so saving the same schedule twice does not push the next fire out. Keys starting
 * with `patrol:` are refused (DR101): they belong to a patrol. */
export async function putSchedule(
  ctx: Ctx,
  projectKey: string,
  i: { key: string } & ScheduleSettings,
): Promise<ScheduleView> {
  if (typeof i.key === 'string' && i.key.startsWith(PATROL_SCHEDULE_PREFIX)) {
    fail('DR101', {
      path: '/key',
      reason: 'is a patrol schedule: arm or disarm the patrol (devrounds patrol arm|disarm)',
    })
  }
  return run(ctx, async (trx) => putScheduleIn(trx, ctx, (await findProject(trx, projectKey)).id, i))
}

/** putSchedule inside `trx` for a project already resolved (a patrol's arm puts its schedule this way). */
export async function putScheduleIn(
  trx: Trx,
  ctx: Ctx,
  projectId: string,
  i: { key: string } & ScheduleSettings,
): Promise<ScheduleView> {
  const { key, ...settings } = i
  validate(Type.String({ minLength: 1, maxLength: 200 }), key)
  validate(ScheduleSettings, settings)
  if ((settings.everyS === undefined) === (settings.dailyAt === undefined)) {
    fail('DR101', { path: '/everyS', reason: 'give exactly one of everyS and dailyAt' })
  }
  if ((settings.jobType === undefined) === (settings.flow === undefined)) {
    fail('DR101', { path: '/jobType', reason: 'give exactly one of jobType and flow' })
  }
  const target =
    settings.flow === undefined
      ? await jobTarget(trx, projectId, settings)
      : await flowTarget(trx, projectId, settings.flow, settings)
  const timing: Timing = { every_s: settings.everyS ?? null, daily_at: settings.dailyAt ?? null }
  const enabled = settings.enabled ?? true
  const row = { ...target, ...timing, enabled }
  const timezone = await tenantTimezone(trx, ctx.tenantId)
  await trx
    .insertInto('schedules')
    .values({
      tenant_id: ctx.tenantId,
      project_id: projectId,
      key,
      created_by: ctx.actor.id,
      next_due_at: await nextDue(trx, timing, new Date(), timezone),
      ...row,
    })
    .onConflict((oc) => oc.columns(['project_id', 'key']).doNothing())
    .execute()
  // Locked so two puts of one schedule cannot interleave.
  const current = await trx
    .selectFrom('schedules')
    .select(['id', 'every_s', 'daily_at', 'enabled', 'flow_key'])
    .where('project_id', '=', projectId)
    .where('key', '=', key)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow()
  const restart =
    current.every_s !== timing.every_s ||
    (current.daily_at?.slice(0, 5) ?? null) !== timing.daily_at ||
    (enabled && !current.enabled)
  // A schedule switched between a job and a flow forgets what its previous fire made (the target check of 0052).
  const switched = (current.flow_key === null) !== (target.flow_key === null)
  await trx
    .updateTable('schedules')
    .set({
      ...row,
      // Fires run as the schedule's creator, so whoever last defined what it runs becomes that creator.
      created_by: ctx.actor.id,
      ...(switched && { last_job_id: null, last_flow_run_id: null }),
      updated_at: sql<Date>`now()`,
      ...(restart ? { next_due_at: await nextDue(trx, timing, new Date(), timezone) } : {}),
    })
    .where('id', '=', current.id)
    .execute()
  const [view] = await scheduleViews(trx, projectId, key)
  return view
}

async function jobTarget(trx: Trx, projectId: string, settings: ScheduleSettings) {
  for (const name of ['task', 'input', 'flowVersion'] as const) {
    if (settings[name] !== undefined) fail('DR101', { path: `/${name}`, reason: 'is for a flow schedule' })
  }
  const values = await resolver(
    trx,
    projectId,
  )({
    jobTypeKey: settings.jobType as string,
    cwd: settings.cwd ?? fail('DR101', { path: '/cwd', reason: 'is required with jobType' }),
    queueKey: settings.queue,
    machineName: settings.machine,
  })
  return {
    job_type_id: values.job_type_id,
    queue_id: values.queue_id,
    machine_id: values.machine_id,
    cwd: values.cwd,
    flow_key: null,
    flow_id: null,
    task_id: null,
    input: null,
  }
}

// The flow version must exist now, as a job schedule's job type must; the input its templates need is checked by each
// fire (startFlowRunIn), which also refuses the fire once that version is no longer the latest.
async function flowTarget(trx: Trx, projectId: string, flow: string, settings: ScheduleSettings) {
  for (const name of ['cwd', 'queue', 'machine'] as const) {
    if (settings[name] !== undefined) fail('DR101', { path: `/${name}`, reason: 'is for a job schedule' })
  }
  const pin =
    (await flowPin(trx, projectId, flow, { version: settings.flowVersion })) ??
    fail('DR201', { kind: 'flow', key: settings.flowVersion === undefined ? flow : `${flow}@${settings.flowVersion}` })
  const taskKey = settings.task ?? fail('DR101', { path: '/task', reason: 'is required with flow' })
  const task = await findTask(trx, projectId, taskKey)
  return {
    job_type_id: null,
    queue_id: null,
    machine_id: null,
    cwd: null,
    flow_key: flow,
    flow_id: pin.id,
    task_id: task.id,
    input: JSON.stringify(settings.input ?? {}),
  }
}

/** The project's schedules by key. */
export function listSchedules(ctx: TenantCtx, projectKey: string): Promise<ScheduleView[]> {
  return run(ctx, async (trx) => scheduleViews(trx, (await findProject(trx, projectKey)).id))
}

async function scheduleViews(trx: Trx, projectId: string, onlyKey?: string): Promise<ScheduleView[]> {
  let query = trx
    .selectFrom('schedules as s')
    .innerJoin('tenants as t', 't.id', 's.tenant_id')
    .leftJoin('job_types as jt', 'jt.id', 's.job_type_id')
    .leftJoin('queues as q', 'q.id', 's.queue_id')
    .leftJoin('machines as m', 'm.id', 's.machine_id')
    .leftJoin('jobs as j', 'j.id', 's.last_job_id')
    .leftJoin('tasks as k', 'k.id', 's.task_id')
    .leftJoin('flow_runs as fr', 'fr.id', 's.last_flow_run_id')
    .leftJoin('flows as fl', 'fl.id', 's.flow_id')
    .select([
      'fl.version as flow_version',
      's.key',
      'jt.key as job_type',
      's.cwd',
      'q.key as queue',
      'm.name as machine',
      's.flow_key',
      'k.key as task',
      's.input',
      'fr.id as flow_run_id',
      'fr.state as flow_run_state',
      's.every_s',
      's.daily_at',
      's.enabled',
      's.next_due_at',
      't.timezone',
      'j.id as job_id',
      'j.state as job_state',
    ])
    .where('s.project_id', '=', projectId)
    .orderBy('s.key')
  if (onlyKey !== undefined) query = query.where('s.key', '=', onlyKey)
  return (await query.execute()).map((row) => ({
    key: row.key,
    jobType: row.job_type,
    cwd: row.cwd,
    queue: row.queue,
    machine: row.machine,
    flow: row.flow_key,
    flowVersion: row.flow_version,
    task: row.task,
    input: (row.input as Record<string, string> | null) ?? null,
    every: row.every_s,
    dailyAt: row.daily_at === null ? null : row.daily_at.slice(0, 5),
    enabled: row.enabled,
    nextDueAt: row.next_due_at,
    timeZone: row.timezone,
    lastJob: row.job_id === null || row.job_state === null ? null : { id: row.job_id, state: row.job_state },
    lastFlowRun:
      row.flow_run_id === null || row.flow_run_state === null
        ? null
        : { id: row.flow_run_id, state: row.flow_run_state },
  }))
}
