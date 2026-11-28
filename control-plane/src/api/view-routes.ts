import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import { type Kysely, sql } from 'kysely'
import type { Database, GateState, JobState, RunState } from '../db/schema.ts'
import { environmentsView } from '../environments/inventory.ts'
import { fail } from '../errors/error.ts'
import { gateIndicators } from '../gates/indicators.ts'
import type { JobSummary } from '../jobs/enqueue.ts'
import { findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { indicatorsNow, runIndicators } from '../runs/indicators.ts'
import type { RunSummary } from '../runs/view.ts'
import { authenticateMembers, memberCtx } from './members.ts'
import { periodWindow } from './period-window.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const oneOf = <T extends string>(values: T[]) => Type.Unsafe<T>({ type: 'string', enum: values })
const RUN_STATES: RunState[] = [
  'queued',
  'offered',
  'admitted',
  'running',
  'finished',
  'failed',
  'stopped',
  'orphaned',
  'skipped',
]
const JOB_STATES: JobState[] = ['open', 'finished', 'failed', 'stopped', 'skipped']
const GATE_STATES: GateState[] = ['running', 'passed', 'failed', 'cancelled']
const Page = {
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  limit: Type.Integer({ minimum: 1, maximum: 100, default: 50 }),
}

// A keyset cursor over (time, id), base64url of `<microseconds since epoch>.<uuid>`. Microseconds, not a Date:
// timestamptz keeps them and a JS Date does not, so a cursor built from a Date would repeat or skip rows queued in
// the same millisecond.
type Cursor = { us: string; id: string }
const CURSOR = /^(\d{1,17})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

const encodeCursor = (us: string, id: string): string => Buffer.from(`${us}.${id}`).toString('base64url')

function decodeCursor(cursor: string | undefined): Cursor | null {
  if (cursor === undefined) return null
  const match = CURSOR.exec(Buffer.from(cursor, 'base64url').toString('utf8'))
  if (!match) fail('DR101', { path: 'querystring/cursor', reason: 'is not a cursor this list returned' })
  return { us: match[1], id: match[2] }
}

// Rows strictly after the cursor in (time desc, id desc) order. The bigint times an interval of one microsecond is
// exact: the product stays below 2^53.
const before = (time: string, id: string, c: Cursor) =>
  sql<boolean>`(${sql.ref(time)}, ${sql.ref(id)}) < (timestamptz 'epoch' + ${c.us}::bigint * interval '1 microsecond', ${c.id}::uuid)`
const micros = (time: string) => sql<string>`(extract(epoch from ${sql.ref(time)}) * 1000000)::bigint`

// One page plus one row: the extra row says whether there is a next page, and is not returned.
function paged<T>(rows: (T & { us: string; id: string })[], limit: number) {
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return { page, nextCursor: rows.length > limit && last ? encodeCursor(last.us, last.id) : null }
}

/** Runs of the project, newest `queued_at` first. */
export function listRuns(
  ctx: TenantCtx,
  projectKey: string,
  q: { state?: RunState; jobType?: string; queue?: string; task?: string; cursor?: string; limit: number },
): Promise<{ runs: RunSummary[]; nextCursor: string | null }> {
  const cursor = decodeCursor(q.cursor)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await trx
      .selectFrom('runs as r')
      .innerJoin('jobs as j', 'j.id', 'r.job_id')
      .innerJoin('job_types as jt', 'jt.id', 'r.job_type_id')
      .innerJoin('queues as q', 'q.id', 'j.queue_id')
      .leftJoin('machines as m', 'm.id', 'r.machine_id')
      .leftJoin('tasks as t', 't.id', 'j.task_id')
      .select([
        'r.id',
        'r.state',
        'r.attempt',
        'r.cause',
        'r.queued_at',
        'r.finished_at',
        'r.failure_class',
        'r.cached_from_run_id',
        'jt.key as job_type',
        'q.key as queue',
        'm.name as machine',
        micros('r.queued_at').as('us'),
      ])
      .where('r.project_id', '=', project.id)
      .$if(q.state !== undefined, (query) => query.where('r.state', '=', q.state as RunState))
      .$if(q.jobType !== undefined, (query) => query.where('jt.key', '=', q.jobType as string))
      .$if(q.queue !== undefined, (query) => query.where('q.key', '=', q.queue as string))
      // One task's runs (the web task panel): a job carries the task of `run start --task` or its flow.
      .$if(q.task !== undefined, (query) => query.where('t.key', '=', q.task as string))
      .$if(cursor !== null, (query) => query.where(before('r.queued_at', 'r.id', cursor as Cursor)))
      .orderBy('r.queued_at', 'desc')
      .orderBy('r.id', 'desc')
      .limit(q.limit + 1)
      .execute()
    const { page, nextCursor } = paged(rows, q.limit)
    return {
      runs: page.map((r) => ({
        id: r.id,
        state: r.state,
        attempt: r.attempt,
        cause: r.cause,
        jobType: r.job_type,
        queue: r.queue,
        machine: r.machine,
        queuedAt: r.queued_at,
        finishedAt: r.finished_at,
        failureClass: r.failure_class,
        cachedFrom: r.cached_from_run_id,
        totalMs: r.finished_at ? r.finished_at.getTime() - r.queued_at.getTime() : null,
      })),
      nextCursor,
    }
  })
}

