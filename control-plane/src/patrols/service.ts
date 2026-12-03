import { type Static, Type } from '@sinclair/typebox'
import { sql } from 'kysely'
import type { FlowRunState } from '../db/schema.ts'
import { fail } from '../errors/error.ts'
import { flowPin, startFlowRunIn } from '../flows/service.ts'
import { requireHuman } from '../machines/pairing.ts'
import { openWorkTask } from '../planning/findings.ts'
import { type Ctx, findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { PATROL_SCHEDULE_PREFIX, putScheduleIn, type ScheduleView } from '../scheduler/schedules.ts'
import { validate } from '../validate.ts'
import { DEFAULT_PATROL_FLOW, findPatrolIssue, type PatrolDocument, patrolSha } from './document.ts'

// Patrols of one project (P4-T22). A version is stored by anyone (an agent compiles a request into one, the
// patrol-compiler job type); arming a version is one human confirmation (DR453 for an agent), and it is what makes it
// run: the patrol's work task (T-, source key `patrol:<key>`) and its schedule (`patrol:<key>`, a flow schedule of
// the document's flow with input `patrol`). A new version does not run until it is armed; disarming disables the
// schedule and leaves every version, the task and its history in place.

export const PatrolPutInput = Type.Object(
  {
    document: Type.Unknown(),
    // The natural-language request the document was compiled from.
    request: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
  },
  { additionalProperties: false },
)

// What the person read: the version and its document sha, and the versions of its sweep flow and act flow, all as
// `patrol show` prints them. Arming only that exact document and those flow versions, and only while each is the
// latest, closes the gap between reading a patrol and arming it; the arm pins the flow versions, so a later `flow set`
// does not run as the person who armed it (startFlowRunIn refuses it, DR330).
export const PatrolArmInput = Type.Object(
  {
    version: Type.Integer({ minimum: 1, maximum: 2147483647 }),
    sha: Type.String({ pattern: '^[0-9a-f]{64}$' }),
    flowVersion: Type.Integer({ minimum: 1, maximum: 2147483647 }),
    // Required when the document has an act flow, refused when it has none.
    actFlowVersion: Type.Optional(Type.Integer({ minimum: 1, maximum: 2147483647 })),
  },
  { additionalProperties: false },
)
export type PatrolArmInput = Static<typeof PatrolArmInput>

export type PatrolVersionView = {
  key: string
  version: number
  sha: string
  // False when the document equals the latest version's, which is returned instead of a new version.
  created: boolean
  request: string | null
  createdAt: Date
  document: PatrolDocument
}

export type PatrolSweepView = {
  flowRun: string
  state: FlowRunState
  startedAt: Date
  outcome: string | null
  data: Record<string, unknown>
}

export type PatrolFindingView = {
  task: string
  state: string
  title: string
  pullRequests: { repo: string; number: number; state: string }[]
}

export type PatrolFlowVersion = { flow: string; version: number | null }

export type PatrolView = PatrolVersionView & {
  // The latest version is `version`; `armedVersion` is the one that runs (null: disarmed).
  armedVersion: number | null
  armedAt: Date | null
  // The latest versions of this document's sweep and act flows, which arming it confirms (null: no such flow), and the
  // versions the armed patrol is pinned to (null: disarmed).
  flows: { sweep: PatrolFlowVersion; act: PatrolFlowVersion | null }
  armedFlows: { sweep: PatrolFlowVersion; act: PatrolFlowVersion | null } | null
  versions: { version: number; request: string | null; createdAt: Date }[]
  task: string | null
  schedule: { key: string; enabled: boolean; nextDueAt: Date; timeZone: string } | null
  // Newest first: the last sweeps, and the findings they opened with their pull requests.
  sweeps: PatrolSweepView[]
  findings: PatrolFindingView[]
}

export type PatrolSummary = {
  key: string
  title: string
  version: number
  armedVersion: number | null
  level: string
  source: string
  nextDueAt: Date | null
  lastSweep: { state: FlowRunState; outcome: string | null; startedAt: Date } | null
}

const scheduleKey = (key: string) => `${PATROL_SCHEDULE_PREFIX}${key}`
const taskSourceKey = (key: string) => `patrol:${key}`
const SWEEPS_SHOWN = 10

async function versionRow(trx: Trx, projectId: string, key: string, version?: number) {
  let query = trx
    .selectFrom('patrol_versions')
    .select(['id', 'key', 'version', 'document', 'document_sha', 'request', 'created_at'])
    .where('project_id', '=', projectId)
    .where('key', '=', key)
  query = version === undefined ? query.orderBy('version', 'desc').limit(1) : query.where('version', '=', version)
  return query.executeTakeFirst()
}

type VersionRow = NonNullable<Awaited<ReturnType<typeof versionRow>>>

const versionView = (row: VersionRow, created: boolean): PatrolVersionView => ({
  key: row.key,
  version: row.version,
  sha: row.document_sha,
  created,
  request: row.request,
  createdAt: row.created_at,
  document: row.document as PatrolDocument,
})

/**
 * Stores `document` as the next version of its patrol, with the request it was compiled from; the same document as
 * the latest version returns that version. A version never runs by itself: `armPatrol` arms one.
 */
export function putPatrol(
  ctx: Ctx,
  projectKey: string,
  i: { document: unknown; request?: string },
): Promise<PatrolVersionView> {
  const issue = findPatrolIssue(i.document)
  if (issue) fail('DR101', issue)
  const doc = i.document as PatrolDocument
  const sha = patrolSha(doc)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    await lockVersions(trx, project.id, doc.key)
    const latest = await versionRow(trx, project.id, doc.key)
    if (latest?.document_sha === sha) return versionView(latest, false)
    const row = await trx
      .insertInto('patrol_versions')
      .values({
        tenant_id: ctx.tenantId,
        project_id: project.id,
        key: doc.key,
        version: (latest?.version ?? 0) + 1,
        document: JSON.stringify(doc),
        document_sha: sha,
        request: i.request ?? null,
        created_by: ctx.actor.id,
      })
      .returning(['id', 'key', 'version', 'document', 'document_sha', 'request', 'created_at'])
      .executeTakeFirstOrThrow()
    await trx
      .insertInto('patrols')
      .values({ tenant_id: ctx.tenantId, project_id: project.id, key: doc.key })
      .onConflict((oc) => oc.columns(['project_id', 'key']).doNothing())
      .execute()
    return versionView(row, true)
  })
}

