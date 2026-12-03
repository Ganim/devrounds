import { type Kysely, sql } from 'kysely'
import type { Database, DeliveryOrigin, PullRequestCi } from '../../db/schema.ts'
import type { Trx } from '../../planning/resolve.ts'
import type { InstallationUpdate, PullUpdate, SourceEvent } from './contract.ts'
import type { PullRow } from './fields.ts'
import { routeEvent } from './triggers.ts'

// One delivery, from the moment its signature was checked to the flows it started, in one transaction of its tenant:
// stored (or found a duplicate), applied to the code host's state, routed to triggers. The caller acknowledges it to
// the relay only after this commits, so a crash in between leaves it in the relay and the next pull stores it, once.
//
// Order inside: the delivery row first (its unique key is the dedup; a duplicate stops here and changes nothing), then
// the installation, then each pull request it concerns (only for a repository a human linked to a project), then the
// review comments it carries (an edit replaces the body), then the triggers of that project. A delivery whose signature failed is stored without its body and goes no further.

export type Incoming = {
  provider: string
  origin: DeliveryOrigin
  deliveryId: string
  receivedAt: string
  // Null when the signature did not verify: only `eventName` is kept, for the list of deliveries.
  event: SourceEvent | null
  eventName: string
  // What is stored as the delivery's body: the payload as sent, or the event a reconciliation made up.
  body: unknown
}

export type Ingested = { id: string; duplicate: false; note: string; fires: number } | { duplicate: true }

/** Stores, applies and routes `incoming` in `trx` (its tenant's); `{duplicate: true}` when it was stored before. */
export async function ingest(db: Kysely<Database>, trx: Trx, tenantId: string, incoming: Incoming): Promise<Ingested> {
  const event = incoming.event
  const inserted = await trx
    .insertInto('webhook_deliveries')
    .values({
      tenant_id: tenantId,
      provider: incoming.provider,
      delivery_id: incoming.deliveryId,
      origin: incoming.origin,
      event: event?.event ?? incoming.eventName,
      action: event?.action ?? null,
      repo: event?.repo ?? null,
      signature_ok: event !== null,
      body: event === null ? null : JSON.stringify(incoming.body ?? null),
      received_at: incoming.receivedAt,
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'provider', 'delivery_id']).doNothing())
    .returning('id')
    .executeTakeFirst()
  if (!inserted) return { duplicate: true }
  const done = async (note: string, fires = 0, projectId: string | null = null): Promise<Ingested> => {
    await trx
      .updateTable('webhook_deliveries')
      .set({ processed_at: sql<Date>`now()`, note, project_id: projectId })
      .where('id', '=', inserted.id)
      .execute()
    return { id: inserted.id, duplicate: false, note, fires }
  }
  if (event === null) return done('signature mismatch: not applied or routed')
  if (event.installation) await applyInstallation(trx, tenantId, incoming.provider, event.installation)
  if (event.repo === null) return done(event.installation ? 'installation updated' : 'no repository')
  const link = await trx
    .selectFrom('vcs_repos')
    .select('project_id')
    .where('provider', '=', incoming.provider)
    .where('repo', '=', event.repo)
    .executeTakeFirst()
  if (!link) return done(`repository ${event.repo} is not linked to a project`)
  const pulls: PullRow[] = []
  for (const update of event.pulls) {
    pulls.push(await applyPull(trx, tenantId, link.project_id, incoming.provider, event.repo, update, inserted.id))
  }
  for (const c of event.comments ?? []) {
    const values = {
      author: c.author,
      body: c.body,
      path: c.path,
      number: c.number,
      commented_at: c.createdAt,
      source_updated_at: c.updatedAt,
    }
    await trx
      .insertInto('review_comments')
      .values({
        tenant_id: tenantId,
        project_id: link.project_id,
        provider: incoming.provider,
        repo: event.repo,
        comment_id: c.id,
        ...values,
      })
      // Deliveries can arrive out of order: only a newer version of the comment replaces the stored one.
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'provider', 'repo', 'comment_id'])
          .doUpdateSet(values)
          .where('review_comments.source_updated_at', '<', (eb) => eb.ref('excluded.source_updated_at')),
      )
      .execute()
  }
  const fires = await routeEvent(trx, tenantId, {
    db,
    deliveryId: inserted.id,
    provider: incoming.provider,
    projectId: link.project_id,
    event,
    pulls,
  })
  const note = `${pulls.length} pull request${pulls.length === 1 ? '' : 's'} updated, ${fires} trigger fire${fires === 1 ? '' : 's'}`
  return done(note, fires, link.project_id)
}