/** Jobs of the project, newest first, each with its dependencies and its latest run. */
export function listJobs(
  ctx: TenantCtx,
  projectKey: string,
  q: { state?: JobState; cursor?: string; limit: number },
): Promise<{ jobs: JobSummary[]; nextCursor: string | null }> {
  const cursor = decodeCursor(q.cursor)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await trx
      .selectFrom('jobs as j')
      .innerJoin('job_types as jt', 'jt.id', 'j.job_type_id')
      // Every job has a run: a job is created with its first one (jobs/enqueue.ts).
      .innerJoinLateral(
        (eb) =>
          eb
            .selectFrom('runs as r')
            .select(['r.id', 'r.state', 'r.failure_class'])
            .whereRef('r.job_id', '=', 'j.id')
            // By attempt, unique per job: runs queued in one transaction share queued_at (now()), so it alone, with
            // the random uuid as tie-break, could pick an older run (as the batch view does, jobs/enqueue.ts).
            .orderBy('r.attempt', 'desc')
            .orderBy('r.queued_at', 'desc')
            .orderBy('r.id', 'desc')
            .limit(1)
            .as('last'),
        (join) => join.onTrue(),
      )
      .select((eb) => [
        'j.id',
        'j.ref',
        'j.batch_id',
        'j.state',
        'jt.key as job_type',
        'last.id as last_id',
        'last.state as last_state',
        'last.failure_class as last_failure_class',
        eb
          .selectFrom('runs as a')
          .select((a) => a.fn.countAll<string>().as('n'))
          .whereRef('a.job_id', '=', 'j.id')
          .where('a.cause', '<>', 'requeue')
          .as('attempts'),
        micros('j.created_at').as('us'),
      ])
      .where('j.project_id', '=', project.id)
      .$if(q.state !== undefined, (query) => query.where('j.state', '=', q.state as JobState))
      .$if(cursor !== null, (query) => query.where(before('j.created_at', 'j.id', cursor as Cursor)))
      .orderBy('j.created_at', 'desc')
      .orderBy('j.id', 'desc')
      .limit(q.limit + 1)
      .execute()
    const { page, nextCursor } = paged(rows, q.limit)
    const edges =
      page.length === 0
        ? []
        : await trx
            .selectFrom('job_dependencies as d')
            .innerJoin('jobs as dep', 'dep.id', 'd.depends_on_job_id')
            .select(['d.job_id', 'dep.id', 'dep.ref'])
            .where(
              'd.job_id',
              'in',
              page.map((row) => row.id),
            )
            .orderBy('dep.ref')
            .orderBy('dep.id')
            .execute()
    return {
      jobs: page.map((row) => ({
        id: row.id,
        ref: row.ref,
        batch: row.batch_id,
        jobType: row.job_type,
        state: row.state,
        attempts: Number(row.attempts ?? 0),
        dependsOn: edges.filter((e) => e.job_id === row.id).map((e) => e.ref ?? e.id),
        lastRun: { id: row.last_id, state: row.last_state, failureClass: row.last_failure_class },
      })),
      nextCursor,
    }
  })
}

