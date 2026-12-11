import { type Static, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { type ExpressionBuilder, sql } from 'kysely'
import { canonical } from '../conventions/file.ts'
import { before, type Cursor, decodeCursor, micros, paged } from '../db/keyset.ts'
import type { Database, FlowNodeKind, FlowRunState, FlowRunsTable, RunState } from '../db/schema.ts'
import { fail } from '../errors/error.ts'
import { findJobType, jobTypeDefs } from '../job-types/service.ts'
import { type Ctx, findProject, findTask, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { isUuid } from '../runs/view.ts'
import { validate } from '../validate.ts'
import type { Issue } from '../yaml-file.ts'
import { forbiddenImport } from './code-node.ts'
import {
  type AskSchema,
  askType,
  branchOwners,
  dedupKeyOf,
  type FlowDocument,
  findFlowIssue,
  flowSha,
  inputIssue,
  inputNames,
  taskSnapshot,
} from './document.ts'
import { cancelOpenNodes, edge, endFlowRun, entryOf, flowEvent, leave, lockFlowRun, proceed } from './engine.ts'
import { flowWarnings } from './warnings.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })

/** The body of `POST /flows/:flow/runs`. `sourceKey` defaults to the task's own (a finding's, e.g. `linear:FLOWS-1`). */
export const FlowRunInput = Type.Object(
  {
    task: Key,
    input: Type.Optional(
      Type.Record(Type.String({ pattern: '^[A-Za-z0-9_]{1,64}$' }), Type.String({ maxLength: 4096 }), {
        additionalProperties: false,
        maxProperties: 50,
      }),
    ),
    sourceKey: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
  },
  { additionalProperties: false },
)

export type FlowRunInput = Static<typeof FlowRunInput>

export type FlowView = {
  key: string
  version: number
  sha: string
  // False when the document equals the latest version's, which `flow set` then returns instead of a new version.
  created: boolean
  createdAt: Date
  document: FlowDocument
}

// What `flow set` and the editor's apply answer: the stored version and what a run of it would trip on (warnings.ts).
export type StoredFlow = FlowView & { warnings: Issue[] }

export type FlowSummary = { key: string; version: number; sha: string; createdAt: Date; running: number }

export type FlowNodeRunView = {
  node: string
  kind: FlowNodeKind
  visit: number
  // The rerun that made it (0 before any rerun).
  rerun: number
  // The label of the join or race branch it ran in; null outside any.
  branch: string | null
  // Null while the node waits.
  outcome: string | null
  data: Record<string, unknown>
  // A job node's job and its latest run.
  job: string | null
  run: { id: string; state: RunState } | null
  // The agent session of that job (sessions.job_id is unique): the board-task modal shows its conversation.
  session: string | null
  wakeAt: Date | null
  startedAt: Date
  endedAt: Date | null
}

export type FlowRunView = {
  id: string
  flow: string
  version: number
  task: string
  sourceKey: string | null
  state: FlowRunState
  reason: string | null
  input: Record<string, string>
  startedAt: Date
  endedAt: Date | null
  // A person's reruns of it so far.
  reruns: number
  // Oldest first (by when each began); open ones have no endedAt.
  nodes: FlowNodeRunView[]
  // Visits per node, for the graph.
  visits: Record<string, number>
}

export type FlowRunSummary = Omit<FlowRunView, 'nodes' | 'visits' | 'input'> & { node: string | null }

async function latestFlow(trx: Trx, projectId: string, key: string) {
  return trx
    .selectFrom('flows')
    .select(['id', 'key', 'version', 'document', 'document_sha', 'created_at'])
    .where('project_id', '=', projectId)
    .where('key', '=', key)
    .where('deleted_at', 'is', null)
    .orderBy('version', 'desc')
    .limit(1)
    .executeTakeFirst()
}

type FlowRow = NonNullable<Awaited<ReturnType<typeof latestFlow>>>

/**
 * One version of flow `key` to pin: by id, by version number, or the latest when `at` is omitted; undefined when there
 * is none. Schedules and patrols pin the id (0053).
 */
export async function flowPin(
  trx: Trx,
  projectId: string,
  key: string,
  at: { id?: string; version?: number } = {},
): Promise<{ id: string; version: number } | undefined> {
  let query = trx
    .selectFrom('flows')
    .select(['id', 'version'])
    .where('project_id', '=', projectId)
    .where('key', '=', key)
    .where('deleted_at', 'is', null)
  if (at.id !== undefined) query = query.where('id', '=', at.id)
  if (at.version !== undefined) query = query.where('version', '=', at.version)
  return query.orderBy('version', 'desc').limit(1).executeTakeFirst()
}

/** The latest version's document of flow `key`, or null when the project has none (triage reads its input names). */
export async function latestFlowDocument(trx: Trx, projectId: string, key: string): Promise<FlowDocument | null> {
  return ((await latestFlow(trx, projectId, key))?.document as FlowDocument | undefined) ?? null
}

const flowView = (row: FlowRow, created: boolean): FlowView => ({
  key: row.key,
  version: row.version,
  sha: row.document_sha,
  created,
  createdAt: row.created_at,
  document: row.document as FlowDocument,
})

/**
 * Stores `document` as the next version of its flow, or returns the latest version when the document is the same
 * (by sha, so key order does not matter). Puts of one flow are serialized by an advisory lock, so two at once make
 * one version; the unique (project, key, version) is the guarantee behind it. With `baseVersion` (the web editor's
 * apply and rollback, flows/editor.ts) the latest version must still be that one (null: no version yet), read under
 * the lock, or DR325: a change planned against an older version would silently undo whatever was saved since.
 */
export async function putFlow(
  ctx: Ctx,
  projectKey: string,
  document: unknown,
  o: { baseVersion?: number | null } = {},
): Promise<StoredFlow> {
  const issue = findFlowIssue(document)
  if (issue) fail('DR101', issue)
  const doc = document as FlowDocument
  for (const [id, node] of Object.entries(doc.nodes)) {
    const module = node.kind === 'code' ? forbiddenImport(node.source) : null
    if (module !== null) fail('DR108', { node: id, module })
  }
  const sha = flowSha(doc)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    await sql`select pg_advisory_xact_lock(hashtextextended(${`devrounds.flow:${project.id}:${doc.key}`}, 0))`.execute(
      trx,
    )
    const latest = await latestFlow(trx, project.id, doc.key)
    if (o.baseVersion !== undefined && (latest?.version ?? null) !== o.baseVersion) {
      fail('DR325', { flow: doc.key, base: o.baseVersion ?? 'none', latest: latest?.version ?? 'none' })
    }
    const warnings = flowWarnings(doc, await jobTypeDefs(trx, project.id))
    if (latest?.document_sha === sha) return { ...flowView(latest, false), warnings }
    if (ctx.actor.kind !== 'human')
      await requireHumanForRiskyCode(trx, doc, (latest?.document as FlowDocument | undefined) ?? null)
    await requireNoMapCycle(trx, project.id, doc)
    // Over every version, deleted ones included: a key set again after a delete goes on after its last version.
    const last = await trx
      .selectFrom('flows')
      .select(({ fn }) => fn.max('version').as('v'))
      .where('project_id', '=', project.id)
      .where('key', '=', doc.key)
      .executeTakeFirst()
    const row = await trx
      .insertInto('flows')
      .values({
        tenant_id: ctx.tenantId,
        project_id: project.id,
        key: doc.key,
        version: (last?.v ?? 0) + 1,
        document: JSON.stringify(doc),
        document_sha: sha,
        created_by: ctx.actor.id,
      })
      .returning(['id', 'key', 'version', 'document', 'document_sha', 'created_at'])
      .executeTakeFirstOrThrow()
    return { ...flowView(row, true), warnings }
  })
}