// Serializes storing and arming the versions of one patrol, so the latest version cannot change under an arm.
async function lockVersions(trx: Trx, projectId: string, key: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`devrounds.patrol:${projectId}:${key}`}, 0))`.execute(trx)
}

async function lockPatrol(trx: Trx, projectId: string, key: string) {
  return (
    (await trx
      .selectFrom('patrols')
      .selectAll()
      .where('project_id', '=', projectId)
      .where('key', '=', key)
      .forNoKeyUpdate()
      .executeTakeFirst()) ?? fail('DR201', { kind: 'patrol', key })
  )
}

/**
 * Arms version `i.version` of patrol `key`: a human's confirmation of what the document says (DR453 for an agent).
 * The version must be the latest and its sha `i.sha` (DR329 otherwise), so a version stored after the person read
 * one is never armed in its place. Its flow and its act flow must exist (DR201) and their latest versions be
 * `i.flowVersion` and `i.actFlowVersion` (DR330 otherwise); those versions are pinned. Puts the patrol's task and
 * schedule; arming again with another version replaces the schedule's cadence and pins, and keeps the task.
 */
export async function armPatrol(ctx: Ctx, projectKey: string, key: string, i: PatrolArmInput): Promise<PatrolView> {
  validate(PatrolArmInput, i)
  requireHuman(ctx, 'arm a patrol')
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const patrol = await lockPatrol(trx, project.id, key)
    const row =
      (await versionRow(trx, project.id, key, i.version)) ??
      fail('DR201', { kind: 'patrol version', key: `${key}@${i.version}` })
    // Under the lock putPatrol takes: no version can be stored between this check and the arm.
    await lockVersions(trx, project.id, key)
    const latest = (await versionRow(trx, project.id, key)) as VersionRow
    if (latest.version !== row.version || row.document_sha !== i.sha) {
      fail('DR329', { patrol: key, version: i.version, latest: latest.version })
    }
    const doc = row.document as PatrolDocument
    const flow = doc.flow ?? DEFAULT_PATROL_FLOW
    if ((doc.act === undefined) !== (i.actFlowVersion === undefined)) {
      fail('DR101', {
        path: '/actFlowVersion',
        reason:
          doc.act === undefined ? 'is for a patrol with an act flow' : `is required: the act flow ${doc.act.flow}`,
      })
    }
    const confirmed = async (key: string, version: number) => {
      const latest = (await flowPin(trx, project.id, key)) ?? fail('DR201', { kind: 'flow', key })
      if (latest.version !== version) fail('DR330', { flow: key, pinned: version, latest: latest.version })
      return latest
    }
    await confirmed(flow, i.flowVersion)
    const act = doc.act === undefined ? undefined : await confirmed(doc.act.flow, i.actFlowVersion as number)
    const inTrx: Ctx = { ...ctx, trx }
    const task = await openWorkTask(inTrx, projectKey, {
      title: `Patrol ${key}: ${doc.title}`.slice(0, 500),
      description: `The runs of patrol ${key} (devrounds patrol show ${key}).`,
      sourceKey: taskSourceKey(key),
    })
    const schedule = await putScheduleIn(trx, inTrx, project.id, {
      key: scheduleKey(key),
      flow,
      flowVersion: i.flowVersion,
      task: task.key,
      input: { patrol: key },
      ...(doc.cadence.daily_at !== undefined ? { dailyAt: doc.cadence.daily_at } : { everyS: doc.cadence.every_s }),
      enabled: true,
    })
    const taskRow = await trx
      .selectFrom('tasks')
      .select('id')
      .where('project_id', '=', project.id)
      .where('key', '=', task.key)
      .executeTakeFirstOrThrow()
    const scheduleRow = await scheduleId(trx, project.id, schedule)
    await trx
      .updateTable('patrols')
      .set({
        armed_version_id: row.id,
        armed_by: ctx.actor.id,
        armed_at: sql<Date>`now()`,
        task_id: taskRow.id,
        schedule_id: scheduleRow,
        act_flow_id: act?.id ?? null,
        act_flow_key: doc.act?.flow ?? null,
        updated_at: sql<Date>`now()`,
      })
      .where('id', '=', patrol.id)
      .execute()
    return patrolView(trx, project.id, key)
  })
}

async function scheduleId(trx: Trx, projectId: string, view: ScheduleView): Promise<string> {
  const row = await trx
    .selectFrom('schedules')
    .select('id')
    .where('project_id', '=', projectId)
    .where('key', '=', view.key)
    .executeTakeFirstOrThrow()
  return row.id
}

/** Disarms patrol `key`: its schedule is disabled and no version runs; a run in flight goes on. */
export function disarmPatrol(ctx: Ctx, projectKey: string, key: string): Promise<PatrolView> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const patrol = await lockPatrol(trx, project.id, key)
    if (patrol.schedule_id !== null) {
      await trx
        .updateTable('schedules')
        .set({ enabled: false, updated_at: sql<Date>`now()` })
        .where('id', '=', patrol.schedule_id)
        .execute()
    }
    await trx
      .updateTable('patrols')
      .set({
        armed_version_id: null,
        armed_by: null,
        armed_at: null,
        act_flow_id: null,
        act_flow_key: null,
        updated_at: sql<Date>`now()`,
      })
      .where('id', '=', patrol.id)
      .execute()
    return patrolView(trx, project.id, key)
  })
}

/**
 * Starts a sweep of armed patrol `key` now, outside its schedule, with the sweep flow version it was armed with;
 * DR328 when it is not armed, DR330 when that flow changed since, DR314 while one runs.
 */
export function runPatrol(ctx: Ctx, projectKey: string, key: string): Promise<{ flowRun: string }> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const patrol = await lockPatrol(trx, project.id, key)
    if (patrol.armed_version_id === null || patrol.task_id === null || patrol.schedule_id === null) {
      fail('DR328', { patrol: key })
    }
    const schedule = await trx
      .selectFrom('schedules')
      .select(['flow_key', 'flow_id'])
      .where('id', '=', patrol.schedule_id)
      .executeTakeFirstOrThrow()
    const task = await trx.selectFrom('tasks').select('key').where('id', '=', patrol.task_id).executeTakeFirstOrThrow()
    const flowRun = await startFlowRunIn(
      trx,
      ctx.tenantId,
      ctx.actor.id,
      project.id,
      schedule.flow_key as string,
      { task: task.key, input: { patrol: key } },
      schedule.flow_id as string,
    )
    return { flowRun }
  })
}

/** Version `version` of patrol `key` (the latest when omitted), with what it armed, ran and found. */
export function getPatrol(ctx: TenantCtx, projectKey: string, key: string, version?: number): Promise<PatrolView> {
  return run(ctx, async (trx) => patrolView(trx, (await findProject(trx, projectKey)).id, key, version))
}

async function patrolView(trx: Trx, projectId: string, key: string, version?: number): Promise<PatrolView> {
  const row =
    (await versionRow(trx, projectId, key, version)) ??
    fail('DR201', { kind: 'patrol', key: version === undefined ? key : `${key}@${version}` })
  const head = await trx
    .selectFrom('patrols as p')
    .leftJoin('patrol_versions as v', 'v.id', 'p.armed_version_id')
    .leftJoin('tasks as t', 't.id', 'p.task_id')
    .leftJoin('schedules as s', 's.id', 'p.schedule_id')
    .innerJoin('tenants as tn', 'tn.id', 'p.tenant_id')
    .leftJoin('flows as sf', 'sf.id', 's.flow_id')
    .leftJoin('flows as af', 'af.id', 'p.act_flow_id')
    .select([
      's.flow_key as sweep_flow',
      'sf.version as sweep_flow_version',
      'p.act_flow_key',
      'af.version as act_flow_version',
      'v.version as armed_version',
      'p.armed_at',
      'p.task_id',
      't.key as task',
      's.key as schedule',
      's.enabled',
      's.next_due_at',
      'tn.timezone',
    ])
    .where('p.project_id', '=', projectId)
    .where('p.key', '=', key)
    .executeTakeFirstOrThrow()
  const versions = await trx
    .selectFrom('patrol_versions')
    .select(['version', 'request', 'created_at'])
    .where('project_id', '=', projectId)
    .where('key', '=', key)
    .orderBy('version', 'desc')
    .execute()
  const sweeps =
    head.task_id === null
      ? []
      : await trx
          .selectFrom('flow_node_runs as n')
          .innerJoin('flow_runs as r', 'r.id', 'n.flow_run_id')
          .select(['r.id', 'r.state', 'r.started_at', 'n.outcome', 'n.data'])
          .where('r.task_id', '=', head.task_id)
          .where('n.kind', '=', 'patrol')
          .orderBy('n.started_at', 'desc')
          .limit(SWEEPS_SHOWN)
          .execute()
  const openedKeys = findingKeys(sweeps.map((s) => s.data))
  const tasks =
    openedKeys.length === 0
      ? []
      : await trx
          .selectFrom('tasks')
          .select(['id', 'key', 'state', 'title'])
          .where('project_id', '=', projectId)
          .where('key', 'in', openedKeys)
          .orderBy('key', 'desc')
          .execute()
  const pulls =
    tasks.length === 0
      ? []
      : await trx
          .selectFrom('pull_requests')
          .select(['task_id', 'repo', 'number', 'state'])
          .where(
            'task_id',
            'in',
            tasks.map((t) => t.id),
          )
          .orderBy('number')
          .execute()
  const doc = row.document as PatrolDocument
  const latestOf = async (flow: string): Promise<PatrolFlowVersion> => ({
    flow,
    version: (await flowPin(trx, projectId, flow))?.version ?? null,
  })
  const sweepFlow = doc.flow ?? DEFAULT_PATROL_FLOW
  return {
    ...versionView(row, false),
    armedVersion: head.armed_version,
    armedAt: head.armed_at,
    flows: { sweep: await latestOf(sweepFlow), act: doc.act ? await latestOf(doc.act.flow) : null },
    armedFlows:
      head.armed_version === null || head.sweep_flow === null
        ? null
        : {
            sweep: { flow: head.sweep_flow, version: head.sweep_flow_version },
            act: head.act_flow_key === null ? null : { flow: head.act_flow_key, version: head.act_flow_version },
          },
    versions: versions.map((v) => ({ version: v.version, request: v.request, createdAt: v.created_at })),
    task: head.task,
    schedule:
      head.schedule === null || head.enabled === null || head.next_due_at === null
        ? null
        : { key: head.schedule, enabled: head.enabled, nextDueAt: head.next_due_at, timeZone: head.timezone },
    sweeps: sweeps.map((s) => ({
      flowRun: s.id,
      state: s.state,
      startedAt: s.started_at,
      outcome: s.outcome,
      data: s.data as Record<string, unknown>,
    })),
    findings: tasks.map((t) => ({
      task: t.key,
      state: t.state,
      title: t.title,
      pullRequests: pulls
        .filter((p) => p.task_id === t.id)
        .map((p) => ({ repo: p.repo, number: p.number, state: p.state })),
    })),
  }
}

/**
 * The finding keys patrol sweeps name, each once: the ones a sweep opened and the ones it met already open (F-0053).
 * A finding opened by an earlier version, by hand or by a sweep older than the window is still this patrol's work, so
 * a patrol that only sees open findings does not read as "0 findings".
 */
export function findingKeys(data: unknown[]): string[] {
  const keys = (d: unknown, name: 'opened' | 'seen') => {
    const v = (d as Record<string, unknown> | null)?.[name]
    return Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : []
  }
  return [...new Set(data.flatMap((d) => [...keys(d, 'opened'), ...keys(d, 'seen')]))]
}

/** Every patrol of the project, by key: its latest version, the armed one and its last sweep. */
export function listPatrols(ctx: TenantCtx, projectKey: string): Promise<PatrolSummary[]> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await trx
      .selectFrom('patrols as p')
      .innerJoin('patrol_versions as l', (join) =>
        join
          .onRef('l.project_id', '=', 'p.project_id')
          .onRef('l.key', '=', 'p.key')
          .on(({ eb, selectFrom }) =>
            eb(
              'l.version',
              '=',
              selectFrom('patrol_versions as m')
                .select(({ fn }) => fn.max('m.version').as('v'))
                .whereRef('m.project_id', '=', 'p.project_id')
                .whereRef('m.key', '=', 'p.key'),
            ),
          ),
      )
      .leftJoin('patrol_versions as a', 'a.id', 'p.armed_version_id')
      .leftJoin('schedules as s', 's.id', 'p.schedule_id')
      .select([
        'p.key',
        'p.task_id',
        'l.version',
        'l.document',
        'a.version as armed_version',
        'a.document as armed',
        's.enabled',
        's.next_due_at',
      ])
      .where('p.project_id', '=', project.id)
      .orderBy('p.key')
      .execute()
    const out: PatrolSummary[] = []
    for (const r of rows) {
      const doc = (r.armed ?? r.document) as PatrolDocument
      const last =
        r.task_id === null
          ? undefined
          : await trx
              .selectFrom('flow_node_runs as n')
              .innerJoin('flow_runs as fr', 'fr.id', 'n.flow_run_id')
              .select(['fr.state', 'n.outcome', 'fr.started_at'])
              .where('fr.task_id', '=', r.task_id)
              .where('n.kind', '=', 'patrol')
              .orderBy('n.started_at', 'desc')
              .limit(1)
              .executeTakeFirst()
      out.push({
        key: r.key,
        title: doc.title,
        version: r.version,
        armedVersion: r.armed_version,
        level: doc.level,
        source: doc.source.kind,
        nextDueAt: r.armed_version !== null && r.enabled ? r.next_due_at : null,
        lastSweep: last ? { state: last.state, outcome: last.outcome, startedAt: last.started_at } : null,
      })
    }
    return out
  })
}
