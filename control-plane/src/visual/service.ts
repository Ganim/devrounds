import { type Static, Type } from '@sinclair/typebox'
import { type Kysely, sql } from 'kysely'
import type { BaselineState, Database, VisualOutcome } from '../db/schema.ts'
import { BINARY_KINDS } from '../engines/browser/contract.ts'
import type { HubCaller } from '../engines/hub/tokens.ts'
import { PRIVATE_DAYS, putArtifact, readRunArtifact } from '../engines/storage/artifacts.ts'
import { ARTIFACT_TOOL } from '../engines/storage/tool.ts'
import { fail } from '../errors/error.ts'
import { requireHuman } from '../machines/pairing.ts'
import { type Ctx, findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { toolRefusal } from '../policy/hub.ts'
import { isUuid } from '../runs/view.ts'
import type { Vault } from '../secrets/vault.ts'
import { withTenant } from '../tenancy/scope.ts'
import { diffImages, type Size } from './diff.ts'
import { specDigest, type TargetSpec, TargetSpec as TargetSpecSchema } from './file.ts'

// The visual gate (P4-T06, P4 design §2.D 26; tables in migrations/0054_visual.ts). A run of a `visual-check` job type
// captures each target of the repo's file (cli `visual check`) and posts the picture here with its own hub token. The
// control plane compares it with the approved baseline of the same key (target, browser revision and kind, spec) in a
// worker thread (diff.ts) and keeps the current picture, and the diff when there is one, as artifacts of the run
// (putArtifact: the run's job type must allow the `artifact` family, and each upload is a hub_calls row).
//
// - pass: an approved baseline differs by at most the threshold (a share of the pixels).
// - changed: it differs by more; the current picture becomes a proposed baseline, with its diff.
// - new: no approved baseline for this key. The current picture is proposed; when the target has an approved
//   baseline under another browser revision, kind or spec, it is compared with that one too, so the human sees what
//   the bump changed. A revision bump is therefore always a re-approval, never a silent re-baseline.
//
// Only a human member approves or rejects a proposal (DR453): an agent run cannot vouch for its own pictures.
//
// Every picture is stored with the private lifetime (artifacts.ts lifetimeDays); approval is the only thing that
// clears its expiry. A target keeps one open proposal (a new one withdraws the older), and a project at most
// MAX_OPEN_PROPOSALS (DR332), so a run cannot pile up pictures that wait for a human.

// A 16-megapixel page screenshot (file.ts MAX_PIXELS) compresses well under this; only noise-like pages come near it.
export const MAX_PNG_BYTES = 24 * 1024 * 1024
// Base64 of the largest picture: what the route's body limit must allow.
export const MAX_PNG_BASE64 = Math.ceil(MAX_PNG_BYTES / 3) * 4
export const MAX_OPEN_PROPOSALS = 100

const Engine = Type.Object(
  {
    revision: Type.String({ pattern: '^[A-Za-z0-9._-]{1,40}$' }),
    binary: Type.Union(BINARY_KINDS.map((kind) => Type.Literal(kind))),
  },
  { additionalProperties: false },
)

// The body of `POST /api/projects/:key/visual/checks`: one target, captured.
export const CheckInput = Type.Object(
  {
    target: Type.String({ pattern: '^[a-z0-9][a-z0-9._-]{0,99}$' }),
    spec: TargetSpecSchema,
    threshold: Type.Number({ minimum: 0, maximum: 100 }),
    engine: Engine,
    png: Type.String({ minLength: 1, maxLength: MAX_PNG_BASE64, pattern: '^[A-Za-z0-9+/]+={0,2}$' }),
  },
  { additionalProperties: false },
)
export type CheckInput = Static<typeof CheckInput>

export type BaselineView = {
  id: string
  target: string
  state: BaselineState
  engine: { revision: string; binary: string }
  artifact: string
  diff: string | null
  diffRatio: number | null
  // The approved baseline the proposing run was compared with, null for a first picture.
  comparedTo: string | null
  run: string
  proposedBy: string
  createdAt: string
  decidedBy: string | null
  decidedAt: string | null
  reason: string | null
}

export type CheckView = {
  target: string
  spec: TargetSpec
  threshold: number
  engine: { revision: string; binary: string }
  outcome: VisualOutcome
  // Share of pixels that differ from `baseline`, in percent; null without one. 100 when the sizes differ.
  ratio: number | null
  diffPixels: number | null
  size: Size
  baselineSize: Size | null
  // The picture this run took, its diff, and the baseline it was compared with.
  current: string
  diff: string | null
  baseline: { id: string; artifact: string; revision: string; binary: string; approved: boolean } | null
  // The proposal this check made (changed or new), which a human approves with `devrounds visual approve`.
  proposal: string | null
}

// Four decimals of a percent: one pixel of a 4K screen still shows.
const percent = (n: number) => Math.round(n * 10_000) / 10_000

function baselineRows(trx: Trx) {
  return trx
    .selectFrom('visual_baselines as b')
    .innerJoin('visual_targets as t', 't.id', 'b.target_id')
    .innerJoin('members as p', 'p.id', 'b.proposed_by')
    .leftJoin('members as d', 'd.id', 'b.decided_by')
    .select([
      'b.id',
      't.key as target',
      'b.state',
      'b.engine_revision',
      'b.binary_kind',
      'b.artifact_id',
      'b.diff_artifact_id',
      'b.diff_ratio',
      'b.compared_to_id',
      'b.run_id',
      'p.name as proposed_by',
      'b.created_at',
      'd.name as decided_by',
      'b.decided_at',
      'b.reason',
    ])
}

type BaselineRow = Awaited<ReturnType<ReturnType<typeof baselineRows>['executeTakeFirstOrThrow']>>

const baselineView = (row: BaselineRow): BaselineView => ({
  id: row.id,
  target: row.target,
  state: row.state,
  engine: { revision: row.engine_revision, binary: row.binary_kind },
  artifact: row.artifact_id,
  diff: row.diff_artifact_id,
  diffRatio: row.diff_ratio,
  comparedTo: row.compared_to_id,
  run: row.run_id,
  proposedBy: row.proposed_by,
  createdAt: new Date(row.created_at).toISOString(),
  decidedBy: row.decided_by,
  decidedAt: row.decided_at === null ? null : new Date(row.decided_at).toISOString(),
  reason: row.reason,
})

// The artifacts of baselines that no longer count get the private lifetime; the rows go with them (cascade).
async function expire(trx: Trx, artifactIds: string[]): Promise<void> {
  if (artifactIds.length === 0) return
  await trx
    .updateTable('artifacts')
    .set({ expires_at: sql<Date>`now() + make_interval(days => ${PRIVATE_DAYS})` })
    .where('id', 'in', artifactIds)
    .where('expires_at', 'is', null)
    .execute()
}

type Key = { targetId: string; revision: string; binary: string; digest: string }

function approvedFor(trx: Trx, key: Key) {
  return trx
    .selectFrom('visual_baselines')
    .select(['id', 'artifact_id', 'engine_revision', 'binary_kind'])
    .where('target_id', '=', key.targetId)
    .where('engine_revision', '=', key.revision)
    .where('binary_kind', '=', key.binary)
    .where('spec_digest', '=', key.digest)
    .where('state', '=', 'approved')
}

/**
 * Checks one captured target for the caller's run (see the header): DR454 without a run, DR201 for a project that is
 * not the run's, DR101 for a picture that is not a PNG, DR455 when the run may not upload artifacts.
 */
export async function checkTarget(
  db: Kysely<Database>,
  vault: Vault,
  dataDir: string,
  caller: HubCaller,
  projectKey: string,
  input: CheckInput,
): Promise<CheckView> {
  const { runId, projectId, tenantId } = caller
  if (runId === null || projectId === null) return fail('DR454')
  // Refused before any work: every check stores at least its current picture.
  const refusal = toolRefusal(caller.scope, ARTIFACT_TOOL)
  if (refusal !== null) fail('DR455', { tool: ARTIFACT_TOOL.name, reason: refusal })
  const current = Buffer.from(input.png, 'base64')
  if (current.length > MAX_PNG_BYTES) fail('DR101', { path: '/png', reason: `is over ${MAX_PNG_BYTES} bytes` })
  const digest = specDigest(input.spec)
  const { targetId, approved, previous, otherOpen } = await withTenant(db, tenantId, async (trx) => {
    const project = await findProject(trx, projectKey)
    if (project.id !== projectId) return fail('DR201', { kind: 'project', key: projectKey })
    const target = await trx
      .insertInto('visual_targets')
      .values({
        tenant_id: tenantId,
        project_id: projectId,
        key: input.target,
        spec: JSON.stringify(input.spec),
        threshold: input.threshold,
      })
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'project_id', 'key'])
          .doUpdateSet({ spec: JSON.stringify(input.spec), threshold: input.threshold }),
      )
      .returning('id')
      .executeTakeFirstOrThrow()
    const key = { targetId: target.id, revision: input.engine.revision, binary: input.engine.binary, digest }
    const approved = await approvedFor(trx, key).executeTakeFirst()
    // Another key's approved baseline of this target, the latest decided: what a revision bump is compared with.
    const previous = approved
      ? undefined
      : await trx
          .selectFrom('visual_baselines')
          .select(['id', 'artifact_id', 'engine_revision', 'binary_kind'])
          .where('target_id', '=', target.id)
          .where('state', '=', 'approved')
          .orderBy('decided_at', 'desc')
          .limit(1)
          .executeTakeFirst()
    // This target's own proposal is withdrawn by a new one, so it does not count toward the cap.
    const open = await trx
      .selectFrom('visual_baselines')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('project_id', '=', projectId)
      .where('target_id', '<>', target.id)
      .where('state', '=', 'proposed')
      .executeTakeFirstOrThrow()
    return { targetId: target.id, approved, previous, otherOpen: Number(open.n) }
  })
  const compared = approved ?? previous
  const baselineBytes = compared ? await readRunArtifact(db, vault, dataDir, caller, compared.artifact_id) : null
  const diffed = await diffImages(current, baselineBytes)
  const total = diffed.size.width * diffed.size.height
  const ratio = diffed.diffPixels === null ? null : percent((diffed.diffPixels / total) * 100)
  const outcome: VisualOutcome = approved ? ((ratio as number) <= input.threshold ? 'pass' : 'changed') : 'new'
  // Checked before storing anything; concurrent checks of other targets can pass it together, by a few at most.
  if (outcome !== 'pass' && otherOpen >= MAX_OPEN_PROPOSALS)
    fail('DR332', { project: projectKey, count: MAX_OPEN_PROPOSALS })
  // Both kinds expire like any private artifact; approving the proposal clears the expiry (decideBaseline).
  const stored = await putArtifact(db, vault, dataDir, caller, {
    kind: outcome === 'pass' ? 'screenshot' : 'baseline',
    name: `${input.target}.png`,
    bytes: current,
  })
  const diff = diffed.diff
    ? await putArtifact(db, vault, dataDir, caller, {
        kind: 'diff',
        name: `${input.target}-diff.png`,
        bytes: Buffer.from(diffed.diff),
      })
    : null
  const record = () =>
    withTenant(db, tenantId, async (trx) => {
      // Serializes the checks and decisions of one target: one open proposal per target, one approved baseline per key.
      await trx.selectFrom('visual_targets').select('id').where('id', '=', targetId).forUpdate().executeTakeFirst()
      let id: string | null = null
      if (outcome !== 'pass') {
        // Any key's: the latest picture of a target is the one a human should look at, and the cap stays per target.
        // The withdrawn pictures keep the expiry they were stored with.
        await trx
          .updateTable('visual_baselines')
          .set({ state: 'withdrawn' })
          .where('target_id', '=', targetId)
          .where('state', '=', 'proposed')
          .execute()
        const row = await trx
          .insertInto('visual_baselines')
          .values({
            tenant_id: tenantId,
            project_id: projectId,
            target_id: targetId,
            artifact_id: stored.id,
            engine_revision: input.engine.revision,
            binary_kind: input.engine.binary,
            spec_digest: digest,
            state: 'proposed',
            run_id: runId,
            compared_to_id: compared?.id ?? null,
            diff_artifact_id: diff?.id ?? null,
            diff_ratio: ratio,
            proposed_by: caller.memberId,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
        id = row.id
      }
      await trx
        .updateTable('visual_targets')
        .set({ last_run_id: runId, last_outcome: outcome, last_ratio: ratio, last_checked_at: sql<Date>`now()` })
        .where('id', '=', targetId)
        .execute()
      return id
    })
  const proposal = await record()
  return {
    target: input.target,
    spec: input.spec,
    threshold: input.threshold,
    engine: input.engine,
    outcome,
    ratio,
    diffPixels: diffed.diffPixels,
    size: diffed.size,
    baselineSize: diffed.baselineSize,
    current: stored.id,
    diff: diff?.id ?? null,
    baseline: compared
      ? {
          id: compared.id,
          artifact: compared.artifact_id,
          revision: compared.engine_revision,
          binary: compared.binary_kind,
          approved: approved !== undefined,
        }
      : null,
    proposal,
  }
}

/**
 * Approves or rejects proposed baseline `id`; human members only (DR453), a rejection needs a reason (DR104). DR201
 * kind `baseline` for an unknown id or another project's, DR331 for a baseline that is not proposed. Approving
 * supersedes the approved baseline of the same key, whose picture then expires like any private artifact.
 */
export async function decideBaseline(
  ctx: Ctx,
  projectKey: string,
  id: string,
  decision: 'approve' | 'reject',
  reason: string | undefined,
): Promise<BaselineView> {
  requireHuman(ctx, `${decision} a visual baseline`)
  const why = reason?.trim() ? reason : null
  if (decision === 'reject' && why === null) fail('DR104')
  if (!isUuid(id)) fail('DR201', { kind: 'baseline', key: id })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const found = await trx
      .selectFrom('visual_baselines')
      .select(['target_id'])
      .where('id', '=', id)
      .where('project_id', '=', project.id)
      .executeTakeFirst()
    if (!found) return fail('DR201', { kind: 'baseline', key: id })
    await trx.selectFrom('visual_targets').select('id').where('id', '=', found.target_id).forUpdate().execute()
    // Read again under the target's lock: a check may have withdrawn it meanwhile.
    const row = await trx.selectFrom('visual_baselines').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
    if (row.state !== 'proposed') fail('DR331', { id, state: row.state })
    const decided = { decided_by: ctx.actor.id, decided_at: sql<Date>`now()`, reason: why }
    if (decision === 'approve') {
      const key = {
        targetId: row.target_id,
        revision: row.engine_revision,
        binary: row.binary_kind,
        digest: row.spec_digest,
      }
      const before = await approvedFor(trx, key).executeTakeFirst()
      if (before) {
        // Superseded first: the partial unique index allows one approved baseline per key at any moment.
        await trx.updateTable('visual_baselines').set({ state: 'superseded' }).where('id', '=', before.id).execute()
        await expire(trx, [before.artifact_id])
      }
      await trx
        .updateTable('visual_baselines')
        .set({ state: 'approved', ...decided })
        .where('id', '=', id)
        .execute()
      // The one place a picture stops expiring: a human made it the baseline.
      await trx.updateTable('artifacts').set({ expires_at: null }).where('id', '=', row.artifact_id).execute()
    } else {
      // The picture keeps the expiry it was stored with.
      await trx
        .updateTable('visual_baselines')
        .set({ state: 'rejected', ...decided })
        .where('id', '=', id)
        .execute()
    }
    return baselineView(await baselineRows(trx).where('b.id', '=', id).executeTakeFirstOrThrow())
  })
}