// A code node that holds secrets and may reach the network could send them anywhere, so only a human member saves
// one that is new or changed against the latest version (P7 design §2.C 15). An agent may still save the flow around
// it: an unchanged node was a human's decision already.
// A secret granted to a node is granted to its flow key and node id, not to its source (policy/grants.ts), and a
// node's returned value reaches whoever reads the flow run. So an agent also may not write the code of a node that
// lists secrets and already holds a grant: that would read the granted value without a human's grant to that code.
// The grant row is tenant-wide, so a flow of the same key in another project of the tenant counts too.
async function requireHumanForRiskyCode(trx: Trx, doc: FlowDocument, latest: FlowDocument | null): Promise<void> {
  for (const [id, node] of Object.entries(doc.nodes)) {
    if (node.kind !== 'code' || (node.secrets ?? []).length === 0) continue
    const before = latest?.nodes[id]
    if (before !== undefined && canonical(before) === canonical(node)) continue
    if (node.network === 'egress') {
      fail('DR453', { action: `save code node ${id}, which reads secrets and reaches the network` })
    }
    const granted = await trx
      .selectFrom('secret_grants')
      .select('id')
      .where('subject_kind', '=', 'flow_node')
      .where('flow_key', '=', doc.key)
      .where('node_id', '=', id)
      .executeTakeFirst()
    if (granted !== undefined) fail('DR453', { action: `change code node ${id}, which holds granted secrets` })
  }
}

