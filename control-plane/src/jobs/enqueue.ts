import { randomUUID } from 'node:crypto'
import type { Static } from '@sinclair/typebox'
import { sql } from 'kysely'
import type { FailureClass, JobState, RunState } from '../db/schema.ts'
import type { AgentDef } from '../engines/agent-runtime/contract.ts'
import { renderPrompt } from '../engines/agent-runtime/prompt.ts'
import { fail } from '../errors/error.ts'
import { caseDuplicateEnvName, sameEnvName } from '../job-types/file.ts'
import { findJobType } from '../job-types/service.ts'
import { type Ctx, findProject, findTask, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { DEFAULT_QUEUE, ensureQueue, type QueueRow } from '../queues/service.ts'
import { isUuid, loadRunView, type RunView } from '../runs/view.ts'
import { notifyScheduler } from '../scheduler/notify.ts'
import { claimService, recordServiceStart } from '../scheduler/services.ts'
import { assertQueueRoom } from '../tenancy/limits.ts'
import { validate } from '../validate.ts'
import { checkWorkspaceRepo } from '../workspaces/checkout.ts'
import { BatchInput, type BatchJob } from './batch-file.ts'
import { findCachedRun } from './cache.ts'
import { checkRunFiles, insertJobFiles, type RunFileInput } from './files.ts'
import { checkGraph } from './graph.ts'
import { type JobWorkspace, jobCwd } from './workspace.ts'

export type EnqueueInput = {
  projectKey: string
  jobTypeKey: string
  // Exactly one of cwd and workspace (jobs/workspace.ts jobCwd).
  cwd?: string
  workspace?: JobWorkspace
  machineName?: string
  queueKey?: string
  taskKey?: string
  // Appended to the job type's command args (needs args_from_job).
  args?: string[]
  // Values of names the job type lists in job_env, over its env_set.
  env?: Record<string, string>
  // Values an agent job type's prompt reads as {{input.<key>}}; only an agent job type takes them.
  input?: Record<string, string>
  // Files the run finds under `in/` of its run directory (feature run-files), by path below it.
  files?: RunFileInput[]
  // The caller's key of the job's inputs; a recent finished run with it answers for the job (cache.ts).
  cacheKey?: string
  // An agent permission mode over the job type's; set only by the control plane (a launch with the project's
  // skip-permissions box, sessions/defaults.ts), from the runtime's own catalog, never from a request.
  permissionMode?: string
}

export type BatchView = {
  id: string
  // By ref; runId is the job's latest run, cachedFrom the run it is a cache hit of.
  jobs: { ref: string; jobId: string; runId: string; jobType: string; state: JobState; cachedFrom: string | null }[]
}

// One row of GET /jobs (api/view-routes.ts listJobs).
export type JobSummary = {
  id: string
  // Null for a job not made by a batch (`run start`, a schedule).
  ref: string | null
  batch: string | null
  jobType: string
  state: JobState
  // Runs with cause first or retry: a requeue is not the job's fault and never counts (jobs/outcome.ts).
  attempts: number
  // Refs of the jobs it waits for (the id for one without a ref).
  dependsOn: string[]
  lastRun: { id: string; state: RunState; failureClass: FailureClass | null }
}

type JobValues = {
  job_type_id: string
  queue_id: string
  machine_id: string | null
  task_id: string | null
  cwd: string
  // JSON of the JobWorkspace, or null.
  workspace: string | null
  // JSON, for the jsonb columns.
  args: string
  env: string
  input: string
  cache_key: string | null
  permission_mode: string | null
}

function cached<T>(load: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const seen = new Map<string, T>()
  return async (key) => {
    const hit = seen.get(key)
    if (hit !== undefined) return hit
    const value = await load(key)
    seen.set(key, value)
    return value
  }
}

// Resolves the keys of one job inside the project and checks its args and env against the job type; `path` prefixes
// the DR101 path (`/jobs/<i>` in a batch). Lookups repeat across the jobs of a batch, so they are cached per call.
// A service job type is refused unless `services` (run start only): a batch, gate, flow or schedule would start a
// second live run beside the one scheduler/services.ts keeps, or one it never restarts.
export function resolver(trx: Trx, projectId: string, opts: { services?: boolean } = {}) {
  const jobType = cached((key) => findJobType(trx, projectId, key))
  const queue = cached(async (key): Promise<QueueRow & { allowed: Set<string> }> => {
    const row = await ensureQueue(trx, projectId, key)
    const listed = await trx
      .selectFrom('queue_job_types')
      .select('job_type_id')
      .where('queue_id', '=', row.id)
      .execute()
    return { ...row, allowed: new Set(listed.map((l) => l.job_type_id)) }
  })
  // A pin names a live machine of the tenant; a revoked one could never run the job. Shared lock: a revoke waits for
  // this transaction, and then its sweep of pinned queued runs (failRevokedRuns) sees the new ones.
  const machine = cached(async (name) => {
    const row = await trx
      .selectFrom('machines')
      .select('id')
      .where('name', '=', name)
      .where('revoked_at', 'is', null)
      .forShare()
      .executeTakeFirst()
    return row?.id ?? fail('DR201', { kind: 'machine', key: name })
  })

  return async (i: Omit<EnqueueInput, 'projectKey'>, path = ''): Promise<JobValues> => {
    const type = await jobType(i.jobTypeKey)
    if (type.service !== null && !opts.services) {
      fail('DR101', {
        path: `${path}/jobType`,
        reason: `job type ${type.key} is a service; start it with run start --machine`,
      })
    }
    const cwd = jobCwd(i.cwd, i.workspace, path)
    if (i.workspace !== undefined && type.service !== null) {
      fail('DR101', {
        path: `${path}/workspace`,
        reason: 'a service runs in a directory of its machine, not a workspace',
      })
    }
    if (i.workspace !== undefined) await checkWorkspaceRepo(trx, projectId, i.workspace, path)
    const args = i.args ?? []
    if (args.length > 0 && !type.args_from_job) {
      fail('DR101', { path: `${path}/args`, reason: `job type ${type.key} does not take job args (args_from_job)` })
    }
    const twice = caseDuplicateEnvName(Object.keys(i.env ?? {}))
    if (twice !== undefined) {
      fail('DR101', { path: `${path}/env/${twice}`, reason: 'set twice, names differing only by case' })
    }
    for (const name of Object.keys(i.env ?? {})) {
      if (!type.job_env.some((allowed) => sameEnvName(allowed, name))) {
        fail('DR101', {
          path: `${path}/env/${name}`,
          reason: `job type ${type.key} does not let a job set ${name} (job_env)`,
        })
      }
    }
    const input = i.input ?? {}
    const agent = type.agent as AgentDef | null
    if (agent === null && Object.keys(input).length > 0) {
      fail('DR101', { path: `${path}/input`, reason: `job type ${type.key} is not an agent job type` })
    }
    // Rendered here only to refuse a job whose prompt cannot be filled; dispatch renders it for the Offer.
    if (agent !== null) {
      for (const template of [agent.prompt, agent.system_prompt_append]) {
        if (template !== undefined) renderPrompt(template, { args, input }, path)
      }
    }
    const q = await queue(i.queueKey ?? DEFAULT_QUEUE)
    // A queue that lists no job types takes every one.
    if (q.allowed.size > 0 && !q.allowed.has(type.id)) fail('DR153', { jobType: type.key, queue: q.key })
    return {
      job_type_id: type.id,
      queue_id: q.id,
      machine_id: i.machineName === undefined ? null : await machine(i.machineName),
      task_id: i.taskKey === undefined ? null : (await findTask(trx, projectId, i.taskKey)).id,
      cwd,
      workspace: i.workspace === undefined ? null : JSON.stringify(i.workspace),
      args: JSON.stringify(args),
      env: JSON.stringify(i.env ?? {}),
      input: JSON.stringify(input),
      cache_key: i.cacheKey ?? null,
      permission_mode: agent === null ? null : (i.permissionMode ?? null),
    }
  }
}

type FirstRun = Awaited<ReturnType<typeof firstRunOf>>

// The job and first-run columns of a job: a cache hit ends both at insert (finished, nothing else stamped: no
// machine, no offer, no start), so claim_run never sees its run and its dependents may be claimed at once.
// `eligible` false (a job behind a job that runs) makes it a plain queued job.
async function firstRunOf(trx: Trx, projectId: string, values: JobValues, eligible = true) {
  const hit =
    !eligible || values.cache_key === null
      ? null
      : await findCachedRun(trx, projectId, values.job_type_id, values.cache_key)
  if (hit === null) return { hit, job: {}, run: {} }
  return {
    hit,
    job: { state: 'finished' as const },
    run: { state: 'finished' as const, finished_at: sql<Date>`now()`, cached_from_run_id: hit },
  }
}

/**
 * Queues a job outside any batch and its first run (attempt 1, cause first, no machine until the scheduler places
 * it), then wakes the scheduler at commit. A cache hit (cacheKey) ends at once and wakes nobody.
 */
export function enqueueRun(ctx: Ctx, i: EnqueueInput): Promise<RunView> {
  const files = checkRunFiles(i.files ?? [])
  return run(ctx, async (trx) => {
    const project = await findProject(trx, i.projectKey)
    const values = await resolver(trx, project.id, { services: true })(i)
    const serviceId = await serviceOf(trx, ctx, project.id, values)
    // A service run is never a cache hit: it is meant to stay up, not to answer for its inputs.
    const first = await firstRunOf(trx, project.id, values, serviceId === null)
    if (first.hit === null) await assertQueueRoom(trx, 1)
    const job = await trx
      .insertInto('jobs')
      .values({
        tenant_id: ctx.tenantId,
        project_id: project.id,
        created_by: ctx.actor.id,
        ...values,
        ...first.job,
        service_id: serviceId,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await insertJobFiles(trx, ctx.tenantId, job.id, files)
    const { id } = await trx
      .insertInto('runs')
      .values({
        tenant_id: ctx.tenantId,
        project_id: project.id,
        job_id: job.id,
        job_type_id: values.job_type_id,
        ...first.run,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    if (serviceId !== null) await recordServiceStart(trx, ctx, serviceId, job.id, id)
    if (first.hit === null) await notifyScheduler(trx, ctx.tenantId)
    return loadRunView(trx, id)
  })
}

// The service a `run start` of a service job type turns on (scheduler/services.ts), on the machine it must name; null
// for any other job type.
async function serviceOf(trx: Trx, ctx: Ctx, projectId: string, values: JobValues): Promise<string | null> {
  const { service } = await trx
    .selectFrom('job_types')
    .select('service')
    .where('id', '=', values.job_type_id)
    .executeTakeFirstOrThrow()
  if (service === null) return null
  const machineId =
    values.machine_id ?? fail('DR101', { path: '/machine', reason: 'a service job type runs on a named machine' })
  const { job_type_id, queue_id, cwd, args, env } = values
  return claimService(trx, ctx, projectId, { job_type_id, queue_id, machine_id: machineId, cwd, args, env })
}

// A batch job as insertBatch takes it: its cwd may come from the defaults.
export type BatchJobValues = Omit<Static<typeof BatchJob>, 'cwd'> & { cwd?: string }

/**
 * Inserts the jobs of `input` into batch `batchId` (the job_batches row is the caller's), each with its first run,
 * and their depends_on edges, and wakes the scheduler at commit when any run is queued. `defaults` fill a job's
 * missing cwd and queue, and pin a job without `machine` to a machine by id; `listPath` prefixes DR101 paths so they
 * name the caller's file (`/checks` for a gate, default `/jobs`). The graph is checked before any job is
 * written; any error (graph, unknown key, DR153) throws, so the caller's transaction leaves nothing behind.
 */
export async function insertBatch(
  trx: Trx,
  ctx: Ctx,
  projectId: string,
  batchId: string,
  input: { jobs: BatchJobValues[] },
  defaults: { machineId?: string; queueKey?: string; cwd?: string; listPath?: string } = {},
): Promise<void> {
  const listPath = defaults.listPath ?? '/jobs'
  checkGraph(
    batchId,
    input.jobs.map((job) => ({ ref: job.ref, dependsOn: job.depends_on ?? [] })),
    listPath,
  )
  const resolve = resolver(trx, projectId)
  const valuesOf = new Map<string, JobValues>()
  for (const [index, job] of input.jobs.entries()) {
    // A workspace job takes no default cwd: jobCwd refuses only a cwd the job itself names beside its workspace.
    const cwd = job.workspace === undefined ? (job.cwd ?? defaults.cwd) : job.cwd
    const values = await resolve(
      {
        jobTypeKey: job.job_type,
        cwd,
        workspace: job.workspace,
        machineName: job.machine,
        queueKey: job.queue ?? defaults.queueKey,
        taskKey: job.task,
        args: job.args,
        env: job.env,
        input: job.input,
        cacheKey: job.cache_key,
      },
      `${listPath}/${index}`,
    )
    if (job.machine === undefined && defaults.machineId !== undefined) values.machine_id = defaults.machineId
    valuesOf.set(job.ref, values)
  }
  // A job is a hit only when every job it depends on is a hit of this submit too: claim_run gates on direct
  // dependencies and the skip walk (jobs/outcome.ts endJob) passes only through open jobs, so a finished job behind
  // one that runs would let its dependents run before it, and keep running them when it fails. Depth first over the
  // checked (acyclic) graph, so each dependency is decided before its dependents.
  const dependsOn = new Map(input.jobs.map((job) => [job.ref, job.depends_on ?? []]))
  const firstOf = new Map<string, FirstRun>()
  const decide = async (ref: string): Promise<FirstRun> => {
    const known = firstOf.get(ref)
    if (known) return known
    let eligible = true
    for (const dep of dependsOn.get(ref) ?? []) {
      if ((await decide(dep)).hit === null) eligible = false
    }
    const first = await firstRunOf(trx, projectId, valuesOf.get(ref) as JobValues, eligible)
    firstOf.set(ref, first)
    return first
  }
  for (const job of input.jobs) await decide(job.ref)
  const decided = (ref: string) => firstOf.get(ref) as FirstRun
  await assertQueueRoom(trx, input.jobs.filter((job) => decided(job.ref).hit === null).length)

  const base = { tenant_id: ctx.tenantId, project_id: projectId }
  const jobs = await trx
    .insertInto('jobs')
    .values(
      input.jobs.map((job) => ({
        ...base,
        created_by: ctx.actor.id,
        ...(valuesOf.get(job.ref) as JobValues),
        ...decided(job.ref).job,
        batch_id: batchId,
        ref: job.ref,
      })),
    )
    .returning(['id', 'ref', 'job_type_id'])
    .execute()
  const idOf = new Map(jobs.map((job) => [job.ref as string, job.id]))
  await trx
    .insertInto('runs')
    .values(
      jobs.map((job) => ({
        ...base,
        job_id: job.id,
        job_type_id: job.job_type_id,
        // By ref: RETURNING promises no order.
        ...decided(job.ref as string).run,
      })),
    )
    .execute()
  const edges = input.jobs.flatMap((job) =>
    // A ref listed twice in depends_on is one edge.
    [...new Set(job.depends_on ?? [])].map((ref) => ({
      tenant_id: ctx.tenantId,
      job_id: idOf.get(job.ref) as string,
      depends_on_job_id: idOf.get(ref) as string,
    })),
  )
  if (edges.length > 0) await trx.insertInto('job_dependencies').values(edges).execute()
  if (input.jobs.some((job) => decided(job.ref).hit === null)) await notifyScheduler(trx, ctx.tenantId)
}

/** Queues every job of `input` (insertBatch) in a new batch, in one transaction: any error leaves nothing behind. */
export async function submitBatch(ctx: Ctx, projectKey: string, input: BatchInput): Promise<BatchView> {
  validate(BatchInput, input)
  // The id is chosen here so DR152 can name the batch it refuses.
  const batchId = randomUUID()
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    await trx
      .insertInto('job_batches')
      .values({ id: batchId, tenant_id: ctx.tenantId, project_id: project.id, created_by: ctx.actor.id })
      .execute()
    await insertBatch(trx, ctx, project.id, batchId, input)
    return loadBatchView(trx, project.id, batchId)
  })
}

/** A batch of another project or tenant answers DR201 as if it did not exist. */
export async function batchView(ctx: TenantCtx, projectKey: string, batchId: string): Promise<BatchView> {
  if (!isUuid(batchId)) fail('DR201', { kind: 'batch', key: batchId })
  return run(ctx, async (trx) => loadBatchView(trx, (await findProject(trx, projectKey)).id, batchId))
}

async function loadBatchView(trx: Trx, projectId: string, batchId: string): Promise<BatchView> {
  const batch = await trx
    .selectFrom('job_batches')
    .select('id')
    .where('id', '=', batchId)
    .where('project_id', '=', projectId)
    .executeTakeFirst()
  if (!batch) fail('DR201', { kind: 'batch', key: batchId })
  const jobs = await trx
    .selectFrom('jobs as j')
    .innerJoin('job_types as jt', 'jt.id', 'j.job_type_id')
    .innerJoin('runs as r', 'r.job_id', 'j.id')
    .select(['j.id', 'j.ref', 'j.state', 'jt.key as job_type', 'r.id as run_id', 'r.cached_from_run_id'])
    .where('j.batch_id', '=', batchId)
    .where(({ eb, selectFrom }) =>
      eb(
        'r.attempt',
        '=',
        selectFrom('runs as last')
          .select(({ fn }) => fn.max('last.attempt').as('a'))
          .whereRef('last.job_id', '=', 'j.id'),
      ),
    )
    .orderBy('j.ref')
    .execute()
  return {
    id: batch.id,
    jobs: jobs.map((job) => ({
      ref: job.ref as string,
      jobId: job.id,
      runId: job.run_id,
      jobType: job.job_type,
      state: job.state,
      cachedFrom: job.cached_from_run_id,
    })),
  }
}
