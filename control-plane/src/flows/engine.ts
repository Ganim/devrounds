import { type Kysely, sql } from 'kysely'
import type { Database, FlowRunState, JobState } from '../db/schema.ts'
import type { AgentDef } from '../engines/agent-runtime/contract.ts'
import { pullFields, pullSubject, safeInput } from '../engines/webhooks/fields.ts'
import { DevRoundsError, explain } from '../errors/error.ts'
import { resolver } from '../jobs/enqueue.ts'
import type { Trx } from '../planning/resolve.ts'
import { notifyScheduler } from '../scheduler/notify.ts'
import type { SchedulerLog } from '../scheduler/scheduler.ts'
import { withTenant } from '../tenancy/scope.ts'
import {
  type BlockNode,
  branchLabel,
  type CleanupNode,
  type FlowDocument,
  type FlowNode,
  type JobNode,
  type PullRequestNode,
  render,
  type TaskFields,
} from './document.ts'
import { startFlowRunIn } from './service.ts'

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
  // Read again at each lock, so a template reads the task as it is now (a renamed title, a link added later).
  task: TaskFields
  document: FlowDocument
  // How many times a person reran it (flows/service.ts rerunFlowRun); each node run carries the rerun that made it.
  reruns: number
}

export type Last = { outcome: string | null; data: Record<string, unknown> }

// The open join or race node run a branch belongs to.
type Parent = { id: string; node: string }

// Where a node is entered from: the node run whose outcome led to it (null for the start). Kept on the new node run
// as prev_id, so a rerun finds what a node was entered with. `parent` and `branch` place it inside a branch.
export type At = { prev: string | null; parent?: Parent | null; branch?: string | null }

/**
 * What a template reads of task `taskId`: key, title and, per link kind, the lowest ref (a start refuses a task with
 * two links of a kind its flow reads, so that one is the only one unless a link was added since).
 */
export async function taskFields(
  trx: Trx,
  taskId: string,
): Promise<{ task: TaskFields; counts: Record<string, number> }> {
  const task = await trx.selectFrom('tasks').select(['key', 'title']).where('id', '=', taskId).executeTakeFirstOrThrow()
  const links = await trx
    .selectFrom('links')
    .select(['kind', 'ref'])
    .where('task_id', '=', taskId)
    .orderBy('kind')
    .orderBy('ref')
    .execute()
  const refs: Record<string, string> = {}
  const counts: Record<string, number> = {}
  for (const link of links) {
    refs[link.kind] ??= link.ref
    counts[link.kind] = (counts[link.kind] ?? 0) + 1
  }
  return { task: { key: task.key, title: task.title, links: refs }, counts }
}

/** The flow run `id` locked for no key update, with its document and task; undefined when there is none. */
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
    ])
    .where('id', '=', id)
    .forNoKeyUpdate()
  if (opts.skipLocked) query = query.skipLocked()
  const row = await query.executeTakeFirst()
  if (!row) return undefined
  const flow = await trx.selectFrom('flows').select('document').where('id', '=', row.flow_id).executeTakeFirstOrThrow()
  const { task } = await taskFields(trx, row.task_id)
  return {
    ...row,
    input: row.input as Record<string, string>,
    document: flow.document as FlowDocument,
    task_key: task.key,
    task,
  } satisfies FlowRunRow
}