/** Version `version` of flow `key` (the latest when omitted); DR201 when there is none. */
export function getFlow(ctx: TenantCtx, projectKey: string, key: string, version?: number): Promise<FlowView> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row =
      version === undefined
        ? await latestFlow(trx, project.id, key)
        : await trx
            .selectFrom('flows')
            .select(['id', 'key', 'version', 'document', 'document_sha', 'created_at'])
            .where('project_id', '=', project.id)
            .where('key', '=', key)
            .where('version', '=', version)
            .where('deleted_at', 'is', null)
            .executeTakeFirst()
    if (!row) fail('DR201', { kind: 'flow', key: version === undefined ? key : `${key}@${version}` })
    return flowView(row, false)
  })
}

/** The latest version of every flow of the project, by key, with its running runs. */
export function listFlows(ctx: TenantCtx, projectKey: string): Promise<FlowSummary[]> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await trx
      .selectFrom('flows as f')
      .select(['f.key', 'f.version', 'f.document_sha', 'f.created_at'])
      .select((eb) =>
        eb
          .selectFrom('flow_runs as r')
          .select((e) => e.fn.countAll<string>().as('n'))
          .whereRef('r.project_id', '=', 'f.project_id')
          .whereRef('r.flow_key', '=', 'f.key')
          .where('r.state', '=', 'running')
          .as('running'),
      )
      .where('f.project_id', '=', project.id)
      .where('f.deleted_at', 'is', null)
      .where(({ eb, selectFrom }) =>
        eb(
          'f.version',
          '=',
          selectFrom('flows as l')
            .select(({ fn }) => fn.max('l.version').as('v'))
            .whereRef('l.project_id', '=', 'f.project_id')
            .whereRef('l.key', '=', 'f.key'),
        ),
      )
      .orderBy('f.key')
      .execute()
    return rows.map((r) => ({
      key: r.key,
      version: r.version,
      sha: r.document_sha,
      createdAt: r.created_at,
      running: Number(r.running ?? 0),
    }))
  })
}