async function applyInstallation(trx: Trx, tenantId: string, provider: string, update: InstallationUpdate) {
  const row = await trx
    .selectFrom('vcs_installations')
    .select(['id', 'repos'])
    .where('provider', '=', provider)
    .where('installation_id', '=', String(update.installationId))
    .forUpdate()
    .executeTakeFirst()
  let repos = update.repos?.set ?? row?.repos ?? []
  repos = [...new Set([...repos, ...(update.repos?.add ?? [])])].filter(
    (r) => !(update.repos?.remove ?? []).includes(r),
  )
  const values = {
    repos: repos.sort(),
    ...(update.account === undefined ? {} : { account: update.account }),
    ...(update.permissions === undefined ? {} : { permissions: JSON.stringify(update.permissions) }),
    ...(update.events === undefined ? {} : { events: update.events }),
    ...(update.suspended === undefined ? {} : { suspended: update.suspended }),
    ...(update.removed === undefined ? {} : { removed: update.removed }),
  }
  if (row) {
    await trx
      .updateTable('vcs_installations')
      .set({ ...values, updated_at: sql<Date>`now()` })
      .where('id', '=', row.id)
      .execute()
  } else {
    await trx
      .insertInto('vcs_installations')
      .values({ tenant_id: tenantId, provider, installation_id: String(update.installationId), ...values })
      .execute()
  }
}

/** The aggregate CI of a pull request's suites: any failure fails it, any pending keeps it pending, none is unknown. */
export function ciOf(suites: Record<string, PullRequestCi>): PullRequestCi | null {
  const values = Object.values(suites)
  if (values.length === 0) return null
  if (values.includes('failure')) return 'failure'
  return values.includes('pending') ? 'pending' : 'success'
}

/**
 * The delivery facts the Métricas screen reads (0062_delivery.ts, stats/delivery.ts), written as the pull request
 * changes since nothing keeps its history: the host's creation time, the first moment it became ready to merge (not a
 * draft, CI green, approved, not conflicting), the moment its review last turned approved, and a conflict episode each
 * time the host reports a conflict on a head it had not reported one on.
 */
function deliveryFacts(
  before: PullRow | undefined,
  update: PullUpdate,
  state: { draft?: boolean | null; mergeable?: boolean | null },
  head: string | null,
  suites: Record<string, PullRequestCi>,
) {
  const now = sql<Date>`now()`
  const facts: {
    opened_at?: string
    approved_at?: typeof now
    ready_at?: typeof now
    conflict_episodes?: number
    conflicted_at?: typeof now
  } = {}
  if (update.openedAt !== undefined && !before?.opened_at) facts.opened_at = update.openedAt
  const review = update.review === undefined ? (before?.review ?? null) : update.review
  if (review === 'approved' && before?.review !== 'approved') facts.approved_at = now
  const draft = state.draft === undefined ? (before?.draft ?? null) : state.draft
  const mergeable = state.mergeable === undefined ? (before?.mergeable ?? null) : state.mergeable
  if (!before?.ready_at && draft !== true && review === 'approved' && mergeable !== false && ciOf(suites) === 'success')
    facts.ready_at = now
  const freshConflict = before === undefined || before.mergeable !== false || head !== before.head_sha
  if (state.mergeable === false && freshConflict) {
    facts.conflict_episodes = (before?.conflict_episodes ?? 0) + 1
    facts.conflicted_at = now
  }
  return facts
}

/**
 * Applies what `update` tells of a pull request to its row, creating it. Out-of-order deliveries are expected: the
 * state fields change only when the update is not older than what is stored (source_updated_at), and suite results
 * count only for the current head, so a late result of a commit the branch already left is ignored. A new head starts
 * with no suites.
 */
