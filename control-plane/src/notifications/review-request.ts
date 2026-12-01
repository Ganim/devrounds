import { type Kysely, sql } from 'kysely'
import type { Database } from '../db/schema.ts'
import { type MessagePart, publishMessage } from '../engines/messaging/service.ts'
import { fail } from '../errors/error.ts'
import { type Ctx, findProject, run, type Trx } from '../planning/resolve.ts'
import { getPref } from '../prefs/service.ts'
import { isUuid } from '../runs/view.ts'
import type { Vault } from '../secrets/vault.ts'

// A pull request's review request on chat (P5-T23, parity row 30; cx-env src/ui/pr-panel.ts publish and
// pr-format.ts prRfrText): a person's click in the pull request view posts, through the messaging engine and as the
// credential's owner, the message reviewers expect:
//   RFR - <pull request url>
//   <title without the task key>
//   <mentions>
//
// Human only (DR453), like every chat write: it goes out under a person's name. Once per head: the post is claimed in
// pull_request_review_posts before it is sent, so a double click, a second tab or a retried request answers the post
// already made instead of posting again; a new commit (a new head) may ask again.
//
// Where it goes: the member's pref REVIEW_PREF in the project, `{ conversation, mentions? }`, set from the publish
// dialog (or `PUT /prefs/pulls.review-channel`), unless the request names a conversation.

export const REVIEW_PREF = 'pulls.review-channel'
// A claim older than this lost its sender (a restart mid-post): the next request takes it over.
const CLAIM_STALE_MS = 2 * 60_000
const MAX_MENTIONS = 20

export type ReviewPost = {
  headSha: string
  conversation: string
  url: string | null
  postedAt: string | null
  // Whether the post is for the pull request's current head.
  current: boolean
}

export type ReviewRequestView = { headSha: string | null; posts: ReviewPost[] }

type ReviewTarget = { conversation: string; mentions: string[] }

/** The pull request `id` of the project, for the request (DR201 like getPullRequest). */
async function pullRequestOf(trx: Trx, projectKey: string, id: string) {
  const project = await findProject(trx, projectKey)
  const pr = isUuid(id)
    ? await trx
        .selectFrom('pull_requests as pr')
        .leftJoin('tasks as t', 't.id', 'pr.task_id')
        .select(['pr.id', 'pr.number', 'pr.title', 'pr.state', 'pr.head_sha', 'pr.url', 't.key as task'])
        .where('pr.project_id', '=', project.id)
        .where('pr.id', '=', id)
        .executeTakeFirst()
    : undefined
  return pr ?? fail('DR201', { kind: 'pull request', key: id })
}

async function postsOf(trx: Trx, pullRequestId: string, headSha: string | null): Promise<ReviewPost[]> {
  const rows = await trx
    .selectFrom('pull_request_review_posts')
    .select(['head_sha', 'conversation', 'url', 'posted_at'])
    .where('pull_request_id', '=', pullRequestId)
    .where('posted_at', 'is not', null)
    .orderBy('posted_at', 'desc')
    .limit(20)
    .execute()
  return rows.map((r) => ({
    headSha: r.head_sha,
    conversation: r.conversation,
    url: r.url,
    postedAt: r.posted_at === null ? null : new Date(r.posted_at).toISOString(),
    current: r.head_sha === headSha,
  }))
}

/** The review requests posted for a pull request, newest first; any member reads them. */
export function reviewRequests(ctx: Ctx, projectKey: string, id: string): Promise<ReviewRequestView> {
  return run(ctx, async (trx) => {
    const pr = await pullRequestOf(trx, projectKey, id)
    return { headSha: pr.head_sha, posts: await postsOf(trx, pr.id, pr.head_sha) }
  })
}

/**
 * The title without the task key the pull request is linked to, and the brackets, colon or dash that glued it on
 * (cx-env prTitleWithoutTag): the key is in the link's page already, the second line is what the change does.
 */
export function titleWithoutKey(title: string, key: string | null): string {
  if (key === null || key === '') return title.trim()
  const quoted = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const out = title
    .replace(new RegExp(`[\\[(]?\\b${quoted}\\b[\\])]?\\s*[:–—-]?`, 'g'), ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[:–—-]\s*/, '')
    .replace(/\s*[:–—-]$/, '')
    .trim()
  return out === '' ? title.trim() : out
}

/** The message's lines (messaging publishMessage escapes the text and writes the mentions). */
export function reviewLines(pr: { url: string; title: string | null; task: string | null }, mentions: string[]) {
  const lines: MessagePart[][] = [[{ text: `RFR - ${pr.url}` }], [{ text: titleWithoutKey(pr.title ?? '', pr.task) }]]
  if (mentions.length > 0)
    lines.push(mentions.flatMap((id, i) => (i === 0 ? [{ mention: id }] : [{ text: ' ' }, { mention: id }])))
  return lines
}

