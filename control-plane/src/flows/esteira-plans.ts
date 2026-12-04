import { type Static, Type } from '@sinclair/typebox'
import { sql } from 'kysely'
import { fail } from '../errors/error.ts'
import { jobTypeDefs } from '../job-types/service.ts'
import { type Ctx, findProject, run, type Trx } from '../planning/resolve.ts'
import { validate } from '../validate.ts'
import { type FlowDocument, findFlowIssue, flowSha } from './document.ts'
import { keyIssue } from './editor.ts'
import { getFlow, putFlow } from './service.ts'
import { flowWarnings } from './warnings.ts'

// The Esteira's writes (P5-T116, cx-env esteira-routes.ts esteiraPost over registry.ts plan/apply/rollback): a change
// made on the canvas is planned, stored under an id with what it would change, and applied by that id. Decided on
// 03/12 (coordinator, DevRounds' perfect copy of cx-env): the same steps and answers as cx-env, with putFlow as the
// store, so the CLI's `flow set` and the editor's apply keep checking the same things.
//
// cx-env → DevRounds:
// - fromVersion/toVersion are flow versions as text: toVersion is the version applying stores (the latest's when the
//   document equals it, so the diff is empty and the canvas keeps Aplicar off, as cx-env does);
// - errors are the issue `flow set` would refuse with (findFlowIssue, the document's key); risks are what a run would
//   trip on (flowWarnings, which the store accepts), so applying them needs force as cx-env's risky plans do;
// - impact counts the flow's runs: running → active, parked; DevRounds queues no flow run, so queued is 0;
// - stale (the flow changed since planning) is putFlow's DR325; expired or applied is DR362; risky without force DR363;
// - every write is a human member's (DR453), as cx-env's Esteira writes come from the human at the panel;
// - a delete (cx-env's plan of a null document) marks every version deleted (flows.deleted_at, 0073): runs keep their
//   history and a later `flow set` of the key goes on after its last version. cx-env refuses a built-in; DevRounds has
//   none, so its guard is cx-env's catalog re-check: DR343 while a trigger, schedule, patrol or another flow names it.

/** cx-env PLAN_TTL_MS. */
export const PLAN_TTL_MS = 30 * 60_000

export type PlanAction = 'apply' | 'rollback' | 'delete'
export type PlanRisk = { code: string; detail: string }
export type PlanImpact = { queued: number; active: number; parked: number }
type PlanReport = { diff: string[]; errors: string[]; risks: PlanRisk[]; impact: PlanImpact }

/** A stored plan as cx-env's canvas reads it (its `Plan` without the document and the actor: slimPlan). */
export type EsteiraPlan = PlanReport & {
  id: string
  kind: 'flow'
  name: string
  action: PlanAction
  reason: string
  createdAt: number
  expiresAt: number
  fromVersion: string | null
  toVersion: string | null
}

export type EsteiraApplied = { kind: 'flow'; name: string; version: string | null; diff: string[] }

/**
 * The lines of what changes from `before` to `after` (cx-env registry.ts diffDocs): `+ path: value` added, `- path:
 * value` removed, `~ path: before → after` changed, by dotted path in key order; arrays compare whole.
 */
export function diffLines(before: unknown, after: unknown, path = ''): string[] {
  const show = (v: unknown): string => JSON.stringify(v)
  const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
  if (isObj(before) && isObj(after)) {
    const out: string[] = []
    for (const k of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
      const p = path === '' ? k : `${path}.${k}`
      if (!(k in after)) out.push(`- ${p}: ${show(before[k])}`)
      else if (!(k in before)) out.push(`+ ${p}: ${show(after[k])}`)
      else out.push(...diffLines(before[k], after[k], p))
    }
    return out
  }
  if (before === undefined && after !== undefined) return [`+ ${path || '(document)'}: ${show(after)}`]
  if (after === undefined && before !== undefined) return [`- ${path || '(document)'}: ${show(before)}`]
  return show(before) === show(after) ? [] : [`~ ${path || '(document)'}: ${show(before)} → ${show(after)}`]
}

