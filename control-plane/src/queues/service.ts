import { type Static, Type } from '@sinclair/typebox'
import { sql } from 'kysely'
import { findPool, POOL_KEY } from '../compute/service.ts'
import { fail } from '../errors/error.ts'
import { findJobType } from '../job-types/service.ts'
import { settledRuns, settleJob } from '../jobs/outcome.ts'
import { requireHuman } from '../machines/pairing.ts'
import { recordOpsEvent } from '../planning/ops-event.ts'
import { type Ctx, findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { nextRunState } from '../runs/states.ts'
import { validate } from '../validate.ts'

export const DEFAULT_QUEUE = 'default'
// Where a gate's checks go unless its file names a queue (gates/service.ts).
export const GATES_QUEUE = 'gates'

const INT_MAX = 2147483647

/** What `PUT /queues/:queue` takes. An omitted field keeps its value; `concurrency: null` removes the cap and
 * `jobTypes: []` lets every job type in. */
export const QueueSettings = Type.Object(
  {
    priority: Type.Optional(Type.Integer({ minimum: -INT_MAX - 1, maximum: INT_MAX })),
    concurrency: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: INT_MAX }), Type.Null()])),
    // Cap of runs of the queue in flight on one machine; null removes it.
    machineConcurrency: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: INT_MAX }), Type.Null()])),
    jobTypes: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 200 })),
    // The compute pool whose machines alone run the queue (compute/service.ts); null puts it back on the tenant's own
    // machines. Human only: a pool spends machine time.
    pool: Type.Optional(Type.Union([Type.String({ pattern: POOL_KEY }), Type.Null()])),
  },
  { additionalProperties: false },
)

export type QueueSettings = Static<typeof QueueSettings>

export type QueueRow = {
  id: string
  key: string
  priority: number
  concurrency: number | null
  machine_concurrency: number | null
}

export type QueueView = {
  key: string
  priority: number
  concurrency: number | null
  machineConcurrency: number | null
  // Paused: no run of it is placed; queued runs wait and runs in flight finish (setQueuePaused).
  paused: boolean
  // Empty: every job type of the project.
  jobTypes: string[]
  // The compute pool whose machines alone run it; null: the tenant's own machines.
  pool: string | null
  // Runs queued in it.
  depth: number
  // Runs offered, admitted or running; the ones a concurrency cap counts.
  inFlight: number
  // Since when the oldest placeable queued run waits: the later of queued_at and not_before, over the runs whose retry
  // backoff is over, so a backoff never counts as waiting and no age is negative.
  oldestQueuedAt: Date | null
}

function findQueue(trx: Trx, projectId: string, key: string): Promise<QueueRow | undefined> {
  return trx
    .selectFrom('queues')
    .select(['id', 'key', 'priority', 'concurrency', 'machine_concurrency'])
    .where('project_id', '=', projectId)
    .where('key', '=', key)
    .executeTakeFirst()
}

/**
 * The queue `key` of the project. Only `default` and `gates` are created on first use, so a job or a gate never needs
 * a queue set up first; any other key must have been created with putQueue (DR201 otherwise), so a typo does not open
 * a new queue.
 */
export async function ensureQueue(trx: Trx, projectId: string, key = DEFAULT_QUEUE): Promise<QueueRow> {
  const found = await findQueue(trx, projectId, key)
  if (found) return found
  if (key !== DEFAULT_QUEUE && key !== GATES_QUEUE) fail('DR201', { kind: 'queue', key })
  // The tenant comes from the project row (RLS already limits it to the current tenant). A concurrent first use
  // waits on the unique key and then inserts nothing; the read below sees its row.
  await trx
    .insertInto('queues')
    .columns(['tenant_id', 'project_id', 'key'])
    .expression((eb) =>
      eb
        .selectFrom('projects')
        .select(['tenant_id', 'id', eb.val(key).as('key')])
        .where('id', '=', projectId),
    )
    .onConflict((oc) => oc.columns(['project_id', 'key']).doNothing())
    .execute()
  return (await findQueue(trx, projectId, key)) ?? fail('DR201', { kind: 'queue', key })
}