function targetOf(value: unknown): ReviewTarget | null {
  const v = value as { conversation?: unknown; mentions?: unknown } | null
  if (typeof v?.conversation !== 'string' || v.conversation === '') return null
  const mentions = Array.isArray(v.mentions) ? v.mentions.filter((m): m is string => typeof m === 'string') : []
  return { conversation: v.conversation, mentions: mentions.slice(0, MAX_MENTIONS) }
}

export type ReviewRequestResult = { posted: boolean; post: ReviewPost }

const postedView = (
  headSha: string,
  row: { conversation: string; url: string | null; posted_at: Date | null },
): ReviewPost => ({
  headSha,
  conversation: row.conversation,
  url: row.url,
  postedAt: row.posted_at === null ? null : new Date(row.posted_at).toISOString(),
  current: true,
})

/**
 * Posts the review request for the pull request's current head, or answers the one already posted for it (`posted`
 * false). DR324 when the pull request is not open, has no head or link, or another request for this head is being
 * posted right now.
 */
export async function requestReview(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  projectKey: string,
  id: string,
  input: { conversation?: string },
): Promise<ReviewRequestResult> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'ask for review on chat' })
  const claimed = await run(ctx, async (trx) => {
    const pr = await pullRequestOf(trx, projectKey, id)
    const refuse = (reason: string): never => fail('DR324', { pullRequest: `#${pr.number}`, reason })
    if (pr.state !== 'open') refuse(`it is ${pr.state}`)
    if (pr.head_sha === null) refuse('its head commit is not known yet')
    if (pr.url === null) refuse('its page on the code host is not known yet')
    const headSha = pr.head_sha as string
    // Posted already for this head: the answer, whoever asks and wherever they would have posted.
    const done = await trx
      .selectFrom('pull_request_review_posts')
      .select(['id', 'conversation', 'url', 'posted_at'])
      .where('pull_request_id', '=', pr.id)
      .where('head_sha', '=', headSha)
      .where('posted_at', 'is not', null)
      .executeTakeFirst()
    if (done) return { pr, target: null, claim: done.id, done: postedView(headSha, done) }
    const saved = targetOf((await getPref({ ...ctx, trx }, projectKey, REVIEW_PREF)).value)
    const target: ReviewTarget | null =
      input.conversation === undefined ? saved : { conversation: input.conversation, mentions: saved?.mentions ?? [] }
    if (target === null) {
      fail('DR101', { path: '/conversation', reason: `is required until pref ${REVIEW_PREF} names a conversation` })
    }

    const inserted = await trx
      .insertInto('pull_request_review_posts')
      .values({
        tenant_id: ctx.tenantId,
        pull_request_id: pr.id,
        head_sha: headSha,
        conversation: target.conversation,
        created_by: ctx.actor.id,
      })
      .onConflict((oc) => oc.doNothing())
      .returning('id')
      .executeTakeFirst()
    if (inserted) return { pr, target, claim: inserted.id, done: null }

    const existing = await trx
      .selectFrom('pull_request_review_posts')
      .select(['id', 'conversation', 'url', 'posted_at', 'claimed_at'])
      .where('pull_request_id', '=', pr.id)
      .where('head_sha', '=', headSha)
      .forUpdate()
      .executeTakeFirstOrThrow()
    if (existing.posted_at !== null) return { pr, target, claim: existing.id, done: postedView(headSha, existing) }
    if (Date.now() - new Date(existing.claimed_at).getTime() < CLAIM_STALE_MS) {
      refuse('a review request for this head is being posted')
    }
    await trx
      .updateTable('pull_request_review_posts')
      .set({ claimed_at: sql<Date>`now()`, created_by: ctx.actor.id, conversation: target.conversation })
      .where('id', '=', existing.id)
      .execute()
    return { pr, target, claim: existing.id, done: null }
  })
  if (claimed.done) return { posted: false, post: claimed.done }

  const { pr, target, claim } = claimed
  let sent: Awaited<ReturnType<typeof publishMessage>>
  try {
    sent = await publishMessage(db, vault, ctx, {
      conversation: target.conversation,
      lines: reviewLines({ url: pr.url as string, title: pr.title, task: pr.task }, target.mentions),
    })
  } catch (err) {
    // Nothing went out (or the service says so): free the head for the next click.
    await run(ctx, (trx) =>
      trx.deleteFrom('pull_request_review_posts').where('id', '=', claim).where('posted_at', 'is', null).execute(),
    )
    throw err
  }
  const posted = await run(ctx, (trx) =>
    trx
      .updateTable('pull_request_review_posts')
      .set({ message_id: sent.id, url: sent.url, posted_at: sql<Date>`now()` })
      .where('id', '=', claim)
      .returning(['head_sha', 'conversation', 'url', 'posted_at'])
      .executeTakeFirstOrThrow(),
  )
  return { posted: true, post: postedView(posted.head_sha, posted) }
}