/** Jobs per job state (every state present, 0 when none); a job's state is its latest run's outcome (jobs/outcome.ts). */
export type JobCounts = Record<JobState, number>

// One row of GET /gates: the gate without its checks (GET /gates/:id lists them), its checks counted by job state.
export type GateSummary = {
  id: string
  key: string
  state: GateState
  machine: string
  cwd: string
  headSha: string | null
  dirty: boolean | null
  batch: string
  createdAt: Date
  finishedAt: Date | null
  wallMs: number | null
  checks: JobCounts
}

// One row of GET /batches. `gate` is set for a batch a gate submitted; `createdBy` is the member's name.
export type BatchSummary = {
  id: string
  createdAt: Date
  createdBy: string
  gate: { id: string; key: string } | null
  jobs: JobCounts
}

async function jobCounts(trx: Trx, batchIds: string[]): Promise<Map<string, JobCounts>> {
  const counts = new Map<string, JobCounts>()
  for (const id of batchIds) counts.set(id, Object.fromEntries(JOB_STATES.map((s) => [s, 0])) as JobCounts)
  if (batchIds.length === 0) return counts
  const rows = await trx
    .selectFrom('jobs')
    .select((eb) => ['batch_id', 'state', eb.fn.countAll<string>().as('n')])
    .where('batch_id', 'in', batchIds)
    .groupBy(['batch_id', 'state'])
    .execute()
  for (const row of rows) {
    const of = row.batch_id === null ? undefined : counts.get(row.batch_id)
    if (of) of[row.state] = Number(row.n)
  }
  return counts
}

/** Gates of the project, newest first. */
export function listGates(
  ctx: TenantCtx,
  projectKey: string,
  q: { state?: GateState; key?: string; cursor?: string; limit: number },
): Promise<{ gates: GateSummary[]; nextCursor: string | null }> {
  const cursor = decodeCursor(q.cursor)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await trx
      .selectFrom('gates as g')
      .innerJoin('machines as m', 'm.id', 'g.machine_id')
      .select([
        'g.id',
        'g.key',
        'g.state',
        'm.name as machine',
        'g.cwd',
        'g.head_sha',
        'g.dirty',
        'g.batch_id',
        'g.created_at',
        'g.finished_at',
        micros('g.created_at').as('us'),
      ])
      .where('g.project_id', '=', project.id)
      .$if(q.state !== undefined, (query) => query.where('g.state', '=', q.state as GateState))
      .$if(q.key !== undefined, (query) => query.where('g.key', '=', q.key as string))
      .$if(cursor !== null, (query) => query.where(before('g.created_at', 'g.id', cursor as Cursor)))
      .orderBy('g.created_at', 'desc')
      .orderBy('g.id', 'desc')
      .limit(q.limit + 1)
      .execute()
    const { page, nextCursor } = paged(rows, q.limit)
    const counts = await jobCounts(
      trx,
      page.map((g) => g.batch_id),
    )
    return {
      gates: page.map((g) => ({
        id: g.id,
        key: g.key,
        state: g.state,
        machine: g.machine,
        cwd: g.cwd,
        headSha: g.head_sha,
        dirty: g.dirty,
        batch: g.batch_id,
        createdAt: g.created_at,
        finishedAt: g.finished_at,
        wallMs: g.finished_at ? g.finished_at.getTime() - g.created_at.getTime() : null,
        checks: counts.get(g.batch_id) as JobCounts,
      })),
      nextCursor,
    }
  })
}

