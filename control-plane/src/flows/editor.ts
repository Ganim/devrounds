import { type Static, Type } from '@sinclair/typebox'
import { canonical } from '../conventions/file.ts'
import { fail } from '../errors/error.ts'
import { type Ctx, findProject, run, type TenantCtx } from '../planning/resolve.ts'
import { validate } from '../validate.ts'
import type { Issue } from '../yaml-file.ts'
import { type FlowDocument, findFlowIssue, flowSha } from './document.ts'
import { type FlowView, getFlow, putFlow } from './service.ts'

// The web flow editor (P5-T03): plan, apply and rollback of a flow document. Plan is the dry run: the same check
// `devrounds flow set` meets (findFlowIssue, through putFlow), so the editor never accepts what the CLI refuses or the
// other way round, plus the change against the latest version. Apply and rollback store a version through putFlow
// with the version the plan was made on, so a version saved in between is never overwritten unseen (DR325); they are
// a human member's (DR453): an agent keeps `flow set`, which is how flows are delivered as files.

/** One difference between two documents, at its JSON pointer; arrays are compared whole (args, cases). */
export type FlowChange = { path: string; op: 'add' | 'remove' | 'change'; before?: unknown; after?: unknown }

export type FlowPlan = {
  flow: string
  // The first problem, as `flow set` reports it (DR101 data); null when the document can be stored.
  issue: Issue | null
  // What a start would refuse (a job type that does not exist yet, DR201): the store accepts it, as `flow set` does.
  warnings: Issue[]
  // The latest version, which the change is against; null for a new flow.
  base: { version: number; sha: string } | null
  // The document's sha; null when it has an issue.
  sha: string | null
  // True when the document equals the latest version (apply would store nothing).
  unchanged: boolean
  changes: FlowChange[]
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
// JSON pointer escaping (RFC 6901), so a key with `/` stays one segment.
const segment = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1')

/** The changes from `before` to `after`, by path, in key order; objects recurse, anything else compares whole. */
export function diffDocuments(before: unknown, after: unknown, path = ''): FlowChange[] {
  if (isObject(before) && isObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    return keys.flatMap((key) => {
      const at = `${path}/${segment(key)}`
      if (!Object.hasOwn(after, key)) return [{ path: at, op: 'remove' as const, before: before[key] }]
      if (!Object.hasOwn(before, key)) return [{ path: at, op: 'add' as const, after: after[key] }]
      return diffDocuments(before[key], after[key], at)
    })
  }
  if (before === undefined && after === undefined) return []
  return canonical(before) === canonical(after) ? [] : [{ path: path || '/', op: 'change', before, after }]
}

// The document's key must be the flow it is planned for: the route names the flow, the document stores under its key.
function keyIssue(flowKey: string, document: unknown): Issue | null {
  const key = (document as { key?: unknown } | null)?.key
  return key === flowKey ? null : { path: '/key', reason: `must be ${flowKey}, the flow being edited` }
}

/** The dry run of storing `document` as the next version of flow `flowKey` (any member: it writes nothing). */
export function planFlow(ctx: TenantCtx, projectKey: string, flowKey: string, document: unknown): Promise<FlowPlan> {
  const issue = findFlowIssue(document) ?? keyIssue(flowKey, document)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const latest = await trx
      .selectFrom('flows')
      .select(['version', 'document', 'document_sha'])
      .where('project_id', '=', project.id)
      .where('key', '=', flowKey)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirst()
    const base = latest ? { version: latest.version, sha: latest.document_sha } : null
    const changes = diffDocuments(latest?.document ?? {}, document)
    if (issue) return { flow: flowKey, issue, warnings: [], base, sha: null, unchanged: false, changes }
    const doc = document as FlowDocument
    const sha = flowSha(doc)
    const jobTypes = new Set(
      (await trx.selectFrom('job_types').select('key').where('project_id', '=', project.id).execute()).map(
        (r) => r.key,
      ),
    )
    const warnings = Object.entries(doc.nodes)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .flatMap(([id, node]): Issue[] =>
        (node.kind === 'job' || node.kind === 'cleanup') && !jobTypes.has(node.job_type)
          ? [{ path: `/nodes/${id}/job_type`, reason: `names no job type (${node.job_type}); a start would refuse it` }]
          : [],
      )
    return { flow: flowKey, issue: null, warnings, base, sha, unchanged: sha === base?.sha, changes }
  })
}

/** The body of `POST /flows/:flow/apply`: the planned document and the version the plan was made on. */
export const FlowApplyInput = Type.Object(
  { document: Type.Unknown(), baseVersion: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]) },
  { additionalProperties: false },
)
export type FlowApplyInput = Static<typeof FlowApplyInput>

/**
 * Stores the planned document as the next version of flow `flowKey`; human members only (DR453). DR101 for what plan
 * reports as its issue, DR325 when the latest version is no longer `baseVersion`. The same document as the latest
 * stores nothing and answers the latest (created false), as `flow set` does.
 */
export async function applyFlow(ctx: Ctx, projectKey: string, flowKey: string, i: FlowApplyInput): Promise<FlowView> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'apply a flow from the editor' })
  validate(FlowApplyInput, i)
  const issue = keyIssue(flowKey, i.document)
  if (issue && findFlowIssue(i.document) === null) fail('DR101', issue)
  return putFlow(ctx, projectKey, i.document, { baseVersion: i.baseVersion })
}

/** The body of `POST /flows/:flow/rollback`: the version to restore and the latest version the reader saw. */
export const FlowRollbackInput = Type.Object(
  { version: Type.Integer({ minimum: 1 }), baseVersion: Type.Integer({ minimum: 1 }) },
  { additionalProperties: false },
)
export type FlowRollbackInput = Static<typeof FlowRollbackInput>

/**
 * Stores version `i.version`'s document again as the next version (versions are never rewritten, so a rollback is a
 * new version equal to the old one); human members only (DR453), DR325 as apply. Rolling back to a version equal to
 * the latest stores nothing.
 */
export async function rollbackFlow(
  ctx: Ctx,
  projectKey: string,
  flowKey: string,
  i: FlowRollbackInput,
): Promise<FlowView> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'roll a flow back' })
  validate(FlowRollbackInput, i)
  return run(ctx, async (trx) => {
    const inTrx = { ...ctx, trx }
    const old = await getFlow(inTrx, projectKey, flowKey, i.version)
    return putFlow(inTrx, projectKey, old.document, { baseVersion: i.baseVersion })
  })
}

export type FlowVersionSummary = { version: number; sha: string; createdAt: Date; createdBy: string }

/** Every version of flow `flowKey`, newest first, with who stored it; DR201 when it has none. */
export function listFlowVersions(ctx: TenantCtx, projectKey: string, flowKey: string): Promise<FlowVersionSummary[]> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await trx
      .selectFrom('flows as f')
      .innerJoin('members as m', 'm.id', 'f.created_by')
      .select(['f.version', 'f.document_sha', 'f.created_at', 'm.name'])
      .where('f.project_id', '=', project.id)
      .where('f.key', '=', flowKey)
      .orderBy('f.version', 'desc')
      .execute()
    if (rows.length === 0) fail('DR201', { kind: 'flow', key: flowKey })
    return rows.map((r) => ({ version: r.version, sha: r.document_sha, createdAt: r.created_at, createdBy: r.name }))
  })
}