// DR314 while a run of `flowKey` with `sourceKey`, or with dedup key `dedupKey` (the flow's `dedup`, 0073), is
// running. Every path that makes such a run running (a start, a resume, a rerun) takes these locks before reading the
// holder, so two at once see each other; flow_runs_live_source (0029) and flow_runs_live_dedup (0073) are the
// guarantee behind them. A run without either key is never refused.
async function requireFree(
  trx: Trx,
  projectId: string,
  flowKey: string,
  sourceKey: string | null,
  dedupKey: string | null = null,
) {
  for (const [column, key] of [
    ['source_key', sourceKey],
    ['dedup_key', dedupKey],
  ] as const) {
    if (key === null) continue
    const lock = `devrounds.flow-run:${column}:${projectId}:${flowKey}:${key}`
    await sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`.execute(trx)
    const holder = await trx
      .selectFrom('flow_runs')
      .select('id')
      .where('project_id', '=', projectId)
      .where('flow_key', '=', flowKey)
      .where(column, '=', key)
      .where('state', '=', 'running')
      .executeTakeFirst()
    if (holder) fail('DR314', { flow: flowKey, source: key, run: holder.id })
  }
}

// DR101 when a map node of `doc` starts, through the latest versions of the flows its maps name, a run of `doc`
// itself: each map would start the next, without end. Read at `flow set`; a flow set later closing the loop is
// checked then.
async function requireNoMapCycle(trx: Trx, projectId: string, doc: FlowDocument): Promise<void> {
  const seen = new Set<string>()
  const walk = async (from: FlowDocument, path: string[]): Promise<void> => {
    for (const node of Object.values(from.nodes)) {
      if (node.kind !== 'map') continue
      if (node.flow === doc.key) {
        fail('DR101', { path: '/nodes', reason: `map ${[...path, node.flow].join(' → ')} starts ${doc.key} again` })
      }
      if (seen.has(node.flow)) continue
      seen.add(node.flow)
      const next = await latestFlow(trx, projectId, node.flow)
      if (next) await walk(next.document as FlowDocument, [...path, node.flow])
    }
  }
  await walk(doc, [doc.key])
}

/**
 * Starts the latest version of flow `flowKey` for task `i.task` and moves it until its first wait. Every input name
 * the document's templates use must be set (DR101), and every job type it runs must exist (DR201), so a typo fails
 * here rather than parking the run later. One run per (flow, source key) is running at a time: a start while another
 * runs answers DR314 naming it. Starts of one key are serialized by an advisory lock taken before the holder is read;
 * flow_runs_live_source (0029) is the guarantee behind it. The start is a plan event of the task.
 */
export async function startFlowRun(
  ctx: Ctx,
  projectKey: string,
  flowKey: string,
  i: FlowRunInput,
): Promise<FlowRunView> {
  validate(FlowRunInput, i)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const id = await startFlowRunIn(trx, ctx.tenantId, ctx.actor.id, project.id, flowKey, i)
    return loadFlowRunView(trx, project.id, id)
  })
}

/** The map node run a child run belongs to and its item's index (flow_runs.parent_node_run_id, map_index; 0073). */
export type MapParent = { nodeRunId: string; index: number }

/**
 * The latest version of flow `flowKey` when a run of it may start with `input`: every input name its templates use is
 * set and the input passes its `input` schema (DR101 at `/input/<name>`), and every job type it runs exists (DR201).
 * A map checks each child through this before it starts any (flows/engine.ts openMap).
 */
export async function startableFlow(trx: Trx, projectId: string, flowKey: string, input: Record<string, string>) {
  const flow = (await latestFlow(trx, projectId, flowKey)) ?? fail('DR201', { kind: 'flow', key: flowKey })
  const doc = flow.document as FlowDocument
  for (const [name, path] of inputNames(doc)) {
    if (!(name in input)) fail('DR101', { path: `/input/${name}`, reason: `is required by ${path}` })
  }
  const issue = inputIssue(doc.input, input)
  if (issue) fail('DR101', issue)
  for (const node of Object.values(doc.nodes)) {
    if ('job_type' in node) await findJobType(trx, projectId, node.job_type)
  }
  return flow
}

/**
 * startFlowRun inside `trx`, for a project already resolved, as member `actorId`; returns the run's id. A flow run's
 * pull_request node starts its flow through this, in the transaction that moves the run, and a map node its children
 * (`parent`). A run whose flow declares `dedup` holds its rendered key while running: another start with the same key
 * answers DR314, as the source key does.
 */
export async function startFlowRunIn(
  trx: Trx,
  tenantId: string,
  actorId: string,
  projectId: string,
  flowKey: string,
  i: FlowRunInput,
  pinnedFlowId?: string,
  parent?: MapParent,
): Promise<string> {
  const input = i.input ?? {}
  const flow = await startableFlow(trx, projectId, flowKey, input)
  // A start someone confirmed (a schedule, an armed patrol) runs only the version they confirmed: a later `flow set`
  // must be confirmed again before it runs as them.
  if (pinnedFlowId !== undefined && flow.id !== pinnedFlowId) {
    const pinned = await flowPin(trx, projectId, flowKey, { id: pinnedFlowId })
    fail('DR330', { flow: flowKey, pinned: pinned?.version ?? '?', latest: flow.version })
  }
  const doc = flow.document as FlowDocument
  const task = await findTask(trx, projectId, i.task)
  // Checked before any node runs: a flow built around an issue would otherwise run its jobs with an empty ref.
  const fields = await trx.selectFrom('tasks').select('title').where('id', '=', task.id).executeTakeFirstOrThrow()
  const links = await trx.selectFrom('links').select(['kind', 'ref']).where('task_id', '=', task.id).execute()
  if (doc.requires_link !== undefined && !links.some((l) => l.kind === doc.requires_link)) {
    fail('DR322', { flow: flowKey, task: task.key, kind: doc.requires_link })
  }
  const snapshot = taskSnapshot(doc, { key: task.key, title: fields.title, links })
  const sourceKey = i.sourceKey ?? task.source_key
  const dedupKey = dedupKeyOf(doc, input)
  await requireFree(trx, projectId, flowKey, sourceKey, dedupKey)
  const { id } = await trx
    .insertInto('flow_runs')
    .values({
      tenant_id: tenantId,
      project_id: projectId,
      flow_id: flow.id,
      flow_key: flowKey,
      task_id: task.id,
      source_key: sourceKey,
      dedup_key: dedupKey,
      parent_node_run_id: parent?.nodeRunId ?? null,
      map_index: parent?.index ?? null,
      input: JSON.stringify({ ...input, ...snapshot }),
      created_by: actorId,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  const fr = (await lockFlowRun(trx, id)) as NonNullable<Awaited<ReturnType<typeof lockFlowRun>>>
  await flowEvent(trx, fr, actorId, 'flow_run_start', {
    flow: flowKey,
    version: flow.version,
    run: id,
    source_key: sourceKey,
  })
  await proceed(trx, fr, doc.start, { outcome: null, data: {} }, { prev: null })
  return id
}

/** The body of `POST /flow-runs/:id/cancel`, optional: why (the run's reason and the plan event's). */
export const FlowCancelInput = Type.Object(
  { reason: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })) },
  { additionalProperties: false },
)

export type FlowCancelInput = Static<typeof FlowCancelInput>

/**
 * Cancels flow run `id`. A running one: its open nodes (one, or one per branch still out of a join or race, and the
 * block) close with outcome cancelled and the run ends cancelled, a plan event of the task. Returns the view and the
 * live runs of the jobs those nodes waited on, which the caller stops after the commit (the route, as `run stop`
 * does); a run that is not stopped ends later and moves nothing. A parked one is dismissed: it waits for a person, so
 * only a human member cancels it (DR453, as resume and rerun) and says why (DR101 without `reason`); parking already
 * closed its nodes and freed its source key, so nothing else is held. Cancelled, it no longer resumes (DR203) and is
 * out of the parked list; a rerun stays possible, as for any cancelled run. A run that already ended otherwise is
 * returned as it is.
 */
export async function cancelFlowRun(
  ctx: Ctx,
  projectKey: string,
  id: string,
  i: FlowCancelInput = {},
): Promise<{ view: FlowRunView; liveRuns: string[] }> {
  validate(FlowCancelInput, i)
  if (!isUuid(id)) fail('DR201', { kind: 'flow run', key: id })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const fr = await lockFlowRun(trx, id)
    if (!fr || fr.project_id !== project.id) return fail('DR201', { kind: 'flow run', key: id })
    const liveRuns: string[] = []
    if (fr.state === 'parked') {
      if (ctx.actor.kind !== 'human') fail('DR453', { action: 'cancel a parked flow run' })
      if (i.reason === undefined) fail('DR101', { path: '/reason', reason: 'is required to cancel a parked run' })
      await endFlowRun(trx, fr, 'cancelled', i.reason, ctx.actor.id)
    } else if (fr.state === 'running') {
      for (const jobId of await cancelOpenNodes(trx, fr, { stop: false })) {
        const last = await trx
          .selectFrom('runs')
          .select(['id', 'state'])
          .where('job_id', '=', jobId)
          .orderBy('attempt', 'desc')
          .limit(1)
          .executeTakeFirstOrThrow()
        if (!['finished', 'failed', 'stopped', 'orphaned', 'skipped'].includes(last.state)) liveRuns.push(last.id)
      }
      // Who cancelled is the plan event's actor.
      await endFlowRun(trx, fr, 'cancelled', i.reason ?? null, ctx.actor.id)
    }
    return { view: await loadFlowRunView(trx, project.id, id), liveRuns }
  })
}

/** The body of `POST /flow-runs/:id/resume`: the answer to the park node's `ask`. */
export const FlowResumeInput = Type.Object(
  { answer: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { maxProperties: 50 })) },
  { additionalProperties: false },
)

export type FlowResumeInput = Static<typeof FlowResumeInput>

/**
 * Resumes flow run `id`, parked at a park node with a `resumed` (or `default`) edge, with a human's `answer`; human
 * members only (DR453). The answer is checked against the `ask_schema` the park recorded (DR101 at `/answer/<field>`;
 * no ask takes an empty answer), stored on the park's node run and passed to the next node as its data. A run parked
 * any other way (max_visits, a label with no edge), or not parked, has nowhere to resume (DR203). The run is running
 * again, so the live-run lock applies (DR314). The resume is a plan event of the task.
 */
export async function resumeFlowRun(
  ctx: Ctx,
  projectKey: string,
  id: string,
  i: FlowResumeInput,
): Promise<FlowRunView> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'resume a flow run' })
  validate(FlowResumeInput, i)
  if (!isUuid(id)) fail('DR201', { kind: 'flow run', key: id })
  const answer = i.answer ?? {}
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const fr = await lockFlowRun(trx, id)
    if (!fr || fr.project_id !== project.id) return fail('DR201', { kind: 'flow run', key: id })
    const park = await trx
      .selectFrom('flow_node_runs')
      .select(['id', 'node', 'kind', 'data'])
      .where('flow_run_id', '=', id)
      .orderBy('seq', 'desc')
      .limit(1)
      .executeTakeFirst()
    const node = park && fr.document.nodes[park.node]
    const target = node && edge(node, 'resumed')
    if (fr.state !== 'parked' || park?.kind !== 'park' || target === undefined) {
      return fail('DR203', { run: id, state: fr.state })
    }
    const data = park.data as { ask_schema?: AskSchema }
    const issue = Value.Errors(askType(data.ask_schema), answer).First()
    if (issue) fail('DR101', { path: `/answer${issue.path}`, reason: issue.message })
    const source = await trx.selectFrom('flow_runs').select('source_key').where('id', '=', id).executeTakeFirstOrThrow()
    await requireFree(trx, project.id, fr.flow_key, source.source_key, fr.dedup_key)
    await trx
      .updateTable('flow_runs')
      .set({ state: 'running', reason: null, ended_at: null })
      .where('id', '=', id)
      .execute()
    fr.state = 'running'
    await trx
      .updateTable('flow_node_runs')
      .set({ data: JSON.stringify({ ...data, answer }) })
      .where('id', '=', park.id)
      .execute()
    await flowEvent(trx, fr, ctx.actor.id, 'flow_run_resume', { flow: fr.flow_key, run: id, node: park.node })
    await proceed(trx, fr, target, { outcome: 'resumed', data: answer }, { prev: park.id })
    return loadFlowRunView(trx, project.id, id)
  })
}

/** The body of `POST /flow-runs/:id/approve` and `/reject`: why, optional (on the node run's data and the event). */
export const FlowSignalInput = Type.Object(
  { reason: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })) },
  { additionalProperties: false },
)

export type FlowSignalInput = Static<typeof FlowSignalInput>

/**
 * Answers the approval node flow run `id` waits on (cx-env's approve/reject signal): it leaves with `done` (approve)
 * or `rejected`, data `{ prompt, signal, actor, reason }`, and the run goes on from there. Human members only (DR453,
 * cx-env SIGNAL_FORBIDDEN for an agent). DR319 when the run waits on no approval (not running, another kind of node)
 * or the approval's deadline passed: the scheduler tick leaves it with `timeout` then, and a late answer must not race
 * it (cx-env SIGNAL_NOT_WAITING). The answer is a plan event of the task.
 */
export async function signalFlowRun(
  ctx: Ctx,
  projectKey: string,
  id: string,
  signal: 'approve' | 'reject',
  i: FlowSignalInput = {},
): Promise<FlowRunView> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: `${signal} a flow run's approval` })
  validate(FlowSignalInput, i)
  if (!isUuid(id)) fail('DR201', { kind: 'flow run', key: id })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const fr = await lockFlowRun(trx, id)
    if (!fr || fr.project_id !== project.id) return fail('DR201', { kind: 'flow run', key: id })
    if (fr.state !== 'running') fail('DR319', { run: id, reason: `it is ${fr.state}` })
    const approval = await trx
      .selectFrom('flow_node_runs')
      .select(['id', 'node', 'data'])
      .select(sql<boolean>`wake_at <= now()`.as('late'))
      .where('flow_run_id', '=', id)
      .where('kind', '=', 'approval')
      .where('ended_at', 'is', null)
      .orderBy('seq')
      .limit(1)
      .executeTakeFirst()
    if (!approval) return fail('DR319', { run: id, reason: 'no approval node is waiting' })
    if (approval.late) fail('DR319', { run: id, reason: `the deadline of ${approval.node} passed` })
    const data = {
      ...(approval.data as Record<string, unknown>),
      signal,
      actor: ctx.actor.id,
      reason: i.reason ?? null,
    }
    await flowEvent(
      trx,
      fr,
      ctx.actor.id,
      'flow_run_signal',
      { flow: fr.flow_key, run: id, node: approval.node, signal },
      i.reason ?? null,
    )
    await leave(trx, fr, approval, signal === 'approve' ? 'done' : 'rejected', data)
    return loadFlowRunView(trx, project.id, id)
  })
}

