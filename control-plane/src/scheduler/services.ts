import { type Kysely, sql } from 'kysely'
import type { Database } from '../db/schema.ts'
import { fail } from '../errors/error.ts'
import type { JobTypeService } from '../job-types/file.ts'
import { openFinding } from '../planning/findings.ts'
import type { Ctx, Trx } from '../planning/resolve.ts'
import { withTenant } from '../tenancy/scope.ts'
import { notifyScheduler } from './notify.ts'
import type { SchedulerLog } from './scheduler.ts'

// Service job types (P4 design §2.B 9, F-0024): the control plane, not the executor, keeps one live run of a service
// job type on each machine it was started on. A service's runs end like any run (a reboot reports them failed as
// unsupervised, an executor restart orphans and kills them, a timeout fails them); the scheduler tick then starts a
// new job of the service on the same machine, pinned there, so it waits in the queue while the machine is offline and
// is placed at its executor's Hello. Only a person's stop of a run turns the service off (stopServiceOfRun).

// A run that lived at least this long was healthy: the next start is immediate and the crash-loop count restarts.
export const SERVICE_HEALTHY_S = 300
// The longest wait between two starts of a crash loop, however long the loop.
const MAX_SERVICE_BACKOFF_S = 300

// Live as in claim and dispatch: a queued run of a job pinned to the machine counts as much as one placed there.
const LIVE = ['queued', 'offered', 'admitted', 'running'] as const

type ServiceEvent = 'service_start' | 'service_restart' | 'service_stop' | 'service_off'

async function serviceEvent(
  trx: Trx,
  s: { tenant_id: string; project_id: string },
  actorId: string,
  kind: ServiceEvent,
  data: object,
  reason: string | null = null,
): Promise<void> {
  await trx
    .insertInto('plan_events')
    .values({
      tenant_id: s.tenant_id,
      project_id: s.project_id,
      actor_id: actorId,
      kind,
      reason,
      data: JSON.stringify(data),
    })
    .execute()
}

type ServiceJob = {
  job_type_id: string
  queue_id: string
  machine_id: string
  cwd: string
  // JSON, as jobs.args and jobs.env take them.
  args: string
  env: string
}

/**
 * Turns on the service of job type `job.job_type_id` on machine `job.machine_id` for `run start` (jobs/enqueue.ts),
 * inside its transaction, and returns its id for the job about to be inserted; recordServiceStart then links that job.
 * DR356 when a run of the job type is already live on the machine, the service's or one started before it existed:
 * a second hub would only fail to bind its port. The row lock serializes two starts and the tick.
 */
export async function claimService(trx: Trx, ctx: Ctx, projectId: string, job: ServiceJob): Promise<string> {
  await trx
    .insertInto('services')
    .values({ tenant_id: ctx.tenantId, project_id: projectId, ...job, started_by: ctx.actor.id })
    .onConflict((oc) => oc.columns(['job_type_id', 'machine_id']).doNothing())
    .execute()
  const service = await trx
    .selectFrom('services')
    .select('id')
    .where('job_type_id', '=', job.job_type_id)
    .where('machine_id', '=', job.machine_id)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow()
  const live = await trx
    .selectFrom('runs as r')
    .innerJoin('jobs as j', 'j.id', 'r.job_id')
    .select('r.id')
    .where('r.job_type_id', '=', job.job_type_id)
    .where('r.state', 'in', LIVE)
    .where((eb) => eb.or([eb('r.machine_id', '=', job.machine_id), eb('j.machine_id', '=', job.machine_id)]))
    .limit(1)
    .executeTakeFirst()
  if (live) {
    const names = await trx
      .selectFrom('job_types')
      .innerJoin('machines', (join) => join.on('machines.id', '=', job.machine_id))
      .select(['job_types.key', 'machines.name'])
      .where('job_types.id', '=', job.job_type_id)
      .executeTakeFirstOrThrow()
    fail('DR356', { jobType: names.key, machine: names.name, run: live.id })
  }
  await trx
    .updateTable('services')
    .set({
      ...job,
      enabled: true,
      started_by: ctx.actor.id,
      started_at: sql<Date>`now()`,
      stopped_by: null,
      stopped_at: null,
      stop_reason: null,
      restarts: 0,
      next_start_at: sql<Date>`now()`,
      updated_at: sql<Date>`now()`,
    })
    .where('id', '=', service.id)
    .execute()
  return service.id
}