/** Writes a plan event of the run's task. */
export async function flowEvent(
  trx: Trx,
  fr: Pick<FlowRunRow, 'tenant_id' | 'project_id' | 'task_id'>,
  actorId: string,
  kind: 'flow_run_start' | 'flow_run_end' | 'flow_run_resume' | 'flow_run_rerun',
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
 * Ends running flow run `fr` in `state` with `reason`, and records it on the task. Branches still out (a branch that
 * parked the run while others ran) are cancelled, their jobs stopped.
 */
export async function endFlowRun(
  trx: Trx,
  fr: FlowRunRow,
  state: Exclude<FlowRunState, 'running'>,
  reason: string | null,
  actorId = fr.created_by,
): Promise<void> {
  await cancelOpenNodes(trx, fr, { stop: true })
  await trx
    .updateTable('flow_runs')
    .set({ state, reason, ended_at: sql<Date>`now()` })
    .where('id', '=', fr.id)
    .execute()
  fr.state = state
  await flowEvent(trx, fr, actorId, 'flow_run_end', { flow: fr.flow_key, run: fr.id, state }, reason)
  // A trigger fire of this flow and source key may be pending on this run (due_trigger_fires); the tick starts it.
  if (fr.source_key !== null) await notifyScheduler(trx, fr.tenant_id)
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

type JobSpec = Omit<Parameters<ReturnType<typeof resolver>>[0], 'taskKey'>

// The job a job node queues, its templates filled from the run's input.
function jobOf(fr: FlowRunRow, node: JobNode): JobSpec {
  const fill = (values: Record<string, string> | undefined) =>
    values && Object.fromEntries(Object.entries(values).map(([k, v]) => [k, render(v, fr)]))
  return {
    jobTypeKey: node.job_type,
    cwd: render(node.cwd, fr),
    args: node.args?.map((arg) => render(arg, fr)),
    env: fill(node.env),
    input: fill(node.input),
    queueKey: node.queue,
    machineName: node.machine,
  }
}

// Queues `spec` (and its first run) as a job of the run's task, as `run start` would.
async function createJob(trx: Trx, fr: FlowRunRow, spec: JobSpec): Promise<string> {
  const values = await resolver(trx, fr.project_id)({ ...spec, taskKey: fr.task_key })
  const base = { tenant_id: fr.tenant_id, project_id: fr.project_id }
  const job = await trx
    .insertInto('jobs')
    .values({ ...base, created_by: fr.created_by, ...values })
    .returning('id')
    .executeTakeFirstOrThrow()
  await trx
    .insertInto('runs')
    .values({ ...base, job_id: job.id, job_type_id: values.job_type_id })
    .execute()
  await notifyScheduler(trx, fr.tenant_id)
  return job.id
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
  const repo = render(node.repo, fr, last)
  const numberText = render(node.number, fr, last)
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
  if (node.branch !== undefined) query = query.where('c.branch', '=', render(node.branch, fr))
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
    cwd: render(node.cwd, fr),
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
        const reason = render(node.reason, fr)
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
async function leave(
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

/**
 * Wakes every wait node due at `now`, each flow run in its own transaction, and returns how many runs moved: a wait
 * leaves with `done` past its time, or `fired` (wake_on_fire) when a trigger fire of its run's flow and source key is
 * due. The scheduler runs it in every tick, so a wait ends within a poll of either. The rows come from due_flow_waits
 * (0029, 0046) across tenants; each run is locked with skip locked and checked again inside its tenant, so two ticks
 * at once (or a tick of another serve) wake a wait once. Waits of one run due together leave oldest first; one that
 * an earlier one closed (a race it lost), or any after the run ended, is skipped.
 */
export async function wakeDueFlowWaits(db: Kysely<Database>, now: Date, log: SchedulerLog): Promise<number> {
  const { rows } = await sql<{ tenant_id: string; flow_run_id: string }>`
    select distinct tenant_id, flow_run_id from due_flow_waits(${now})`.execute(db)
  let woken = 0
  for (const row of rows) {
    try {
      const moved = await withTenant(db, row.tenant_id, async (trx) => {
        const fr = await lockFlowRun(trx, row.flow_run_id, { skipLocked: true })
        if (fr?.state !== 'running') return false
        const due = await trx
          .selectFrom('flow_node_runs')
          .select(['id', 'node', 'wake_at', 'wakes_on_fire'])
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
          const label =
            new Date(nodeRun.wake_at as Date) <= now ? 'done' : nodeRun.wakes_on_fire && fired ? 'fired' : null
          if (label === null) continue
          const still = await trx
            .selectFrom('flow_node_runs')
            .select('ended_at')
            .where('id', '=', nodeRun.id)
            .executeTakeFirstOrThrow()
          if (still.ended_at !== null) continue
          await leave(trx, fr, nodeRun, label, {})
          any = true
        }
        return any
      })
      if (moved) woken++
    } catch (err) {
      // The database, usually; the wait is still due, so the next tick tries again.
      log.error({ err, flowRun: row.flow_run_id }, 'flow wait wake failed')
    }
  }
  return woken
}