/** The body of `POST /flow-runs/:id/rerun`: the node to run again from, and why (the plan event's reason). */
export const FlowRerunInput = Type.Object(
  {
    from: Type.String({ minLength: 1, maxLength: 64 }),
    reason: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
  },
  { additionalProperties: false },
)

export type FlowRerunInput = Static<typeof FlowRerunInput>

/**
 * Reruns ended flow run `id` from node `i.from`, on the flow version the run started on (never a later one); human
 * members only (DR453). The node is entered again with what its last visit was entered with (the outcome and data of
 * the node run before it, engine.ts entryOf), so the nodes before it are not run again: a failed ship reruns without
 * repeating the work. Only a parked or cancelled run reruns, from a node it reached (or its start), and every job
 * type the document runs must still exist (DR201), as at a start; anything else is DR318. The run is running again,
 * so the live-run lock applies (DR314). The node runs so far stay as the run's journal; the new ones carry the rerun
 * number, and max_visits counts only those. The rerun is a plan event of the task, with the reason given.
 */
export async function rerunFlowRun(ctx: Ctx, projectKey: string, id: string, i: FlowRerunInput): Promise<FlowRunView> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'rerun a flow run' })
  validate(FlowRerunInput, i)
  if (!isUuid(id)) fail('DR201', { kind: 'flow run', key: id })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const fr = await lockFlowRun(trx, id)
    if (!fr || fr.project_id !== project.id) return fail('DR201', { kind: 'flow run', key: id })
    const refuse = (reason: string) => fail('DR318', { run: id, node: i.from, reason })
    if (fr.state !== 'parked' && fr.state !== 'cancelled') {
      refuse(`it is ${fr.state}; only a parked or cancelled run reruns`)
    }
    const flow = await trx.selectFrom('flows').select('version').where('id', '=', fr.flow_id).executeTakeFirstOrThrow()
    if (!Object.hasOwn(fr.document.nodes, i.from)) {
      fail('DR101', { path: '/from', reason: `names no node of ${fr.flow_key} version ${flow.version}` })
    }
    // A branch node's entry belongs to a join or race that is closed now; the block reruns all its branches.
    const owner = branchOwners(fr.document).get(i.from)
    if (owner) refuse(`it is inside branch ${owner.branch} of ${owner.block}; rerun from ${owner.block}`)
    const entry = (await entryOf(trx, fr, i.from)) ?? refuse('the run never reached it')
    for (const node of Object.values(fr.document.nodes)) {
      if ('job_type' in node) await findJobType(trx, project.id, node.job_type)
    }
    const source = await trx.selectFrom('flow_runs').select('source_key').where('id', '=', id).executeTakeFirstOrThrow()
    await requireFree(trx, project.id, fr.flow_key, source.source_key, fr.dedup_key)
    const { reruns } = await trx
      .updateTable('flow_runs')
      .set((eb) => ({ state: 'running', reason: null, ended_at: null, reruns: eb('reruns', '+', 1) }))
      .where('id', '=', id)
      .returning('reruns')
      .executeTakeFirstOrThrow()
    fr.state = 'running'
    fr.reruns = reruns
    await flowEvent(
      trx,
      fr,
      ctx.actor.id,
      'flow_run_rerun',
      { flow: fr.flow_key, version: flow.version, run: id, node: i.from, rerun: reruns },
      i.reason ?? null,
    )
    await proceed(trx, fr, i.from, entry.last, { prev: entry.prev })
    return loadFlowRunView(trx, project.id, id)
  })
}