async function applyPull(
  trx: Trx,
  tenantId: string,
  projectId: string,
  provider: string,
  repo: string,
  update: PullUpdate,
  deliveryRowId: string,
): Promise<PullRow> {
  const before = await trx
    .selectFrom('pull_requests')
    .selectAll()
    .where('provider', '=', provider)
    .where('repo', '=', repo)
    .where('number', '=', update.number)
    .forUpdate()
    .executeTakeFirst()
  const storedAt = before?.source_updated_at ? new Date(before.source_updated_at).getTime() : null
  const newer =
    update.sourceUpdatedAt === undefined || storedAt === null || Date.parse(update.sourceUpdatedAt) >= storedAt
  const state = newer
    ? {
        ...(update.title === undefined ? {} : { title: update.title }),
        ...(update.state === undefined ? {} : { state: update.state }),
        ...(update.draft === undefined ? {} : { draft: update.draft }),
        ...(update.headRef === undefined ? {} : { head_ref: update.headRef }),
        ...(update.headSha === undefined ? {} : { head_sha: update.headSha }),
        ...(update.baseRef === undefined ? {} : { base_ref: update.baseRef }),
        ...(update.mergeable === undefined ? {} : { mergeable: update.mergeable }),
        ...(update.behind === undefined ? {} : { behind: update.behind }),
        ...(update.labels === undefined ? {} : { labels: update.labels }),
        ...(update.url === undefined ? {} : { url: update.url }),
        ...(update.sourceUpdatedAt === undefined ? {} : { source_updated_at: update.sourceUpdatedAt }),
        ...(update.mergedAt === undefined ? {} : { merged_at: update.mergedAt }),
        ...(update.mergeCommitSha === undefined ? {} : { merge_commit_sha: update.mergeCommitSha }),
        ...(update.detail === undefined ? {} : { review_detail: JSON.stringify(update.detail) }),
      }
    : {}
  const head = state.head_sha ?? before?.head_sha ?? null
  let suites = (before?.ci_suites ?? {}) as Record<string, PullRequestCi>
  if (before && head !== before.head_sha) suites = {}
  if (update.suites && (head === null || update.suites.sha === head)) {
    suites = update.suites.replace ? {} : { ...suites }
    for (const [id, result] of Object.entries(update.suites.results)) {
      if (result === null) delete suites[id]
      else suites[id] = result
    }
  }
  // A new head is how a branch takes its base, so a stored "behind" no longer holds until the host says again.
  const moved = before !== undefined && head !== before.head_sha && state.behind === undefined
  const values = {
    ...state,
    ...(moved ? { behind: null } : {}),
    ...deliveryFacts(before, update, state, head, suites),
    ...(update.review === undefined ? {} : { review: update.review }),
    ci_suites: JSON.stringify(suites),
    ci: ciOf(suites),
    last_event_at: sql<Date>`now()`,
    last_delivery_id: deliveryRowId,
  }
  const row = before
    ? await trx
        .updateTable('pull_requests')
        // A repository linked to another project since carries its pull requests along.
        .set({ ...values, project_id: projectId })
        .where('id', '=', before.id)
        .returningAll()
        .executeTakeFirstOrThrow()
    : await trx
        .insertInto('pull_requests')
        .values({ tenant_id: tenantId, project_id: projectId, provider, repo, number: update.number, ...values })
        .returningAll()
        .executeTakeFirstOrThrow()
  // The task's worktree of this branch holds merged work from now on; pr-round's cleanup node removes it
  // (flows/engine.ts). Informational: cleanup's guards, not this state, decide what may be removed.
  if (row.state === 'merged' && before?.state !== 'merged' && row.task_id !== null && row.head_ref !== null) {
    await trx
      .updateTable('checkouts')
      .set({ state: 'merged', updated_at: sql<Date>`now()` })
      .where('task_id', '=', row.task_id)
      .where('branch', '=', row.head_ref)
      .where('state', '=', 'live')
      .execute()
  }
  return row
}
