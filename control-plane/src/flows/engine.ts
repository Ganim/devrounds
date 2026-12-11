import { Value } from '@sinclair/typebox/value'
import { type Kysely, sql } from 'kysely'
import type { Database, FlowNodeKind, FlowRunState, JobState } from '../db/schema.ts'
import type { AgentDef } from '../engines/agent-runtime/contract.ts'
import { callTool } from '../engines/hub/calls.ts'
import { familyOf } from '../engines/hub/contract.ts'
import type { HubCaller } from '../engines/hub/tokens.ts'
import { findHubTool } from '../engines/registry.ts'
import { pullFields, pullSubject, safeInput } from '../engines/webhooks/fields.ts'
import { DevRoundsError, explain, fail } from '../errors/error.ts'
import { withDefaults } from '../job-types/file.ts'
import { writeJobType } from '../job-types/service.ts'
import { resolver } from '../jobs/enqueue.ts'
import { checkRunFiles, insertJobFiles } from '../jobs/files.ts'
import { sweepPatrol } from '../patrols/sweep.ts'
import type { Trx } from '../planning/resolve.ts'
import { notifyScheduler } from '../scheduler/notify.ts'
import type { SchedulerLog } from '../scheduler/scheduler.ts'
import { Vault } from '../secrets/vault.ts'
import { withTenant } from '../tenancy/scope.ts'
import {
  CODE_LIMITS,
  CODE_NODE_JOB_TYPE,
  CODE_NODE_JOB_TYPE_FILE,
  type CodeJob,
  codeNodeFiles,
  schemaMismatch,
} from './code-node.ts'
import { measureFinding, revertChange } from './correction.ts'
import {
  type BlockNode,
  branchLabel,
  type CleanupNode,
  type CodeNode,
  childInput,
  type EnqueueNode,
  type FlowDocument,
  type FlowNode,
  type JobNode,
  type MapNode,
  mapItems,
  type PullRequestNode,
  render,
} from './document.ts'
import { startableFlow, startFlowRunIn } from './service.ts'

// The flow engine (P4 design §2.G 32). A flow run moves only inside the transaction of what moved it: its start, the
// end of the job its node waits on (jobs/outcome.ts endJob), the scheduler tick that wakes a due wait, a cancel, a
// resume or a rerun. Each takes the flow run's row lock first, so two of them never move one run at once. Between two
// of them a run waits on open node runs: one job (a job node's or a cleanup's) or wait, or inside an open join or race
// (P4-T20) one per branch still out; the other kinds are passed in the same transaction. A node run in a branch names
// its join or race (parent_id) and the branch (branch); an edge back to that join or race ends the branch (arrive).
//
// Every job a node makes is a job of the run's task, created by whoever started the run.

// Bounds one move: max_visits bounds every cycle (flows/document.ts), so this only catches a long chain of branches.
const MAX_STEPS = 500

export type FlowRunRow = {
  id: string
  tenant_id: string
  project_id: string
  flow_key: string
  task_id: string
  task_key: string
  created_by: string
  state: FlowRunState
  source_key: string | null
  input: Record<string, string>
  document: FlowDocument
  // How many times a person reran it (flows/service.ts rerunFlowRun); each node run carries the rerun that made it.
  reruns: number
  // A map child's map node run (0073), and the run's rendered dedup key.
  parent_node_run_id: string | null
  dedup_key: string | null
}

export type Last = { outcome: string | null; data: Record<string, unknown> }

// The open join or race node run a branch belongs to.
type Parent = { id: string; node: string }

// Where a node is entered from: the node run whose outcome led to it (null for the start). Kept on the new node run
// as prev_id, so a rerun finds what a node was entered with. `parent` and `branch` place it inside a branch.
export type At = { prev: string | null; parent?: Parent | null; branch?: string | null }

/** The flow run `id` locked for no key update, with its document and task key; undefined when there is none. */
export async function lockFlowRun(trx: Trx, id: string, opts: { skipLocked?: boolean } = {}) {
  let query = trx
    .selectFrom('flow_runs')
    .select([
      'id',
      'tenant_id',
      'project_id',
      'flow_id',
      'flow_key',
      'task_id',
      'created_by',
      'state',
      'source_key',
      'input',
      'reruns',
      'parent_node_run_id',
      'dedup_key',
    ])
    .where('id', '=', id)
    .forNoKeyUpdate()
  if (opts.skipLocked) query = query.skipLocked()
  const row = await query.executeTakeFirst()
  if (!row) return undefined
  const extra = await trx
    .selectFrom('flows as f')
    .innerJoin('tasks as t', (join) => join.on('t.id', '=', row.task_id))
    .select(['f.document', 't.key as task_key'])
    .where('f.id', '=', row.flow_id)
    .executeTakeFirstOrThrow()
  return {
    ...row,
    input: row.input as Record<string, string>,
    document: extra.document as FlowDocument,
    task_key: extra.task_key,
  } satisfies FlowRunRow
}

/** Writes a plan event of the run's task. */
export async function flowEvent(
  trx: Trx,
  fr: Pick<FlowRunRow, 'tenant_id' | 'project_id' | 'task_id'>,
  actorId: string,
  kind:
    | 'flow_run_start'
    | 'flow_run_end'
    | 'flow_run_resume'
    | 'flow_run_rerun'
    | 'flow_run_signal'
    | 'finding_measured'
    | 'finding_revert',
  data: object,
  reason: string | null = null,
): Promise<void> {
  await trx
    .insertInto('plan_events')
    .values({
      tenant_id: fr.tenant_id,
      project_id: fr.project_id,
      task_id: fr.task_id,
      actor_id: actorId,
      kind,
      reason,
      data: JSON.stringify(data),
    })
    .execute()
}

/**
 * Closes the open node runs of flow run `fr` with outcome cancelled: every one, or those of the branches of join or
 * race node run `parent`. A closed job node whose job may still run is marked `stop: pending` in its data, and the
 * scheduler is woken: its tick stops that job's live run after this commits (flows/stops.ts), as nothing that moves a
 * run here can reach an executor. A wait just closes. Returns the jobs of the closed job nodes.
 */