/** A flow run of another project or tenant answers DR201 as if it did not exist. */
export async function flowRunView(ctx: TenantCtx, projectKey: string, id: string): Promise<FlowRunView> {
  if (!isUuid(id)) fail('DR201', { kind: 'flow run', key: id })
  return run(ctx, async (trx) => loadFlowRunView(trx, (await findProject(trx, projectKey)).id, id))
}

const runColumns = [
  'r.id',
  'r.flow_key',
  'f.version',
  't.key as task',
  'r.source_key',
  'r.state',
  'r.reason',
  'r.input',
  'r.started_at',
  'r.ended_at',
  'r.reruns',
] as const

function flowRuns(trx: Trx, projectId: string) {
  return trx
    .selectFrom('flow_runs as r')
    .innerJoin('flows as f', 'f.id', 'r.flow_id')
    .innerJoin('tasks as t', 't.id', 'r.task_id')
    .select(runColumns)
    .where('r.project_id', '=', projectId)
}

type RunRow = Awaited<ReturnType<ReturnType<typeof flowRuns>['executeTakeFirstOrThrow']>>

const summaryOf = (r: RunRow) => ({
  id: r.id,
  flow: r.flow_key,
  version: r.version,
  task: r.task,
  sourceKey: r.source_key,
  state: r.state,
  reason: r.reason,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  reruns: r.reruns,
})