/** Batches of the project, from `batch submit` and from gates, newest first. */
export function listBatches(
  ctx: TenantCtx,
  projectKey: string,
  q: { cursor?: string; limit: number },
): Promise<{ batches: BatchSummary[]; nextCursor: string | null }> {
  const cursor = decodeCursor(q.cursor)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await trx
      .selectFrom('job_batches as b')
      .innerJoin('members as mb', 'mb.id', 'b.created_by')
      .leftJoin('gates as g', 'g.batch_id', 'b.id')
      .select([
        'b.id',
        'b.created_at',
        'mb.name as created_by',
        'g.id as gate_id',
        'g.key as gate_key',
        micros('b.created_at').as('us'),
      ])
      .where('b.project_id', '=', project.id)
      .$if(cursor !== null, (query) => query.where(before('b.created_at', 'b.id', cursor as Cursor)))
      .orderBy('b.created_at', 'desc')
      .orderBy('b.id', 'desc')
      .limit(q.limit + 1)
      .execute()
    const { page, nextCursor } = paged(rows, q.limit)
    const counts = await jobCounts(
      trx,
      page.map((b) => b.id),
    )
    return {
      batches: page.map((b) => ({
        id: b.id,
        createdAt: b.created_at,
        createdBy: b.created_by,
        gate: b.gate_id === null || b.gate_key === null ? null : { id: b.gate_id, key: b.gate_key },
        jobs: counts.get(b.id) as JobCounts,
      })),
      nextCursor,
    }
  })
}

// Read-only lists and indicators for the operational view, `devrounds run list` and `devrounds indicators`. Queues,
// a run and its log page are on the routes of job-routes.ts and run-routes.ts.
export const viewRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database> }> = async (app, { db }) => {
  authenticateMembers(app, db)

  app.get(
    '/runs',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object(
          {
            state: Type.Optional(oneOf(RUN_STATES)),
            jobType: Type.Optional(Key),
            queue: Type.Optional(Key),
            task: Type.Optional(Key),
            ...Page,
          },
          { additionalProperties: false },
        ),
      },
    },
    (request) => listRuns(memberCtx(db, request), request.params.key, request.query),
  )

  app.get(
    '/jobs',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object({ state: Type.Optional(oneOf(JOB_STATES)), ...Page }, { additionalProperties: false }),
      },
    },
    (request) => listJobs(memberCtx(db, request), request.params.key, request.query),
  )

  app.get(
    '/gates',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object(
          { state: Type.Optional(oneOf(GATE_STATES)), gate: Type.Optional(Key), ...Page },
          { additionalProperties: false },
        ),
      },
    },
    (request) => {
      const { state, gate, cursor, limit } = request.query
      return listGates(memberCtx(db, request), request.params.key, { state, key: gate, cursor, limit })
    },
  )

  app.get(
    '/batches',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object({ ...Page }, { additionalProperties: false }),
      },
    },
    (request) => listBatches(memberCtx(db, request), request.params.key, request.query),
  )

  app.get(
    '/indicators',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object(
          {
            period: Type.Unsafe<'day' | 'week'>({ type: 'string', enum: ['day', 'week'], default: 'day' }),
            from: Type.Optional(Type.String()),
            to: Type.Optional(Type.String()),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request) =>
      runIndicators(memberCtx(db, request), request.params.key, periodWindow('indicators window', request.query)),
  )

  app.get(
    '/indicators/gates',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object(
          {
            period: Type.Unsafe<'day' | 'week'>({ type: 'string', enum: ['day', 'week'], default: 'day' }),
            from: Type.Optional(Type.String()),
            to: Type.Optional(Type.String()),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request) =>
      gateIndicators(memberCtx(db, request), request.params.key, periodWindow('gate indicators', request.query)),
  )

  app.get('/indicators/now', { schema: { params: Type.Object({ key: Key }) } }, (request) =>
    indicatorsNow(memberCtx(db, request), request.params.key),
  )

  app.get('/environments', { schema: { params: Type.Object({ key: Key }) } }, (request) =>
    environmentsView(memberCtx(db, request), request.params.key),
  )
}