export async function cancelOpenNodes(
  trx: Trx,
  fr: FlowRunRow,
  o: { parent?: string; stop: boolean },
): Promise<string[]> {
  let query = trx
    .updateTable('flow_node_runs')
    .set({
      outcome: 'cancelled',
      ended_at: sql<Date>`now()`,
      ...(o.stop && {
        data: sql<string>`case when job_id is null then data else data || '{"stop":"pending"}'::jsonb end`,
      }),
    })
    .where('flow_run_id', '=', fr.id)
    .where('ended_at', 'is', null)
  if (o.parent !== undefined) query = query.where('parent_id', '=', o.parent)
  const rows = await query.returning('job_id').execute()
  const jobs = rows.flatMap((r) => (r.job_id === null ? [] : [r.job_id]))
  if (o.stop && jobs.length > 0) await notifyScheduler(trx, fr.tenant_id)
  return jobs
}

/**
 * Ends running flow run `fr` (or a parked one a person cancels) in `state` with `reason`, and records it on the task.
 * Branches still out (a branch that parked the run while others ran) are cancelled, their jobs stopped.
 */
export async function endFlowRun(
  trx: Trx,
  fr: FlowRunRow,
  state: Exclude<FlowRunState, 'running'>,
  reason: string | null,
  actorId = fr.created_by,
): Promise<void> {
  await cancelMapChildren(trx, fr, null, `run ${fr.id} ended ${state}`)
  await cancelOpenNodes(trx, fr, { stop: true })
  await trx
    .updateTable('flow_runs')
    .set({ state, reason, ended_at: sql<Date>`now()` })
    .where('id', '=', fr.id)
    .execute()
  fr.state = state
  await flowEvent(trx, fr, actorId, 'flow_run_end', { flow: fr.flow_key, run: fr.id, state }, reason)
  // A trigger fire of this flow and source key may be pending on this run (due_trigger_fires), or this run is a map
  // child its parent's map waits on (pollMaps): the tick moves either.
  if (fr.source_key !== null || fr.parent_node_run_id !== null) await notifyScheduler(trx, fr.tenant_id)
}

// Cancels the running child runs of the map node runs of `fr` (of `nodeRun` only, when given). Always parent then child:
// a child's end never locks its parent (it only wakes the scheduler), so the two orders never cross.
async function cancelMapChildren(trx: Trx, fr: FlowRunRow, nodeRun: string | null, reason: string): Promise<void> {
  let query = trx
    .selectFrom('flow_runs as c')
    .innerJoin('flow_node_runs as n', 'n.id', 'c.parent_node_run_id')
    .select('c.id')
    .where('n.flow_run_id', '=', fr.id)
    .where('c.state', '=', 'running')
    .orderBy('c.map_index')
  if (nodeRun !== null) query = query.where('n.id', '=', nodeRun)
  for (const { id } of await query.execute()) {
    const child = await lockFlowRun(trx, id)
    if (child?.state === 'running') await endFlowRun(trx, child, 'cancelled', reason, fr.created_by)
  }
}

// The visits of `node` in the run's current rerun (what max_visits bounds: a rerun is a person's decision, so the
// bound starts again), the visit number it takes next (over the whole run, unique per node) and the next seq.
async function countsOf(
  trx: Trx,
  fr: FlowRunRow,
  node: string,
): Promise<{ visits: number; visit: number; seq: number }> {
  const { rows } = await sql<{ visits: string; last: number | null; total: string }>`
    select count(*) filter (where node = ${node} and rerun = ${fr.reruns}) as visits,
      max(visit) filter (where node = ${node}) as last, count(*) as total
    from flow_node_runs where flow_run_id = ${fr.id}`.execute(trx)
  return { visits: Number(rows[0].visits), visit: (rows[0].last ?? 0) + 1, seq: Number(rows[0].total) + 1 }
}

type JobSpec = Omit<Parameters<ReturnType<typeof resolver>>[0], 'taskKey'> & {
  // A code node's job (flows/code-node.ts): what jobs.code_node holds, and its run files.
  code?: { job: CodeJob; files: { path: string; content_b64: string }[] }
}

// The job a job or enqueue node queues, its templates filled from the run's input.
function jobOf(fr: FlowRunRow, node: JobNode | EnqueueNode): JobSpec {
  const fill = (values: Record<string, string> | undefined) =>
    values && Object.fromEntries(Object.entries(values).map(([k, v]) => [k, render(v, fr.input)]))
  return {
    jobTypeKey: node.job_type,
    cwd: render(node.cwd, fr.input),
    args: node.args?.map((arg) => render(arg, fr.input)),
    env: fill(node.env),
    input: fill(node.input),
    queueKey: node.queue,
    machineName: node.machine,
  }
}