async function loadFlowRunView(trx: Trx, projectId: string, id: string): Promise<FlowRunView> {
  const r = await flowRuns(trx, projectId).where('r.id', '=', id).executeTakeFirst()
  if (!r) fail('DR201', { kind: 'flow run', key: id })
  const nodes = await trx
    .selectFrom('flow_node_runs as n')
    .leftJoin('runs as run', (join) =>
      join.onRef('run.job_id', '=', 'n.job_id').on(({ eb, selectFrom }) =>
        eb(
          'run.attempt',
          '=',
          selectFrom('runs as last')
            .select(({ fn }) => fn.max('last.attempt').as('a'))
            .whereRef('last.job_id', '=', 'n.job_id'),
        ),
      ),
    )
    .select([
      'n.node',
      'n.kind',
      'n.visit',
      'n.rerun',
      'n.branch',
      'n.outcome',
      'n.data',
      'n.job_id',
      'run.id as run_id',
      'run.state as run_state',
      (eb) => eb.selectFrom('sessions as s').select('s.id').whereRef('s.job_id', '=', 'n.job_id').as('session'),
      'n.wake_at',
      'n.started_at',
      'n.ended_at',
    ])
    .where('n.flow_run_id', '=', id)
    .orderBy('n.seq')
    .execute()
  const visits: Record<string, number> = {}
  for (const n of nodes) visits[n.node] = Math.max(visits[n.node] ?? 0, n.visit)
  return {
    ...summaryOf(r),
    input: r.input as Record<string, string>,
    nodes: nodes.map((n) => ({
      node: n.node,
      kind: n.kind,
      visit: n.visit,
      rerun: n.rerun,
      branch: n.branch,
      outcome: n.outcome,
      data: n.data as Record<string, unknown>,
      job: n.job_id,
      run: n.run_id === null ? null : { id: n.run_id, state: n.run_state as RunState },
      session: n.session,
      wakeAt: n.wake_at,
      startedAt: n.started_at,
      endedAt: n.ended_at,
    })),
    visits,
  }
}