/** Creates the queue `i.key` of the project, or changes the fields `i` gives. */
export async function putQueue(ctx: Ctx, projectKey: string, i: { key: string } & QueueSettings): Promise<QueueView> {
  const { key, ...settings } = i
  validate(Type.String({ minLength: 1, maxLength: 200 }), key)
  validate(QueueSettings, settings)
  return run(ctx, async (trx) => {
    const current = await trx
      .selectFrom('queues as q')
      .innerJoin('projects as p', 'p.id', 'q.project_id')
      .leftJoin('compute_pools as cp', 'cp.id', 'q.pool_id')
      .select('cp.key as pool')
      .where('p.key', '=', projectKey)
      .where('q.key', '=', key)
      .executeTakeFirst()
    // Changing a queue's pool is a human's call (DR453); an agent may still put the same value back.
    if (settings.pool !== undefined && settings.pool !== (current?.pool ?? null)) {
      requireHuman(ctx, 'move a queue to a compute pool')
    }
    const project = await findProject(trx, projectKey)
    await trx
      .insertInto('queues')
      .values({ tenant_id: ctx.tenantId, project_id: project.id, key })
      .onConflict((oc) => oc.columns(['project_id', 'key']).doNothing())
      .execute()
    // Locked so two puts of the job type list of one queue cannot interleave their delete and insert.
    const queue = await trx
      .selectFrom('queues')
      .select('id')
      .where('project_id', '=', project.id)
      .where('key', '=', key)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow()
    const set: {
      priority?: number
      concurrency?: number | null
      machine_concurrency?: number | null
      pool_id?: string | null
    } = {}
    if (settings.pool !== undefined)
      set.pool_id = settings.pool === null ? null : (await findPool(trx, settings.pool)).id
    if (settings.priority !== undefined) set.priority = settings.priority
    if (settings.concurrency !== undefined) set.concurrency = settings.concurrency
    if (settings.machineConcurrency !== undefined) set.machine_concurrency = settings.machineConcurrency
    if (Object.keys(set).length > 0) await trx.updateTable('queues').set(set).where('id', '=', queue.id).execute()
    if (settings.jobTypes !== undefined) {
      const ids = new Set<string>()
      for (const jobType of settings.jobTypes) ids.add((await findJobType(trx, project.id, jobType)).id)
      await trx.deleteFrom('queue_job_types').where('queue_id', '=', queue.id).execute()
      if (ids.size > 0) {
        await trx
          .insertInto('queue_job_types')
          .values([...ids].map((id) => ({ tenant_id: ctx.tenantId, queue_id: queue.id, job_type_id: id })))
          .execute()
      }
    }
    const [view] = await queueViews(trx, project.id, key)
    return view
  })
}

/** The project's queues, highest priority first. */
export function listQueues(ctx: TenantCtx, projectKey: string): Promise<QueueView[]> {
  return run(ctx, async (trx) => queueViews(trx, (await findProject(trx, projectKey)).id))
}

// An existing queue, locked; unlike ensureQueue it never creates one, so pausing or draining a typo is DR201.
async function lockQueue(trx: Trx, projectId: string, key: string): Promise<QueueRow & { paused: boolean }> {
  return (
    (await trx
      .selectFrom('queues')
      .select(['id', 'key', 'priority', 'concurrency', 'machine_concurrency', 'paused'])
      .where('project_id', '=', projectId)
      .where('key', '=', key)
      .forNoKeyUpdate()
      .executeTakeFirst()) ?? fail('DR201', { kind: 'queue', key })
  )
}

/**
 * Pauses or resumes queue `key`. While paused no run of it is placed (claim_run and the model batch tick, 0057):
 * queued runs keep waiting and runs in flight finish. Any member may, as with `queue set`: it shapes placement and
 * loses no work. Each change is recorded in the project history; setting the state it already has records nothing.
 */
export function setQueuePaused(ctx: Ctx, projectKey: string, key: string, paused: boolean): Promise<QueueView> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const queue = await lockQueue(trx, project.id, key)
    if (queue.paused !== paused) {
      await trx.updateTable('queues').set({ paused }).where('id', '=', queue.id).execute()
      await recordOpsEvent(trx, ctx, {
        projectId: project.id,
        kind: paused ? 'queue_pause' : 'queue_resume',
        data: { queue: key },
      })
    }
    const [view] = await queueViews(trx, project.id, key)
    return view
  })
}

export const DRAINED_STOP_SUMMARY = 'stopped while queued; the queue was drained'