/** Links the job `run start` made to service `serviceId` (claimService) and writes its service_start event. */
export async function recordServiceStart(
  trx: Trx,
  ctx: Ctx,
  serviceId: string,
  jobId: string,
  runId: string,
): Promise<void> {
  const s = await trx
    .updateTable('services')
    .set({ last_job_id: jobId })
    .where('id', '=', serviceId)
    .returning(['tenant_id', 'project_id', 'job_type_id', 'machine_id'])
    .executeTakeFirstOrThrow()
  await serviceEvent(trx, s, ctx.actor.id, 'service_start', { ...(await names(trx, s)), run: runId })
}

async function names(trx: Trx, s: { job_type_id: string; machine_id: string }) {
  const row = await trx
    .selectFrom('job_types')
    .innerJoin('machines', (join) => join.on('machines.id', '=', s.machine_id))
    .select(['job_types.key as jobType', 'machines.name as machine'])
    .where('job_types.id', '=', s.job_type_id)
    .executeTakeFirstOrThrow()
  return row
}

/**
 * Turns off the service run `runId` belongs to, if any and still on, for a person's stop of that run (the stop route,
 * in the stop's transaction): stopped_by is the person, and nothing starts it again until a `run start`.
 */
export async function stopServiceOfRun(ctx: Ctx, trx: Trx, runId: string): Promise<void> {
  const s = await trx
    .selectFrom('services')
    .select(['id', 'tenant_id', 'project_id', 'job_type_id', 'machine_id'])
    .where('enabled', '=', true)
    .where(
      'id',
      '=',
      trx
        .selectFrom('runs as r')
        .innerJoin('jobs as j', 'j.id', 'r.job_id')
        .select('j.service_id')
        .where('r.id', '=', runId),
    )
    .forNoKeyUpdate()
    .executeTakeFirst()
  if (!s) return
  const member = await trx.selectFrom('members').select('name').where('id', '=', ctx.actor.id).executeTakeFirstOrThrow()
  const reason = `stopped by ${member.name}`
  await trx
    .updateTable('services')
    .set({
      enabled: false,
      stopped_by: ctx.actor.id,
      stopped_at: sql<Date>`now()`,
      stop_reason: reason,
      updated_at: sql<Date>`now()`,
    })
    .where('id', '=', s.id)
    .execute()
  await serviceEvent(trx, s, ctx.actor.id, 'service_stop', { ...(await names(trx, s)), run: runId }, reason)
}

/**
 * Starts the next job of every due service (due_services, 0051: enabled, past its backoff, last job no longer open),
 * each in its own transaction, and returns how many started. The scheduler runs it in every tick, which a run's end
 * (its NOTIFY), an executor's Hello and the poll all wake, so a service whose run ended starts again within one poll.
 * Each row is locked with skip locked and checked again inside its tenant, so two ticks at once start one job.
 */
export async function startDueServices(db: Kysely<Database>, now: Date, log: SchedulerLog): Promise<number> {
  const { rows } = await sql<{ tenant_id: string; service_id: string }>`
    select tenant_id, service_id from due_services(${now})`.execute(db)
  let started = 0
  for (const row of rows) {
    try {
      if (await withTenant(db, row.tenant_id, (trx) => startOne(trx, row.service_id, now))) started++
    } catch (err) {
      // The database, usually; the service is still due, so the next tick tries again.
      log.error({ err, service: row.service_id }, 'service start failed')
    }
  }
  return started
}