export type TargetView = {
  key: string
  spec: TargetSpec
  threshold: number
  last: { run: string | null; outcome: VisualOutcome; ratio: number | null; at: string } | null
  approved: BaselineView[]
  proposed: BaselineView[]
}

/** The project's visual targets with their approved baselines, open proposals and last result, by key. */
export function visualSummary(ctx: TenantCtx, projectKey: string): Promise<{ targets: TargetView[] }> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const targets = await trx
      .selectFrom('visual_targets')
      .selectAll()
      .where('project_id', '=', project.id)
      .orderBy('key')
      .execute()
    const baselines = await baselineRows(trx)
      .where('b.project_id', '=', project.id)
      .where('b.state', 'in', ['approved', 'proposed'])
      .orderBy('b.created_at', 'desc')
      .execute()
    return {
      targets: targets.map((t) => {
        const own = baselines.filter((b) => b.target === t.key).map(baselineView)
        return {
          key: t.key,
          spec: t.spec as TargetSpec,
          threshold: t.threshold,
          last:
            t.last_outcome === null || t.last_checked_at === null
              ? null
              : {
                  run: t.last_run_id,
                  outcome: t.last_outcome,
                  ratio: t.last_ratio,
                  at: new Date(t.last_checked_at).toISOString(),
                },
          approved: own.filter((b) => b.state === 'approved'),
          proposed: own.filter((b) => b.state === 'proposed'),
        }
      }),
    }
  })
}