const Reason = Type.String({ minLength: 1, maxLength: 500 })

/** `POST /fluxo/esteira/:flow/plan` (cx-env: `{ doc, reason }`). */
export const EsteiraPlanInput = Type.Object({ doc: Type.Unknown(), reason: Reason }, { additionalProperties: false })
export type EsteiraPlanInput = Static<typeof EsteiraPlanInput>

/** `POST /fluxo/esteira/:flow/apply` (cx-env: `{ plan, force? }`). */
export const EsteiraApplyInput = Type.Object(
  {
    plan: Type.String({ pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' }),
    force: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)
export type EsteiraApplyInput = Static<typeof EsteiraApplyInput>

/** `POST /fluxo/esteira/:flow/rollback` (cx-env: `{ version, reason }`, a version from the history). */
export const EsteiraRollbackInput = Type.Object(
  { version: Type.String({ pattern: '^[1-9][0-9]{0,8}$' }), reason: Reason },
  { additionalProperties: false },
)
export type EsteiraRollbackInput = Static<typeof EsteiraRollbackInput>

type PlanRow = {
  id: string
  flow_key: string
  action: PlanAction
  base_version: number | null
  reason: string
  report: unknown
  created_at: Date
  expires_at: Date
}

function planOf(row: PlanRow, toVersion: string | null): EsteiraPlan {
  const report = row.report as PlanReport
  return {
    id: row.id,
    kind: 'flow',
    name: row.flow_key,
    action: row.action,
    reason: row.reason,
    createdAt: row.created_at.getTime(),
    expiresAt: row.expires_at.getTime(),
    fromVersion: row.base_version === null ? null : String(row.base_version),
    toVersion,
    ...report,
  }
}

async function storePlan(
  trx: Trx,
  ctx: Ctx,
  projectKey: string,
  flowKey: string,
  action: PlanAction,
  document: unknown,
  reason: string,
): Promise<EsteiraPlan> {
  const project = await findProject(trx, projectKey)
  const latest = await trx
    .selectFrom('flows')
    .select(['version', 'document', 'document_sha'])
    .where('project_id', '=', project.id)
    .where('key', '=', flowKey)
    .where('deleted_at', 'is', null)
    .orderBy('version', 'desc')
    .limit(1)
    .executeTakeFirst()
  const runs = await trx
    .selectFrom('flow_runs')
    .select(['state', (eb) => eb.fn.countAll<string>().as('n')])
    .where('project_id', '=', project.id)
    .where('flow_key', '=', flowKey)
    .where('state', 'in', ['running', 'parked'])
    .groupBy('state')
    .execute()
  const count = (state: string) => Number(runs.find((r) => r.state === state)?.n ?? 0)
  const impact = { queued: 0, active: count('running'), parked: count('parked') }
  let report: PlanReport
  let unchanged = false
  if (action === 'delete') {
    const users = await flowUsers(trx, project.id, flowKey)
    report = {
      diff: latest === undefined ? [] : diffLines(latest.document, undefined),
      errors: [
        ...(latest === undefined ? [`${flowKey}: no such flow`] : []),
        ...users.map((by) => `${flowKey}: still used by ${by}`),
      ],
      // cx-env's delete-with-items: the runs going on keep their version, but nothing can start another.
      risks:
        impact.active > 0
          ? [{ code: 'delete-with-runs', detail: `${flowKey} has ${impact.active} running run(s), which finish on it` }]
          : [],
      impact,
    }
  } else {
    const issue = findFlowIssue(document) ?? keyIssue(flowKey, document)
    const risks = issue
      ? []
      : flowWarnings(document as FlowDocument, await jobTypeDefs(trx, project.id)).map((w) => ({
          code: w.path,
          detail: w.reason,
        }))
    unchanged = !issue && latest !== undefined && flowSha(document as FlowDocument) === latest.document_sha
    report = {
      diff: unchanged ? [] : diffLines(latest?.document, document),
      errors: issue ? [`${issue.path}: ${issue.reason}`] : [],
      risks,
      impact,
    }
  }
  // cx-env forgets expired plans when it makes the next one; a plan never applied is kept only as long.
  await trx
    .deleteFrom('flow_plans')
    .where('project_id', '=', project.id)
    .where('flow_key', '=', flowKey)
    .where('applied_at', 'is', null)
    .where('expires_at', '<=', sql<Date>`now()`)
    .execute()
  const row = await trx
    .insertInto('flow_plans')
    .values({
      tenant_id: ctx.tenantId,
      project_id: project.id,
      flow_key: flowKey,
      action,
      document: JSON.stringify(document),
      base_version: latest?.version ?? null,
      reason,
      report: JSON.stringify(report),
      created_by: ctx.actor.id,
      expires_at: sql<Date>`now() + make_interval(secs => ${PLAN_TTL_MS / 1000})`,
    })
    .returning(['id', 'flow_key', 'action', 'base_version', 'reason', 'report', 'created_at', 'expires_at'])
    .executeTakeFirstOrThrow()
  if (action === 'delete') return planOf(row, null)
  const last = await trx
    .selectFrom('flows')
    .select(({ fn }) => fn.max('version').as('v'))
    .where('project_id', '=', project.id)
    .where('key', '=', flowKey)
    .executeTakeFirst()
  return planOf(row, String(unchanged ? (latest?.version ?? 0) : (last?.v ?? 0) + 1))
}

/**
 * What still starts flow `flowKey`, as `<kind> <key>`: a trigger, a flow schedule, a patrol's act flow, or the latest
 * version of another flow whose pull_request, revert or map node names it. A delete is refused while any is left
 * (DR343): each would fail on its next start instead.
 */
export async function flowUsers(trx: Trx, projectId: string, flowKey: string): Promise<string[]> {
  const [triggers, schedules, patrols, flows] = await Promise.all([
    trx
      .selectFrom('triggers')
      .select('key')
      .where('project_id', '=', projectId)
      .where('flow_key', '=', flowKey)
      .execute(),
    trx
      .selectFrom('schedules')
      .select('key')
      .where('project_id', '=', projectId)
      .where('flow_key', '=', flowKey)
      .execute(),
    trx
      .selectFrom('patrols')
      .select('key')
      .where('project_id', '=', projectId)
      .where('act_flow_key', '=', flowKey)
      .execute(),
    trx
      .selectFrom('flows as f')
      .select(['f.key', 'f.document'])
      .where('f.project_id', '=', projectId)
      .where('f.key', '<>', flowKey)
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
      .execute(),
  ])
  const names = (doc: unknown) =>
    Object.values((doc as FlowDocument).nodes).some(
      (n) => (n.kind === 'pull_request' || n.kind === 'revert' || n.kind === 'map') && n.flow === flowKey,
    )
  return [
    ...triggers.map((t) => `trigger ${t.key}`),
    ...schedules.map((s) => `schedule ${s.key}`),
    ...patrols.map((p) => `patrol ${p.key}`),
    ...flows.filter((f) => names(f.document)).map((f) => `flow ${f.key}`),
  ]
}

// Marks every version of flow `flowKey` deleted, under putFlow's lock: DR325 when its latest version is no longer
// `baseVersion` (changed since the plan), DR343 when something still starts it (read again here: the plan's list may
// be stale). Running runs go on with their version; nothing starts a new one (latestFlow skips deleted versions).
async function deleteFlow(trx: Trx, projectId: string, flowKey: string, baseVersion: number | null): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`devrounds.flow:${projectId}:${flowKey}`}, 0))`.execute(trx)
  const latest = await trx
    .selectFrom('flows')
    .select('version')
    .where('project_id', '=', projectId)
    .where('key', '=', flowKey)
    .where('deleted_at', 'is', null)
    .orderBy('version', 'desc')
    .limit(1)
    .executeTakeFirst()
  if (latest === undefined) fail('DR201', { kind: 'flow', key: flowKey })
  if (latest.version !== baseVersion) {
    fail('DR325', { flow: flowKey, base: baseVersion ?? 'none', latest: latest.version })
  }
  const users = await flowUsers(trx, projectId, flowKey)
  if (users.length > 0) fail('DR343', { flow: flowKey, by: users.join(', ') })
  await trx
    .updateTable('flows')
    .set({ deleted_at: sql<Date>`now()` })
    .where('project_id', '=', projectId)
    .where('key', '=', flowKey)
    .where('deleted_at', 'is', null)
    .execute()
}

/** Plans `doc` as the next version of flow `flowKey` and stores the plan (any document: errors are in the plan). */
export async function planEsteira(
  ctx: Ctx,
  projectKey: string,
  flowKey: string,
  i: EsteiraPlanInput,
): Promise<EsteiraPlan> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'plan a flow change in the Esteira' })
  validate(EsteiraPlanInput, i)
  // cx-env plans a delete as a null document (the canvas's Excluir fluxo).
  const action = i.doc === null ? 'delete' : 'apply'
  return run(ctx, (trx) => storePlan(trx, ctx, projectKey, flowKey, action, i.doc, i.reason))
}

/** Plans storing version `i.version` again as the next version (a rollback is a new version equal to the old one). */
export async function planEsteiraRollback(
  ctx: Ctx,
  projectKey: string,
  flowKey: string,
  i: EsteiraRollbackInput,
): Promise<EsteiraPlan> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'roll a flow back in the Esteira' })
  validate(EsteiraRollbackInput, i)
  return run(ctx, async (trx) => {
    const old = await getFlow({ ...ctx, trx }, projectKey, flowKey, Number(i.version))
    return storePlan(trx, ctx, projectKey, flowKey, 'rollback', old.document, i.reason)
  })
}

/**
 * Applies plan `i.plan` of flow `flowKey`: stores its document through putFlow on the version it was planned on.
 * DR201 no such plan of this flow, DR362 expired or already applied, DR101 its document has an issue, DR363 risky
 * without force, DR325 the flow changed since (cx-env's stale plan).
 */
export async function applyEsteira(
  ctx: Ctx,
  projectKey: string,
  flowKey: string,
  i: EsteiraApplyInput,
): Promise<EsteiraApplied> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'apply a flow change in the Esteira' })
  validate(EsteiraApplyInput, i)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const plan = await trx
      .selectFrom('flow_plans')
      .select(['id', 'action', 'document', 'base_version', 'report', 'applied_at', 'expires_at'])
      .select(sql<boolean>`expires_at <= now()`.as('expired'))
      .where('id', '=', i.plan)
      .where('project_id', '=', project.id)
      .where('flow_key', '=', flowKey)
      .forUpdate()
      .executeTakeFirst()
    if (!plan) return fail('DR201', { kind: 'flow plan', key: i.plan })
    if (plan.applied_at !== null) fail('DR362', { plan: i.plan, flow: flowKey, why: 'it was already applied' })
    if (plan.expired)
      fail('DR362', { plan: i.plan, flow: flowKey, why: `it expired at ${plan.expires_at.toISOString()}` })
    const report = plan.report as PlanReport
    const risky = () => {
      if (report.risks.length > 0 && i.force !== true)
        fail('DR363', {
          plan: i.plan,
          flow: flowKey,
          risks: report.risks.map((r) => `${r.code}: ${r.detail}`).join('; '),
        })
    }
    if (plan.action === 'delete') {
      risky()
      await deleteFlow(trx, project.id, flowKey, plan.base_version)
      await trx.updateTable('flow_plans').set({ applied_at: sql<Date>`now()` }).where('id', '=', plan.id).execute()
      return { kind: 'flow', name: flowKey, version: null, diff: report.diff }
    }
    const issue = findFlowIssue(plan.document) ?? keyIssue(flowKey, plan.document)
    if (issue) fail('DR101', issue)
    risky()
    const stored = await putFlow({ ...ctx, trx }, projectKey, plan.document, { baseVersion: plan.base_version })
    await trx
      .updateTable('flow_plans')
      .set({ applied_at: sql<Date>`now()`, applied_version: stored.created ? stored.version : null })
      .where('id', '=', plan.id)
      .execute()
    return { kind: 'flow', name: flowKey, version: String(stored.version), diff: report.diff }
  })
}
