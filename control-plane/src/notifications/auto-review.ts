import { access } from 'node:fs/promises'
import { type Kysely, sql } from 'kysely'
import type { Database, PullRequestCi, PullRequestReview } from '../db/schema.ts'
import { messagingStatus } from '../engines/messaging/service.ts'
import type { ReviewDetail } from '../engines/webhooks/contract.ts'
import { pullRequestConflicts } from '../engines/webhooks/merge.ts'
import { DevRoundsError } from '../errors/error.ts'
import { run } from '../planning/resolve.ts'
import type { SchedulerLog } from '../scheduler/scheduler.ts'
import type { Vault } from '../secrets/vault.ts'
import { withTenant } from '../tenancy/scope.ts'
import { keyOf, publishReviews } from './review-request.ts'
import { channelForKey, settingsOf } from './review-settings.ts'

// Automatic RFR (F-0105; cx-env pr-auto-rfr.ts, 19/11/2026): every AUTO_REVIEW_EVERY_MS the control plane posts the
// review request of a pull request that reached "waiting for review", the same post "Publicar no Slack" makes, so
// nobody has to remember it.
//
// OFF unless the file `auto-rfr-on` exists beside server.json: cx-env posts the same requests while it still runs, and
// two posters would send each RFR twice. Delete the file to stop it without a restart. It acts as the member who last
// saved the project's PR settings (a human, as publishing requires), and only where those settings route the task
// key's prefix to a channel; anything else is left for a person to post. cx-env's Clickmax-only club/CRM channel
// overrides are not ported: a pull request goes to the channel its key prefix names.
//
// Ready = what the PRs screen shows as ready: open, not a draft, CI green, Kody's review approved with no change
// requested, no open thread, and mergeable with its base (an unknown answer waits). Pull requests that change the same
// files follow the merge order of the conflict map: the first ready one in that order is posted, and one whose
// neighbour already has an RFR waits until that neighbour is gone, so reviewers never get two that cannot both merge.

export const AUTO_REVIEW_EVERY_MS = 120_000
/** What one pass posts at most per project, so a first pass over a backlog cannot flood a channel. */
export const AUTO_REVIEW_MAX_PER_TICK = 5

export type AutoReviewCandidate = {
  id: string
  state: string
  draft: boolean | null
  ci: PullRequestCi | null
  review: PullRequestReview | null
  mergeable: boolean | null
  detail: ReviewDetail | null
  headSha: string | null
  url: string | null
  // An RFR was posted for it, for any head: a new push never re-posts by itself.
  posted: boolean
}

export function autoReviewReady(c: AutoReviewCandidate): boolean {
  return (
    c.state === 'open' &&
    c.draft !== true &&
    c.headSha !== null &&
    c.url !== null &&
    c.ci === 'success' &&
    c.review !== 'changes_requested' &&
    c.detail?.kody === 'approved' &&
    c.detail.threads.kody + c.detail.threads.human === 0 &&
    c.mergeable === true
  )
}

/**
 * The pull requests to post now, in merge order. Only those in the conflict map's `order` are candidates: one it
 * skipped (head or files unknown) is not known to be free of overlaps.
 */
export function autoReviewPicks(
  candidates: readonly AutoReviewCandidate[],
  map: { order: readonly string[]; overlaps: readonly { a: string; b: string }[] },
): string[] {
  const byId = new Map(candidates.map((c) => [c.id, c]))
  const neighbours = new Map<string, string[]>()
  for (const { a, b } of map.overlaps) {
    neighbours.set(a, [...(neighbours.get(a) ?? []), b])
    neighbours.set(b, [...(neighbours.get(b) ?? []), a])
  }
  const claimed = new Set(candidates.filter((c) => c.state === 'open' && c.posted).map((c) => c.id))
  const picks: string[] = []
  for (const id of map.order) {
    const c = byId.get(id)
    if (c === undefined || claimed.has(id) || !autoReviewReady(c)) continue
    if ((neighbours.get(id) ?? []).some((n) => claimed.has(n))) continue
    picks.push(id)
    claimed.add(id)
  }
  return picks.slice(0, AUTO_REVIEW_MAX_PER_TICK)
}

export type AutoReviewLoopOptions = {
  db: Kysely<Database>
  vault: Vault
  log: SchedulerLog
  /** The flag file: the loop does nothing while it does not exist. */
  flagFile: string
  everyMs?: number
}

export class AutoReviewLoop {
  readonly #o: AutoReviewLoopOptions
  #timer: NodeJS.Timeout | undefined
  #running: Promise<void> | undefined
  #stopped = false