// The open nodes of the run, comma-joined: one per branch still out of a join or race; the block itself names none.
const openNodes = (eb: ExpressionBuilder<Database & { r: FlowRunsTable }, 'r'>) =>
  eb
    .selectFrom('flow_node_runs as n')
    .select(sql<string>`string_agg(n.node, ',' order by n.seq)`.as('nodes'))
    .whereRef('n.flow_run_id', '=', 'r.id')
    .where('n.ended_at', 'is', null)
    .where('n.kind', 'not in', ['join', 'race'])
    .as('open_node')

/** Flow runs of the project, newest first, optionally of one state, flow or task; `limit` at most 200. */
export function listFlowRuns(
  ctx: TenantCtx,
  projectKey: string,
  o: { state?: FlowRunState; flow?: string; task?: string; limit?: number } = {},
): Promise<FlowRunSummary[]> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    let query = flowRuns(trx, project.id)
      .select(openNodes)
      .orderBy('r.started_at', 'desc')
      .orderBy('r.id', 'desc')
      .limit(Math.min(o.limit ?? 50, 200))
    if (o.state !== undefined) query = query.where('r.state', '=', o.state)
    if (o.flow !== undefined) query = query.where('r.flow_key', '=', o.flow)
    if (o.task !== undefined) query = query.where('t.key', '=', o.task)
    const rows = await query.execute()
    return rows.map((r) => ({ ...summaryOf(r), node: r.open_node }))
  })
}

export type FlowBoardRun = FlowRunSummary & { input: Record<string, string> }

export type FlowBoard = {
  // The board's flows: `flow` first, then the flows its pull_request nodes start (task-to-pr's pr-round).
  flows: string[]
  runs: FlowBoardRun[]
  nextCursor: string | null
}

/** The flows the latest version of `doc`'s pull_request nodes start, in node order, without `doc.key`. */
function roundFlows(doc: FlowDocument): string[] {
  const found = new Set<string>()
  for (const node of Object.values(doc.nodes)) {
    if (node.kind === 'pull_request' && node.flow !== undefined && node.flow !== doc.key) found.add(node.flow)
  }
  return [...found]
}

/**
 * The work board's read (web `#/work`): for each task, its newest run of flow `flowKey` or of a flow the latest
 * version's pull_request nodes start, newest first, with the run's input (the board filters by its `repo`). One query
 * replaces a fan-out of `flow-runs` per flow, whose 200-run cap dropped a task whose newest run was older than the
 * 200th. Pages by a (started_at, id) keyset cursor; `limit` at most 500. DR201 when the flow does not exist.
 */
export function flowBoard(
  ctx: TenantCtx,
  projectKey: string,
  flowKey: string,
  o: { limit?: number; cursor?: string } = {},
): Promise<FlowBoard> {
  const cursor = decodeCursor(o.cursor)
  const limit = Math.min(o.limit ?? 200, 500)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const flow = (await latestFlow(trx, project.id, flowKey)) ?? fail('DR201', { kind: 'flow', key: flowKey })
    const flows = [flowKey, ...roundFlows(flow.document as FlowDocument)]
    // The newest run per task: distinct on the task, newest start first (ties by id, as the page order).
    const newest = trx
      .selectFrom('flow_runs as l')
      .select('l.id')
      .distinctOn('l.task_id')
      .where('l.project_id', '=', project.id)
      .where('l.flow_key', 'in', flows)
      .orderBy('l.task_id')
      .orderBy('l.started_at', 'desc')
      .orderBy('l.id', 'desc')
    const rows = await flowRuns(trx, project.id)
      .select((eb) => [openNodes(eb), micros('r.started_at').as('us')])
      .where('r.id', 'in', newest)
      .$if(cursor !== null, (query) => query.where(before('r.started_at', 'r.id', cursor as Cursor)))
      .orderBy('r.started_at', 'desc')
      .orderBy('r.id', 'desc')
      .limit(limit + 1)
      .execute()
    const { page, nextCursor } = paged(rows, limit)
    return {
      flows,
      runs: page.map((r) => ({ ...summaryOf(r), node: r.open_node, input: r.input as Record<string, string> })),
      nextCursor,
    }
  })
}