async function startOne(trx: Trx, serviceId: string, now: Date): Promise<boolean> {
  const s = await trx
    .selectFrom('services')
    .selectAll()
    .where('id', '=', serviceId)
    .where('enabled', '=', true)
    .where('next_start_at', '<=', now)
    .forNoKeyUpdate()
    .skipLocked()
    .executeTakeFirst()
  if (!s) return false
  const last =
    s.last_job_id === null
      ? undefined
      : await trx
          .selectFrom('jobs as j')
          .innerJoin('runs as r', 'r.job_id', 'j.id')
          .select([
            'j.state as job_state',
            'r.id',
            'r.state',
            'r.failure_summary',
            'r.started_at',
            sql<Date>`coalesce(r.finished_at, r.orphaned_at, now())`.as('ended_at'),
          ])
          .where('j.id', '=', s.last_job_id)
          .orderBy('r.attempt', 'desc')
          .limit(1)
          .executeTakeFirst()
  if (last?.job_state === 'open') return false
  // Shared lock as the resolver's pin (jobs/enqueue.ts): a revoke waits, then sweeps the job this inserts.
  const machine = await trx
    .selectFrom('machines')
    .select(['name', 'revoked_at'])
    .where('id', '=', s.machine_id)
    .forShare()
    .executeTakeFirstOrThrow()
  const jobType = await trx
    .selectFrom('job_types')
    .select(['key', 'service'])
    .where('id', '=', s.job_type_id)
    .executeTakeFirstOrThrow()
  const policy = jobType.service as JobTypeService | null
  const about = { jobType: jobType.key, machine: machine.name }
  const off = async (reason: string, data: object = {}) => {
    await trx
      .updateTable('services')
      .set({ enabled: false, stopped_at: sql<Date>`now()`, stop_reason: reason, updated_at: sql<Date>`now()` })
      .where('id', '=', s.id)
      .execute()
    await serviceEvent(trx, s, s.started_by, 'service_off', { ...about, ...data }, reason)
    return false
  }
  if (machine.revoked_at !== null) return off(`machine ${machine.name} was revoked`)
  if (policy === null) return off(`job type ${jobType.key} is no longer a service`)
  if (policy.restart === 'on-failure' && last?.job_state === 'finished') {
    return off('its last run exited cleanly and its restart is on-failure', { run: last.id })
  }
  // A run that never started (a spawn failure) or lived less than SERVICE_HEALTHY_S is one more of a crash loop.
  const lived = last?.started_at ? (last.ended_at.getTime() - last.started_at.getTime()) / 1000 : 0
  const quick = last !== undefined && lived < SERVICE_HEALTHY_S
  const restarts = quick ? s.restarts + 1 : 0
  if (restarts > policy.max_restarts) {
    const reason = `crash loop: ${restarts} runs in a row ended within ${SERVICE_HEALTHY_S} s of their start`
    await off(reason, { run: last?.id })
    const member = await trx
      .selectFrom('members')
      .select('kind')
      .where('id', '=', s.started_by)
      .executeTakeFirstOrThrow()
    const project = await trx
      .selectFrom('projects')
      .select('key')
      .where('id', '=', s.project_id)
      .executeTakeFirstOrThrow()
    const ctx: Ctx = { db: trx, tenantId: s.tenant_id, actor: { id: s.started_by, kind: member.kind }, trx }
    const start = `devrounds run start ${jobType.key} --cwd ${s.cwd} --machine ${machine.name}`
    await openFinding(ctx, project.key, {
      sourceKey: `service:${jobType.key}:${machine.name}`,
      title: `Service ${jobType.key} on ${machine.name} turned off after a crash loop`,
      description:
        `${reason}. The last, run ${last?.id}, ended ${last?.state}: ${last?.failure_summary ?? 'no summary'}. ` +
        `Read it with \`devrounds run logs ${last?.id}\`, fix the cause, then start the service again with \`${start}\`.`,
      criteria: [`Service ${jobType.key} runs on ${machine.name} without a crash loop`],
    })
    return false
  }
  const delayS = quick ? Math.min(policy.backoff_s * 2 ** (restarts - 1), MAX_SERVICE_BACKOFF_S) : 0
  if (last !== undefined && delayS > 0) {
    const due = new Date(last.ended_at.getTime() + delayS * 1000)
    if (due > now) {
      // The next tick at or after `due` (the poll) starts it; restarts is stored only by the start itself.
      await trx.updateTable('services').set({ next_start_at: due }).where('id', '=', s.id).execute()
      return false
    }
  }
  const job = await trx
    .insertInto('jobs')
    .values({
      tenant_id: s.tenant_id,
      project_id: s.project_id,
      job_type_id: s.job_type_id,
      queue_id: s.queue_id,
      machine_id: s.machine_id,
      cwd: s.cwd,
      args: JSON.stringify(s.args),
      env: JSON.stringify(s.env),
      created_by: s.started_by,
      service_id: s.id,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  const run = await trx
    .insertInto('runs')
    .values({ tenant_id: s.tenant_id, project_id: s.project_id, job_id: job.id, job_type_id: s.job_type_id })
    .returning('id')
    .executeTakeFirstOrThrow()
  await trx
    .updateTable('services')
    .set({ last_job_id: job.id, restarts, next_start_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
    .where('id', '=', s.id)
    .execute()
  const previous = last && { run: last.id, state: last.state, summary: last.failure_summary, livedS: Math.round(lived) }
  await serviceEvent(trx, s, s.started_by, 'service_restart', { ...about, run: run.id, previous, restarts, delayS })
  await notifyScheduler(trx, s.tenant_id)
  return true
}