  constructor(o: AutoReviewLoopOptions) {
    this.#o = o
  }

  start(): void {
    if (this.#stopped) return
    this.#timer = setInterval(() => void this.tickOnce(), this.#o.everyMs ?? AUTO_REVIEW_EVERY_MS)
  }

  async stop(): Promise<void> {
    this.#stopped = true
    clearInterval(this.#timer)
    await this.#running
  }

  /** One pass over every tenant; a pass still running is joined, never doubled. */
  tickOnce(): Promise<void> {
    this.#running ??= this.#tick().finally(() => {
      this.#running = undefined
    })
    return this.#running
  }

  async #tick(): Promise<void> {
    const { db, log } = this.#o
    if (
      !(await access(this.#o.flagFile).then(
        () => true,
        () => false,
      ))
    )
      return
    const { rows } = await sql<{ tenant_id: string }>`select tenant_id from alert_tenants()`.execute(db)
    for (const { tenant_id: tenantId } of rows) {
      if (this.#stopped) return
      try {
        await this.#tenant(tenantId)
      } catch (err) {
        log.warn({ err, tenantId }, 'automatic review request failed')
      }
    }
  }

  async #tenant(tenantId: string): Promise<void> {
    const { db, vault, log } = this.#o
    // Projects whose PR settings route at least one channel, with the human who saved them.
    const projects = await withTenant(db, tenantId, async (trx) => {
      const rows = await trx
        .selectFrom('pull_request_review_settings as s')
        .innerJoin('projects as p', 'p.id', 's.project_id')
        .innerJoin('members as m', 'm.id', 's.updated_by')
        .select(['p.id as projectId', 'p.key', 's.updated_by as memberId'])
        .where('m.kind', '=', 'human')
        .execute()
      return rows
    })
    for (const project of projects) {
      if (this.#stopped) return
      const ctx = { db, tenantId, actor: { id: project.memberId, kind: 'human' as const } }
      try {
        const loaded = await run(ctx, async (trx) => {
          const settings = await settingsOf(trx, project.projectId)
          if (Object.keys(settings.channels).length === 0) return null
          const pulls = await trx
            .selectFrom('pull_requests as pr')
            .leftJoin('tasks as t', 't.id', 'pr.task_id')
            .select([
              'pr.id',
              'pr.title',
              'pr.state',
              'pr.draft',
              'pr.ci',
              'pr.review',
              'pr.mergeable',
              'pr.review_detail',
              'pr.head_sha',
              'pr.url',
              't.key as task',
              (eb) =>
                eb
                  .exists(
                    eb
                      .selectFrom('pull_request_review_posts as post')
                      .select('post.id')
                      .whereRef('post.pull_request_id', '=', 'pr.id')
                      .where('post.posted_at', 'is not', null),
                  )
                  .as('posted'),
            ])
            .where('pr.project_id', '=', project.projectId)
            .where('pr.state', '=', 'open')
            .execute()
          return { settings, pulls }
        })
        if (loaded === null) continue
        const candidates: AutoReviewCandidate[] = loaded.pulls.map((p) => ({
          id: p.id,
          state: p.state,
          draft: p.draft,
          ci: p.ci,
          review: p.review,
          mergeable: p.mergeable,
          detail: (p.review_detail ?? null) as ReviewDetail | null,
          headSha: p.head_sha,
          url: p.url,
          posted: Boolean(p.posted),
        }))
        const channelOf = new Map(
          loaded.pulls.map((p) => [p.id, channelForKey(loaded.settings, keyOf({ task: p.task, title: p.title }))]),
        )
        // The conflict map reads files through the code host; ask only when something could be posted.
        if (!candidates.some((c) => autoReviewReady(c) && !c.posted && channelOf.get(c.id))) continue
        if (!(await messagingStatus(ctx)).ready) continue
        const map = await pullRequestConflicts(db, vault, ctx, project.key, {})
        for (const id of autoReviewPicks(candidates, map)) {
          const channel = channelOf.get(id)
          // No rule for this task key: left for a person to post.
          if (!channel) continue
          const { results } = await publishReviews(db, vault, ctx, project.key, {
            items: [{ pullRequest: id, to: channel }],
          })
          for (const result of results) {
            if (result.outcome === 'error') {
              log.warn({ tenantId, project: project.key, pullRequest: id, code: result.code }, result.message)
            }
          }
        }
      } catch (err) {
        if (!(err instanceof DevRoundsError)) throw err
        log.warn({ tenantId, project: project.key, code: err.code }, err.message)
      }
    }
  }
}