// Queues `spec` (and its first run) as a job of the run's task, as `run start` would, with its flow's priority (0073).
async function createJob(trx: Trx, fr: FlowRunRow, spec: JobSpec): Promise<string> {
  const { code, ...rest } = spec
  const files = code === undefined ? [] : checkRunFiles(code.files)
  const values = await resolver(trx, fr.project_id)({ ...rest, taskKey: fr.task_key })
  const base = { tenant_id: fr.tenant_id, project_id: fr.project_id }
  const job = await trx
    .insertInto('jobs')
    .values({
      ...base,
      created_by: fr.created_by,
      ...values,
      priority: fr.document.priority ?? 0,
      code_node: code === undefined ? null : JSON.stringify(code.job),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  if (files.length > 0) await insertJobFiles(trx, fr.tenant_id, job.id, files)
  await trx
    .insertInto('runs')
    .values({ ...base, job_id: job.id, job_type_id: values.job_type_id })
    .execute()
  await notifyScheduler(trx, fr.tenant_id)
  return job.id
}

// The job of a code node, its input rendered from the run's input and the previous node's data. The engine job type
// is written into the project first (writeJobType: the runner image a release pins reaches every project at its next
// code node). An input that does not match input_schema is an error for the run to park on.
async function codeJobOf(
  trx: Trx,
  fr: FlowRunRow,
  id: string,
  node: CodeNode,
  last: Record<string, unknown>,
): Promise<JobSpec | { error: string }> {
  const input = Object.fromEntries(Object.entries(node.input ?? {}).map(([k, v]) => [k, render(v, fr.input, last)]))
  const mismatch = node.input_schema === undefined ? null : schemaMismatch(node.input_schema, input, 'input')
  if (mismatch !== null) return { error: mismatch }
  await writeJobType(trx, fr.tenant_id, fr.project_id, withDefaults(CODE_NODE_JOB_TYPE_FILE))
  const secrets = node.secrets ?? []
  return {
    jobTypeKey: CODE_NODE_JOB_TYPE,
    cwd: render(node.cwd, fr.input),
    queueKey: node.queue,
    machineName: node.machine,
    code: {
      job: {
        flow: fr.flow_key,
        node: id,
        network: node.network ?? 'none',
        memory_mb: node.memory_mb ?? CODE_LIMITS.memoryDefault,
        timeout_s: node.timeout_s ?? CODE_LIMITS.timeoutDefault,
        secrets,
        output_schema: node.output_schema ?? null,
      },
      files: codeNodeFiles({ node: id, language: node.language, source: node.source, input, secrets }),
    },
  }
}

export function edge(node: FlowNode, label: string): string | undefined {
  const next = 'next' in node ? node.next : undefined
  return next?.[label] ?? next?.default
}

// As vcs_repos and the code host write it.
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/

type Linked =
  | { label: 'linked' | 'started' | 'running'; data: Record<string, unknown> }
  | { error: string; data: Record<string, unknown> }

// A pull_request node (flows/document.ts): links the pull request to the run's task and starts the node's flow for
// it. The link replaces an earlier one: the task that shipped the pull request last owns its rounds. A flow that
// cannot start for another reason than a live run (DR314) rolls back to before it and parks this run with the reason.
async function linkPullRequest(
  trx: Trx,
  fr: FlowRunRow,
  node: PullRequestNode,
  last: Record<string, unknown>,
): Promise<Linked> {
  const repo = render(node.repo, fr.input, last)
  const numberText = render(node.number, fr.input, last)
  if (!REPO.test(repo)) return { error: `repo ${JSON.stringify(repo)} is not <owner>/<name>`, data: { repo } }
  if (!/^[1-9][0-9]{0,8}$/.test(numberText)) {
    return { error: `pull request number ${JSON.stringify(numberText)} is not a number`, data: { number: numberText } }
  }
  const number = Number(numberText)
  const pr = await trx
    .insertInto('pull_requests')
    .values({
      tenant_id: fr.tenant_id,
      project_id: fr.project_id,
      provider: node.provider,
      repo,
      number,
      task_id: fr.task_id,
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'provider', 'repo', 'number']).doUpdateSet({ task_id: fr.task_id }))
    .returningAll()
    .executeTakeFirstOrThrow()
  const data = { provider: node.provider, repo, number }
  if (node.flow === undefined) return { label: 'linked', data }
  const subject = pullSubject(node.provider, repo, number)
  await sql`savepoint flow_pull_request`.execute(trx)
  try {
    const run = await startFlowRunIn(trx, fr.tenant_id, fr.created_by, fr.project_id, node.flow, {
      task: fr.task_key,
      input: safeInput({ subject, repo }, pullFields(pr)),
      sourceKey: subject,
    })
    await sql`release savepoint flow_pull_request`.execute(trx)
    return { label: 'started', data: { ...data, flow_run: run } }
  } catch (err) {
    if (!(err instanceof DevRoundsError)) throw err
    await sql`rollback to savepoint flow_pull_request`.execute(trx)
    if (err.code === 'DR314') return { label: 'running', data: { ...data, flow_run: err.data.run } }
    return { error: explain(err.code, err.data).text, data: { ...data, error: err.code } }
  }
}

type Picked =
  | { label: 'none' | 'busy'; data: Record<string, unknown> }
  | { job: JobSpec; data: { checkout: string; path: string; branch: string } }

// A cleanup node (flows/document.ts): the task's checkout to remove and the job that removes it, or why there is none.
async function pickCheckout(trx: Trx, fr: FlowRunRow, node: CleanupNode): Promise<Picked> {
  let query = trx
    .selectFrom('checkouts as c')
    .leftJoin('machines as m', 'm.id', 'c.machine_id')
    .select(['c.id', 'c.path', 'c.path_key', 'c.branch', 'm.name as machine'])
    .where('c.task_id', '=', fr.task_id)
    .where('c.state', '<>', 'removed')
  if (node.branch !== undefined) query = query.where('c.branch', '=', render(node.branch, fr.input))
  const checkout = await query.orderBy('c.created_at').orderBy('c.id').limit(1).executeTakeFirst()
  if (!checkout) return { label: 'none', data: {} }
  const data = { checkout: checkout.id, path: checkout.path, branch: checkout.branch }
  // A run not yet ended whose cwd is the checkout or under it, compared as path_key is made (0046).
  const { rows } = await sql<{ id: string }>`
    select r.id from runs r join jobs j on j.id = r.job_id
    where r.state in ('queued', 'offered', 'admitted', 'running')
      and (lower(rtrim(replace(j.cwd, '\\', '/'), '/')) = ${checkout.path_key}
        or left(lower(replace(j.cwd, '\\', '/')), ${checkout.path_key.length + 1}) = ${`${checkout.path_key}/`})
    limit 1`.execute(trx)
  if (rows.length > 0) return { label: 'busy', data: { ...data, run: rows[0].id } }
  const job: JobSpec = {
    jobTypeKey: node.job_type,
    cwd: render(node.cwd, fr.input),
    args: [checkout.path, checkout.branch],
    queueKey: node.queue,
    // The path is a directory of that machine; a checkout of no known machine goes wherever the queue places it.
    machineName: checkout.machine ?? undefined,
  }
  return { job, data }
}

/**
 * What node `node` of flow run `fr` was entered with at its last visit: the outcome and data of the node run before
 * it (a park's is `resumed` with the answer, as resume passed it) and that node run's id. The start node, never
 * visited or entered first, is entered with nothing; another node the run never reached gives undefined.
 */
export async function entryOf(
  trx: Trx,
  fr: FlowRunRow,
  node: string,
): Promise<{ last: Last; prev: string | null } | undefined> {
  const start = { last: { outcome: null, data: {} }, prev: null }
  const visit = await trx
    .selectFrom('flow_node_runs')
    .select(['prev_id', 'seq'])
    .where('flow_run_id', '=', fr.id)
    .where('node', '=', node)
    .orderBy('seq', 'desc')
    .limit(1)
    .executeTakeFirst()
  if (!visit) return node === fr.document.start ? start : undefined
  const before = trx
    .selectFrom('flow_node_runs')
    .select(['id', 'kind', 'outcome', 'data'])
    .where('flow_run_id', '=', fr.id)
  const prev =
    visit.prev_id !== null
      ? await before.where('id', '=', visit.prev_id).executeTakeFirst()
      : // Rows written before 0043 have no prev_id; a run then had one path, so the row before entered it.
        node !== fr.document.start
        ? await before.where('seq', '=', visit.seq - 1).executeTakeFirst()
        : undefined
  if (!prev) return start
  const data = prev.data as Record<string, unknown>
  if (prev.kind === 'park') {
    return { last: { outcome: 'resumed', data: (data.answer as Record<string, unknown>) ?? {} }, prev: prev.id }
  }
  return { last: { outcome: prev.outcome, data }, prev: prev.id }
}

/**
 * Enters node `nodeId` of running flow run `fr` (locked by the caller), `last` being the result of the node before
 * it, and passes nodes until one waits or the run ends. A node entered once more than its max_visits parks the run;
 * so does a label with no edge, and a job node whose job cannot be queued (its job type gone, a queue that refuses
 * it): the run stops for a person with the reason, and whatever moved it (a run event) still commits. Inside a branch
 * (`at.parent`), an edge back to the branch's join or race ends the branch there instead (arrive).
 */
export async function proceed(trx: Trx, fr: FlowRunRow, nodeId: string, last: Last, at: At): Promise<void> {
  const parent = at.parent ?? null
  const branch = at.branch ?? null
  let id = nodeId
  let result = last
  let prev = at.prev
  for (let step = 0; step < MAX_STEPS; step++) {
    if (parent !== null && id === parent.node) return arrive(trx, fr, parent, branch as string, result)
    const node = fr.document.nodes[id]
    const { visits, visit, seq } = await countsOf(trx, fr, id)
    const maxVisits = 'max_visits' in node ? node.max_visits : undefined
    if (maxVisits !== undefined && visits >= maxVisits) {
      return endFlowRun(trx, fr, 'parked', `node ${id} reached max_visits ${maxVisits}`)
    }
    const row = {
      tenant_id: fr.tenant_id,
      flow_run_id: fr.id,
      node: id,
      kind: node.kind,
      visit,
      seq,
      rerun: fr.reruns,
      prev_id: prev,
      parent_id: parent?.id ?? null,
      branch,
    }
    const ended = async (outcome: string, data: object = {}) => {
      const done = await trx
        .insertInto('flow_node_runs')
        .values({ ...row, outcome, data: JSON.stringify(data), ended_at: sql<Date>`now()` })
        .returning('id')
        .executeTakeFirstOrThrow()
      return done.id
    }
    // A job node waits on `job`; `data` is its node run's data until the job ends (a cleanup's checkout).
    const queue = async (job: JobSpec, data: object = {}): Promise<void> => {
      let jobId: string
      try {
        jobId = await createJob(trx, fr, job)
      } catch (err) {
        if (!(err instanceof DevRoundsError)) throw err
        await ended('failed', { ...data, error: err.code })
        return endFlowRun(trx, fr, 'parked', `node ${id}: ${explain(err.code, err.data).text}`)
      }
      await trx
        .insertInto('flow_node_runs')
        .values({ ...row, job_id: jobId, data: JSON.stringify(data) })
        .execute()
    }
    // What a node passed in this transaction left with; the edge for it is followed below.
    let passed: { label: string; data: Record<string, unknown> }
    switch (node.kind) {
      case 'job':
        return queue(jobOf(fr, node))
      case 'code': {
        const job = await codeJobOf(trx, fr, id, node, result.data)
        if ('error' in job) {
          await ended('failed', { error: job.error })
          return endFlowRun(trx, fr, 'parked', `node ${id}: ${job.error}`)
        }
        return queue(job)
      }
      case 'wait':
        await trx
          .insertInto('flow_node_runs')
          .values({
            ...row,
            wake_at: sql<Date>`now() + make_interval(secs => ${node.duration_s})`,
            wakes_on_fire: node.wake_on_fire ?? false,
          })
          .execute()
        return
      case 'park': {
        // What resume checks the answer against is read from here, so it stays the one the person was asked.
        const reason = render(node.reason, fr.input)
        await ended('parked', { reason, ...(node.ask && { ask_schema: node.ask }) })
        return endFlowRun(trx, fr, 'parked', reason)
      }
      case 'finish':
        await ended('done')
        return endFlowRun(trx, fr, 'done', null)
      case 'branch':
        passed = { label: branchLabel(node, result, fr.input), data: result.data }
        break
      case 'join':
      case 'race': {
        // Open while its branches run; each branch is entered with what entered the block.
        const block = await trx.insertInto('flow_node_runs').values(row).returning('id').executeTakeFirstOrThrow()
        return openBranches(trx, fr, { id: block.id, node: id }, node, result)
      }
      case 'pull_request': {
        const linked = await linkPullRequest(trx, fr, node, result.data)
        if ('error' in linked) {
          await ended('failed', linked.data)
          return endFlowRun(trx, fr, 'parked', `node ${id}: ${linked.error}`)
        }
        passed = linked
        break
      }
      case 'cleanup': {
        const picked = await pickCheckout(trx, fr, node)
        if ('job' in picked) return queue(picked.job, picked.data)
        passed = picked
        break
      }
      case 'measure':
      case 'revert':
      case 'patrol': {
        const done =
          node.kind === 'measure'
            ? await measureFinding(trx, fr, node)
            : node.kind === 'revert'
              ? await revertChange(trx, fr, node)
              : await sweepPatrol(trx, fr, node, result)
        if ('error' in done) {
          await ended('failed', done.data)
          return endFlowRun(trx, fr, 'parked', `node ${id}: ${done.error}`)
        }
        passed = done
        break
      }
      case 'approval': {
        // Open until a person signals (flows/service.ts signalFlowRun) or the tick passes its deadline (wake_at).
        const prompt = node.prompt === undefined ? null : render(node.prompt, fr.input, result.data)
        await trx
          .insertInto('flow_node_runs')
          .values({
            ...row,
            wake_at: sql<Date>`now() + make_interval(secs => ${node.deadline_s})`,
            data: JSON.stringify({ prompt }),
          })
          .execute()
        return
      }
      case 'map': {
        const opened = await openMap(trx, fr, node, row)
        if ('error' in opened) {
          await ended('failed', { error: opened.error })
          return endFlowRun(trx, fr, 'parked', `node ${id}: ${opened.error}`)
        }
        return
      }
      case 'action': {
        // Called by the tick outside any transaction (callDueActions): due now, `state` due until it is called.
        const args = Object.fromEntries(
          Object.entries(node.with ?? {}).map(([name, text]) => [name, render(text, fr.input, result.data)]),
        )
        await trx
          .insertInto('flow_node_runs')
          .values({
            ...row,
            wake_at: sql<Date>`now()`,
            data: JSON.stringify({ action: node.action, args, state: 'due' }),
          })
          .execute()
        await notifyScheduler(trx, fr.tenant_id)
        return
      }
      case 'enqueue': {
        let job: string
        try {
          job = await createJob(trx, fr, jobOf(fr, node))
        } catch (err) {
          if (!(err instanceof DevRoundsError)) throw err
          await ended('failed', { error: err.code })
          return endFlowRun(trx, fr, 'parked', `node ${id}: ${explain(err.code, err.data).text}`)
        }
        // Ended at once, so the job's end (settleFlowJob reads open node runs only) never moves the run.
        const done = await trx
          .insertInto('flow_node_runs')
          .values({ ...row, job_id: job, outcome: 'done', data: JSON.stringify({ job }), ended_at: sql<Date>`now()` })
          .returning('id')
          .executeTakeFirstOrThrow()
        prev = done.id
        result = { outcome: 'done', data: { job } }
        const target = edge(node, 'done')
        if (target === undefined) return endFlowRun(trx, fr, 'parked', `node ${id} has no edge for outcome done`)
        id = target
        continue
      }
    }
    prev = await ended(passed.label, passed.data)
    result = { outcome: passed.label, data: passed.data }
    const target = edge(node, passed.label)
    if (target === undefined) {
      return endFlowRun(trx, fr, 'parked', `node ${id} has no edge for outcome ${passed.label}`)
    }
    id = target
  }
  return endFlowRun(trx, fr, 'parked', `the flow passed ${MAX_STEPS} nodes without waiting`)
}

// What a map node run holds in its data while open: the child flow, every child's input (rendered once, at entry, so
// a child started later gets what the run had then), and the children that could not start, by index.
type MapData = { flow: string; inputs: Record<string, string>[]; failed?: Record<string, string> }

// The columns proceed() fills for every node run it makes.
type NodeRunRow = {
  tenant_id: string
  flow_run_id: string
  node: string
  kind: FlowNodeKind
  visit: number
  seq: number
  rerun: number
  prev_id: string | null
  parent_id: string | null
  branch: string | null
}

/**
 * Enters map node `node` (cx-env's map): its items rendered from the run's input, each child's input from the node's
 * templates, every child checked as a start of `node.flow` before any exists (a list that cannot all start parks the
 * run at the map, nothing started). The node run stays open with its deadline as wake_at, and the first children
 * start now (pollMap). Error text when the items or a child's input are refused.
 */
async function openMap(trx: Trx, fr: FlowRunRow, node: MapNode, row: NodeRunRow): Promise<{ error?: string }> {
  const listed = mapItems(node.items, fr.input)
  if ('error' in listed) return listed
  const inputs = listed.items.map((item, index) => childInput(node.input, fr.input, item, index))
  for (const [index, input] of inputs.entries()) {
    try {
      await startableFlow(trx, fr.project_id, node.flow, input)
    } catch (err) {
      if (!(err instanceof DevRoundsError)) throw err
      return { error: `item ${index}: ${explain(err.code, err.data).text}` }
    }
  }
  const data: MapData = { flow: node.flow, inputs }
  const open = await trx
    .insertInto('flow_node_runs')
    .values({
      ...row,
      wake_at: sql<Date>`now() + make_interval(secs => ${node.deadline_s})`,
      data: JSON.stringify(data),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await pollMap(trx, fr, { id: open.id, node: row.node, data })
  return {}
}

/**
 * Moves open map node run `nodeRun` of running flow run `fr` (locked): starts the children not started yet, in item
 * order, while fewer than `concurrency` run; a child that cannot start (its flow changed since the map opened, a
 * dedup key a live run holds) is recorded as failed instead of stopping the others. Once every child ended (or
 * failed to start) the map leaves with `done` when all are done, else `red` (cx-env's outcomes), data `{ children }`.
 * Each child runs as the parent's creator, for the parent's task, source key `map:<node run>:<index>`.
 */
async function pollMap(trx: Trx, fr: FlowRunRow, nodeRun: { id: string; node: string; data: unknown }): Promise<void> {
  const node = fr.document.nodes[nodeRun.node] as MapNode
  const data = nodeRun.data as MapData
  const failed = { ...(data.failed ?? {}) }
  const children = () =>
    trx
      .selectFrom('flow_runs')
      .select(['id', 'map_index', 'state'])
      .where('parent_node_run_id', '=', nodeRun.id)
      .orderBy('map_index')
      .execute()
  const before = await children()
  const started = new Set(before.map((c) => c.map_index))
  let running = before.filter((c) => c.state === 'running').length
  for (let index = 0; index < data.inputs.length && running < node.concurrency; index++) {
    if (started.has(index) || Object.hasOwn(failed, index)) continue
    await sql`savepoint flow_map_child`.execute(trx)
    try {
      const child = await startFlowRunIn(
        trx,
        fr.tenant_id,
        fr.created_by,
        fr.project_id,
        data.flow,
        { task: fr.task_key, input: data.inputs[index], sourceKey: `map:${nodeRun.id}:${index}` },
        undefined,
        { nodeRunId: nodeRun.id, index },
      )
      await sql`release savepoint flow_map_child`.execute(trx)
      const state = await trx.selectFrom('flow_runs').select('state').where('id', '=', child).executeTakeFirstOrThrow()
      if (state.state === 'running') running++
    } catch (err) {
      if (!(err instanceof DevRoundsError)) throw err
      await sql`rollback to savepoint flow_map_child`.execute(trx)
      failed[index] = explain(err.code, err.data).text
    }
  }
  const after = await children()
  const ended = after.filter((c) => c.state !== 'running')
  if (ended.length + Object.keys(failed).length < data.inputs.length) {
    if (Object.keys(failed).length > Object.keys(data.failed ?? {}).length) {
      await trx
        .updateTable('flow_node_runs')
        .set({ data: JSON.stringify({ ...data, failed }) })
        .where('id', '=', nodeRun.id)
        .execute()
    }
    return
  }
  const result = mapChildren(after, failed)
  const label = result.every((c) => c.state === 'done') ? 'done' : 'red'
  return leave(trx, fr, nodeRun, label, { flow: data.flow, children: result })
}

// The children of a map as its node run's data keeps them when it leaves, in item order.
function mapChildren(
  runs: { id: string; map_index: number | null; state: FlowRunState }[],
  failed: Record<string, string>,
): { index: number; run: string | null; state: string; error?: string }[] {
  const out: { index: number; run: string | null; state: string; error?: string }[] = runs.map((c) => ({
    index: c.map_index as number,
    run: c.id,
    state: c.state,
  }))
  for (const [index, error] of Object.entries(failed))
    out.push({ index: Number(index), run: null, state: 'failed', error })
  return out.sort((a, b) => a.index - b.index)
}

/**
 * Polls every open map node run (due_flow_maps, 0073), each flow run in its own transaction locked with skip locked
 * as the waits are: starts children as others end and leaves the maps whose children all ended. The scheduler runs it
 * in every tick; a child's end wakes the scheduler (endFlowRun), so a map moves within a tick of its child. Returns
 * how many runs it looked at.
 */
export async function pollMaps(db: Kysely<Database>, log: SchedulerLog): Promise<number> {
  const { rows } = await sql<{ tenant_id: string; flow_run_id: string }>`
    select distinct tenant_id, flow_run_id from due_flow_maps()`.execute(db)
  for (const row of rows) {
    try {
      await withTenant(db, row.tenant_id, async (trx) => {
        const fr = await lockFlowRun(trx, row.flow_run_id, { skipLocked: true })
        if (fr?.state !== 'running') return
        const maps = await trx
          .selectFrom('flow_node_runs')
          .select(['id', 'node', 'data'])
          .where('flow_run_id', '=', fr.id)
          .where('kind', '=', 'map')
          .where('ended_at', 'is', null)
          .orderBy('seq')
          .execute()
        for (const map of maps) {
          if (fr.state !== 'running') break
          const still = await trx
            .selectFrom('flow_node_runs')
            .select('ended_at')
            .where('id', '=', map.id)
            .executeTakeFirstOrThrow()
          if (still.ended_at === null) await pollMap(trx, fr, map)
        }
      })
    } catch (err) {
      log.error({ err, flowRun: row.flow_run_id }, 'flow map poll failed')
    }
  }
  return rows.length
}

// Runs each branch of open join or race node run `parent` from its first node, in label order. A race won while
// opening (a branch that comes back at once) opens no more, nor does a branch that ends the run.
async function openBranches(trx: Trx, fr: FlowRunRow, parent: Parent, node: BlockNode, entry: Last): Promise<void> {
  for (const [branch, first] of Object.entries(node.branches).sort(([a], [b]) => (a < b ? -1 : 1))) {
    await proceed(trx, fr, first, entry, { prev: parent.id, parent, branch })
    if (fr.state !== 'running') return
    const block = await trx
      .selectFrom('flow_node_runs')
      .select('ended_at')
      .where('id', '=', parent.id)
      .executeTakeFirstOrThrow()
    if (block.ended_at !== null) return
  }
}

// Branch `branch` of open join or race node run `parent` came back with `result`. A race leaves with the branch's
// label at the first, cancelling the branches still out; a join records the branch's label in its data and leaves
// with done once every branch came back.
async function arrive(trx: Trx, fr: FlowRunRow, parent: Parent, branch: string, result: Last): Promise<void> {
  const node = fr.document.nodes[parent.node] as BlockNode
  if (node.kind === 'race') {
    await cancelOpenNodes(trx, fr, { parent: parent.id, stop: true })
    return leave(trx, fr, parent, branch, { ...result.data, outcome: result.outcome })
  }
  const block = await trx
    .selectFrom('flow_node_runs')
    .select('data')
    .where('id', '=', parent.id)
    .executeTakeFirstOrThrow()
  const arrived = { ...(block.data as Record<string, unknown>), [branch]: result.outcome }
  if (Object.keys(node.branches).every((label) => Object.hasOwn(arrived, label))) {
    return leave(trx, fr, parent, 'done', arrived)
  }
  await trx
    .updateTable('flow_node_runs')
    .set({ data: JSON.stringify(arrived) })
    .where('id', '=', parent.id)
    .execute()
}

// Ends open node run `nodeRun` with `outcome` and `data`, and follows its edge, in the branch the node run is in.
export async function leave(
  trx: Trx,
  fr: FlowRunRow,
  nodeRun: { id: string; node: string },
  outcome: string,
  data: Record<string, unknown>,
): Promise<void> {
  const left = await trx
    .updateTable('flow_node_runs')
    .set({ outcome, data: JSON.stringify(data), ended_at: sql<Date>`now()` })
    .where('id', '=', nodeRun.id)
    .returning(['parent_id', 'branch'])
    .executeTakeFirstOrThrow()
  const target = edge(fr.document.nodes[nodeRun.node], outcome)
  if (target === undefined) {
    return endFlowRun(trx, fr, 'parked', `node ${nodeRun.node} has no edge for outcome ${outcome}`)
  }
  const parent =
    left.parent_id === null
      ? null
      : await trx
          .selectFrom('flow_node_runs')
          .select(['id', 'node'])
          .where('id', '=', left.parent_id)
          .executeTakeFirstOrThrow()
  return proceed(trx, fr, target, { outcome, data }, { prev: nodeRun.id, parent, branch: left.branch })
}

/**
 * Moves the flow run whose open job node waits on job `jobId`, which just ended in `state`, in the transaction of
 * that end (jobs/outcome.ts endJob). The node leaves with done (finished), failed or stopped and the job's last run
 * as data. A job of no flow, or of a run no longer running (cancelled), changes nothing.
 */
export async function settleFlowJob(trx: Trx, jobId: string, state: JobState): Promise<void> {
  const open = await trx
    .selectFrom('flow_node_runs')
    .select('flow_run_id')
    .where('job_id', '=', jobId)
    .where('ended_at', 'is', null)
    .executeTakeFirst()
  if (!open) return
  const fr = await lockFlowRun(trx, open.flow_run_id)
  if (fr?.state !== 'running') return
  // Read again under the lock: a cancel (or a race another branch won) that committed first closed it.
  const nodeRun = await trx
    .selectFrom('flow_node_runs')
    .select(['id', 'node', 'kind', 'data'])
    .where('job_id', '=', jobId)
    .where('ended_at', 'is', null)
    .executeTakeFirst()
  if (!nodeRun) return
  const last = await trx
    .selectFrom('runs')
    .innerJoin('job_types', 'job_types.id', 'runs.job_type_id')
    .select(['runs.id', 'runs.exit_code', 'runs.failure_class', 'runs.machine_id', 'job_types.agent'])
    .where('runs.job_id', '=', jobId)
    .orderBy('runs.attempt', 'desc')
    .limit(1)
    .executeTakeFirstOrThrow()
  // Only a reported result is the run's own word on its outcome; a text or json one is an answer, not a label.
  const reported =
    (last.agent as AgentDef | null)?.result.kind === 'reported'
      ? await trx.selectFrom('run_results').select(['label', 'data']).where('run_id', '=', last.id).executeTakeFirst()
      : undefined
  const fields = {
    run: last.id,
    exit_code: last.exit_code === null ? null : Number(last.exit_code),
    failure_class: last.failure_class,
  }
  if (nodeRun.kind === 'cleanup') {
    // The job type removed the checkout only when it finished; a guard that refused fails it and the row stays.
    const picked = nodeRun.data as { checkout: string }
    if (state === 'finished') {
      await trx
        .updateTable('checkouts')
        .set({ state: 'removed', updated_at: sql<Date>`now()` })
        .where('id', '=', picked.checkout)
        .execute()
    }
    return leave(trx, fr, nodeRun, state === 'finished' ? 'done' : state, { ...picked, ...fields })
  }
  if (nodeRun.kind === 'code') {
    // The value its function returned (out/result.json), also on an output_invalid failure, for the person to see.
    const value = await trx.selectFrom('run_results').select('data').where('run_id', '=', last.id).executeTakeFirst()
    const result = value === undefined ? {} : { result: value.data }
    return leave(trx, fr, nodeRun, state === 'finished' ? 'done' : state, { ...fields, ...result })
  }
  if (!reported) return leave(trx, fr, nodeRun, state === 'finished' ? 'done' : state, fields)
  const data = reported.data as Record<string, unknown>
  await recordCheckout(trx, fr, last, data)
  // A person who stopped the run decided its outcome, whatever it reported before.
  const label = state === 'stopped' ? 'stopped' : reported.label
  await leave(trx, fr, nodeRun, label, { ...data, ...fields, result: reported.label })
}

// The checkout a run reported (data `worktree` and `branch`, as /work's handoff does; P4 design §2.G 37), recorded
// for the flow run's task on the run's machine. A path reported again (a second /work of the card) moves to this task
// and run; a removed one is history and gets a new row.
async function recordCheckout(
  trx: Trx,
  fr: FlowRunRow,
  run: { id: string; machine_id: string | null },
  data: Record<string, unknown>,
): Promise<void> {
  const { worktree: path, branch } = data
  if (typeof path !== 'string' || typeof branch !== 'string') return
  if (path.length < 1 || path.length > 1000 || branch.length < 1 || branch.length > 300) return
  const values = { task_id: fr.task_id, machine_id: run.machine_id, run_id: run.id, branch }
  await trx
    .insertInto('checkouts')
    .values({ tenant_id: fr.tenant_id, project_id: fr.project_id, path, ...values })
    .onConflict((oc) =>
      oc
        .columns(['project_id', 'path_key'])
        .where('state', '<>', 'removed')
        .doUpdateSet({ ...values, path, state: 'live', updated_at: sql<Date>`now()` }),
    )
    .execute()
}

// Whether a trigger fire of the run's flow and source key is pending and due at `now` (a wait with wake_on_fire).
async function fireDue(trx: Trx, fr: FlowRunRow, now: Date): Promise<boolean> {
  if (fr.source_key === null) return false
  const fire = await trx
    .selectFrom('trigger_fires as f')
    .innerJoin('triggers as t', 't.id', 'f.trigger_id')
    .select('f.id')
    .where('t.project_id', '=', fr.project_id)
    .where('t.flow_key', '=', fr.flow_key)
    .where('f.subject', '=', fr.source_key)
    .where('f.outcome', '=', 'pending')
    .where('f.due_at', '<=', now)
    .executeTakeFirst()
  return fire !== undefined
}

// How long a called action may take before the tick reads it as lost (a crash between the call and its result).
const ACTION_LEASE_S = 600

// An action node run the tick marked `calling`: called after that commits, outside any transaction.
type DueAction = { tenantId: string; flowRunId: string; nodeRunId: string; node: string }

/**
 * Wakes every node run due at `now`, each flow run in its own transaction, and returns how many runs moved: a wait
 * leaves with `done` past its time, or `fired` (wake_on_fire) when a trigger fire of its run's flow and source key is
 * due; an approval or a map past its deadline leaves with `timeout` (a map stops its children first); an action due
 * is marked `calling` and called after the commit (callDueAction), and one found `calling` again past its lease parks
 * the run, as the call may or may not have happened. The scheduler runs it in every tick, so a wait ends within a poll
 * of either. The rows come from due_flow_waits (0029, 0046) across tenants; each run is locked with skip locked and
 * checked again inside its tenant, so two ticks at once (or a tick of another serve) wake a node once. Node runs of
 * one run due together leave oldest first; one that an earlier one closed (a race it lost), or any after the run
 * ended, is skipped.
 */
export async function wakeDueFlowWaits(
  db: Kysely<Database>,
  now: Date,
  log: SchedulerLog,
  vault: Vault = new Vault(null),
): Promise<number> {
  const { rows } = await sql<{ tenant_id: string; flow_run_id: string }>`
    select distinct tenant_id, flow_run_id from due_flow_waits(${now})`.execute(db)
  let woken = 0
  const calls: DueAction[] = []
  for (const row of rows) {
    try {
      const moved = await withTenant(db, row.tenant_id, async (trx) => {
        const fr = await lockFlowRun(trx, row.flow_run_id, { skipLocked: true })
        if (fr?.state !== 'running') return false
        const due = await trx
          .selectFrom('flow_node_runs')
          .select(['id', 'node', 'kind', 'data', 'wake_at', 'wakes_on_fire'])
          .where('flow_run_id', '=', fr.id)
          .where('ended_at', 'is', null)
          .where('wake_at', 'is not', null)
          .orderBy('seq')
          .execute()
        // Read once: a wait leaving does not consume the fire (it stays pending until the run ends).
        const fired = due.some((n) => n.wakes_on_fire) && (await fireDue(trx, fr, now))
        let any = false
        for (const nodeRun of due) {
          if (fr.state !== 'running') break
          const past = new Date(nodeRun.wake_at as Date) <= now
          if (!past && !(nodeRun.wakes_on_fire && fired)) continue
          const still = await trx
            .selectFrom('flow_node_runs')
            .select('ended_at')
            .where('id', '=', nodeRun.id)
            .executeTakeFirstOrThrow()
          if (still.ended_at !== null) continue
          const data = nodeRun.data as Record<string, unknown>
          any = true
          if (nodeRun.kind === 'approval') {
            await leave(trx, fr, nodeRun, 'timeout', { ...data, signal: null })
          } else if (nodeRun.kind === 'map') {
            await cancelMapChildren(trx, fr, nodeRun.id, `map ${nodeRun.node} of run ${fr.id} passed its deadline`)
            const children = await trx
              .selectFrom('flow_runs')
              .select(['id', 'map_index', 'state'])
              .where('parent_node_run_id', '=', nodeRun.id)
              .execute()
            const map = data as MapData
            await leave(trx, fr, nodeRun, 'timeout', {
              flow: map.flow,
              children: mapChildren(children, map.failed ?? {}),
            })
          } else if (nodeRun.kind === 'action' && data.state === 'due') {
            await trx
              .updateTable('flow_node_runs')
              .set({
                data: JSON.stringify({ ...data, state: 'calling' }),
                wake_at: sql<Date>`now() + make_interval(secs => ${ACTION_LEASE_S})`,
              })
              .where('id', '=', nodeRun.id)
              .execute()
            calls.push({ tenantId: fr.tenant_id, flowRunId: fr.id, nodeRunId: nodeRun.id, node: nodeRun.node })
          } else if (nodeRun.kind === 'action') {
            await failAction(trx, fr, nodeRun.id, 'its call never answered (the control plane stopped during it?)')
          } else {
            await leave(trx, fr, nodeRun, past ? 'done' : 'fired', {})
          }
        }
        return any
      })
      if (moved) woken++
    } catch (err) {
      // The database, usually; the wait is still due, so the next tick tries again.
      log.error({ err, flowRun: row.flow_run_id }, 'flow wait wake failed')
    }
  }
  for (const call of calls) {
    try {
      await callDueAction(db, vault, call)
    } catch (err) {
      // The result's transaction failed; the node stays `calling` and parks its run when the lease runs out.
      log.error({ err, flowRun: call.flowRunId }, 'flow action failed')
    }
  }
  return woken
}

// Ends action node run `nodeRunId` failed with `error` and parks its run: a person reads why and reruns it.
async function failAction(trx: Trx, fr: FlowRunRow, nodeRunId: string, error: string): Promise<void> {
  const nodeRun = await trx
    .updateTable('flow_node_runs')
    .set({
      outcome: 'failed',
      ended_at: sql<Date>`now()`,
      data: sql<string>`data || ${JSON.stringify({ state: 'failed', error })}::jsonb`,
    })
    .where('id', '=', nodeRunId)
    .returning('node')
    .executeTakeFirstOrThrow()
  await endFlowRun(trx, fr, 'parked', `node ${nodeRun.node}: ${error}`)
}

/**
 * Calls the hub tool of action node run `call` (marked `calling` by the tick that committed), as the run's creator for
 * the run's task, then records the answer in a transaction of its own: the node leaves with `done` and the tool's
 * answer as data, or the run parks with the error. Only a read or write-internal tool is called, with exactly its own
 * family and that one tool allowed (a flow never publishes outside on its own). A run that moved meanwhile (a cancel)
 * keeps what it is: the answer is dropped.
 */
async function callDueAction(db: Kysely<Database>, vault: Vault, call: DueAction): Promise<void> {
  const info = await withTenant(db, call.tenantId, (trx) =>
    trx
      .selectFrom('flow_node_runs as n')
      .innerJoin('flow_runs as r', 'r.id', 'n.flow_run_id')
      .select(['n.data', 'r.created_by', 'r.project_id', 'r.task_id'])
      .where('n.id', '=', call.nodeRunId)
      .executeTakeFirstOrThrow(),
  )
  const data = info.data as { action: string; args: Record<string, string> }
  let answer: { result: unknown } | { error: string }
  try {
    const found = findHubTool(data.action)
    if (found === undefined) return fail('DR201', { kind: 'hub tool', key: data.action })
    if (found.tool.risk === 'publish-external') {
      fail('DR455', { tool: data.action, reason: 'a flow never calls a publish-external tool' })
    }
    const caller: HubCaller = {
      tenantId: call.tenantId,
      runId: null,
      projectId: info.project_id,
      taskId: info.task_id,
      memberId: info.created_by,
      machineId: null,
      scope: { families: [familyOf(data.action)], maxRisk: 'write-internal', allowPublish: [data.action] },
    }
    // Templates render to text; a tool's number or boolean argument is converted from it as its schema says.
    const args = Value.Convert(found.tool.input, data.args) as Record<string, unknown>
    answer = { result: await callTool(db, vault, caller, data.action, args) }
  } catch (err) {
    if (!(err instanceof DevRoundsError)) throw err
    answer = { error: explain(err.code, err.data).text }
  }
  await withTenant(db, call.tenantId, async (trx) => {
    const fr = await lockFlowRun(trx, call.flowRunId)
    if (fr?.state !== 'running') return
    const open = await trx
      .selectFrom('flow_node_runs')
      .select(['id', 'node', 'data'])
      .where('id', '=', call.nodeRunId)
      .where('ended_at', 'is', null)
      .executeTakeFirst()
    if (!open || (open.data as { state?: string }).state !== 'calling') return
    if ('error' in answer) return failAction(trx, fr, open.id, answer.error)
    const result = answer.result
    const fields = result !== null && typeof result === 'object' && !Array.isArray(result) ? result : { result }
    await leave(trx, fr, open, 'done', { ...(fields as Record<string, unknown>), action: data.action })
  })
}