/**
 * Stops every queued run of queue `key`, class cancelled, as `run stop` stops one queued run: no machine has it, so it
 * ends here and its job is settled (a job that depended on it is skipped). Runs offered, admitted or running are left
 * to finish, and the queue's paused state does not change: drain and pause are separate actions. A run another
 * transaction holds (a claim offering it right now) is skipped, as the claim wins it. `changed` lists every run the
 * drain changed, for the caller to wake their waiters after the commit. Only a human may (DR453): unlike stopping one
 * run, a drain cancels queued work it never names, so an agent must not throw away a whole queue.
 */
export async function drainQueue(
  ctx: Ctx,
  projectKey: string,
  key: string,
): Promise<{ queue: QueueView; stopped: string[]; changed: string[] }> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'drain a queue' })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const queue = await lockQueue(trx, project.id, key)
    const queued = await trx
      .selectFrom('runs as r')
      .innerJoin('jobs as j', 'j.id', 'r.job_id')
      .select('r.id')
      .where('j.queue_id', '=', queue.id)
      .where('r.state', '=', 'queued')
      .orderBy('r.queued_at')
      .orderBy('r.id')
      .forNoKeyUpdate('r')
      .skipLocked()
      .execute()
    const stopped: string[] = []
    const changed: string[] = []
    for (const { id } of queued) {
      // Still queued: stopping an earlier run of this drain may have skipped this one's job already.
      const ended = await trx
        .updateTable('runs')
        .set({
          state: nextRunState('queued', 'stop', id).state,
          finished_at: sql<Date>`now()`,
          failure_class: 'cancelled',
          failure_summary: DRAINED_STOP_SUMMARY,
        })
        .where('id', '=', id)
        .where('state', '=', 'queued')
        .executeTakeFirst()
      if (ended.numUpdatedRows === 0n) continue
      stopped.push(id)
      changed.push(id, ...settledRuns(await settleJob(trx, ctx.tenantId, id)))
    }
    await recordOpsEvent(trx, ctx, {
      projectId: project.id,
      kind: 'queue_drain',
      data: { queue: key, stopped: stopped.length },
    })
    const [view] = await queueViews(trx, project.id, key)
    return { queue: view, stopped, changed: [...new Set(changed)] }
  })
}

async function queueViews(trx: Trx, projectId: string, onlyKey?: string): Promise<QueueView[]> {
  // Runs of the project not ended yet, by queue; ended runs never count, so the join stays small.
  const { rows } = await sql<{
    id: string
    key: string
    priority: number
    concurrency: number | null
    machine_concurrency: number | null
    paused: boolean
    pool: string | null
    depth: string
    in_flight: string
    oldest_queued_at: Date | null
  }>`
    select q.id, q.key, q.priority, q.concurrency, q.machine_concurrency, q.paused,
      (select cp.key from compute_pools cp where cp.id = q.pool_id) as pool,
      count(*) filter (where a.state = 'queued') as depth,
      count(*) filter (where a.state in ('offered', 'admitted', 'running')) as in_flight,
      min(greatest(a.queued_at, a.not_before)) filter (where a.state = 'queued' and a.not_before <= now())
        as oldest_queued_at
    from queues q
    left join (
      select j.queue_id, r.state, r.queued_at, r.not_before
      from runs r join jobs j on j.id = r.job_id
      where r.project_id = ${projectId} and r.state in ('queued', 'offered', 'admitted', 'running')
    ) a on a.queue_id = q.id
    where q.project_id = ${projectId} ${onlyKey === undefined ? sql`` : sql`and q.key = ${onlyKey}`}
    group by q.id
    order by q.priority desc, q.key`.execute(trx)
  if (rows.length === 0) return []
  const jobTypes = await trx
    .selectFrom('queue_job_types as qjt')
    .innerJoin('job_types as jt', 'jt.id', 'qjt.job_type_id')
    .select(['qjt.queue_id', 'jt.key'])
    .where(
      'qjt.queue_id',
      'in',
      rows.map((row) => row.id),
    )
    .orderBy('jt.key')
    .execute()
  return rows.map((row) => ({
    key: row.key,
    priority: row.priority,
    concurrency: row.concurrency,
    machineConcurrency: row.machine_concurrency,
    paused: row.paused,
    jobTypes: jobTypes.filter((jt) => jt.queue_id === row.id).map((jt) => jt.key),
    pool: row.pool,
    depth: Number(row.depth),
    inFlight: Number(row.in_flight),
    oldestQueuedAt: row.oldest_queued_at,
  }))
}
