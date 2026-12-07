import { type Kysely, sql } from 'kysely'
import type { Database } from '../db/schema.ts'
import {
  type DirectoryPerson,
  type MessagePart,
  type MessagingDirectory,
  messagingDirectory,
  publishMessage,
} from '../engines/messaging/service.ts'
import { DevRoundsError, fail } from '../errors/error.ts'
import { type Ctx, findProject, run, type Trx } from '../planning/resolve.ts'
import { getPref } from '../prefs/service.ts'
import { isUuid } from '../runs/view.ts'
import type { Vault } from '../secrets/vault.ts'
import { channelForKey, fold, mentionsFor, personNamed, type ReviewSettings, settingsOf } from './review-settings.ts'

// A pull request's review request on chat (P5-T23, parity row 30; cx-env src/ui/pr-panel.ts publish and
// pr-format.ts prRfrText): a person's click posts, through the messaging engine and as the credential's owner, the
// message reviewers expect:
//   RFR - <pull request url>
//   <title without the task key>
//   <mentions>
//
// Human only (DR453), like every chat write: it goes out under a person's name. Two ways in:
// - `requestReview`, one click: once per head. Where it goes: the request's conversation, else the channel the
//   project's settings route the task key to (review-settings.ts, #prs/ajustes), else the member's pref REVIEW_PREF.
// - `publishReviews`, the PRs composer (P5-T112): one message per chosen destination (a channel or a person's DM), with
//   the text the person saw and maybe edited. A destination it was posted to before needs `again`.
// Either way a destination's post is claimed in pull_request_review_posts before it is sent (one claim in flight per
// destination), so a double click, a second tab or a retried request never posts twice.

export const REVIEW_PREF = 'pulls.review-channel'
// A claim older than this lost its sender (a restart mid-post): the next request takes it over.
const CLAIM_STALE_MS = 2 * 60_000
const MAX_MENTIONS = 50
/** The chat service's own cap on a message's text (Slack truncates past it); the composer refuses longer. */
export const REVIEW_TEXT_MAX = 40_000
export const MAX_PUBLISH_ITEMS = 90
const TASK_KEY = /\b[A-Z][A-Z0-9]*-\d+\b/
/** A broadcast ping, raw (`<!here>`) or typed (`@here`): never sent, it would ping a whole channel (cx-env PR_BROADCAST). */
const BROADCAST = /<!(channel|here|everyone)\b[^>]*>|(^|[^\p{L}\p{N}_.])@(channel|here|everyone)(?![\p{L}\p{N}_])/iu

export type ReviewPost = {
  headSha: string
  conversation: string
  // `#canal` or `@Nome` as it was when posted; null for the posts made before 0067.
  label: string | null
  url: string | null
  postedAt: string | null
  // Whether the post is for the pull request's current head.
  current: boolean
}

export type ReviewRequestView = { headSha: string | null; posts: ReviewPost[] }

type ReviewTarget = { conversation: string; mentions: string[]; label: string | null }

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
  return { project, pr: pr ?? fail('DR201', { kind: 'pull request', key: id }) }
}
type PullRequestRow = Awaited<ReturnType<typeof pullRequestOf>>['pr']

/** The task key the pull request is linked to, else the one its title carries (the PRs screen's TAG). */
export const keyOf = (pr: { task: string | null; title: string | null }) =>
  pr.task ?? (pr.title ?? '').match(TASK_KEY)?.[0] ?? null

async function postsOf(trx: Trx, pullRequestId: string, headSha: string | null): Promise<ReviewPost[]> {
  const rows = await trx
    .selectFrom('pull_request_review_posts')
    .select(['head_sha', 'conversation', 'label', 'url', 'posted_at'])
    .where('pull_request_id', '=', pullRequestId)
    .where('posted_at', 'is not', null)
    .orderBy('posted_at', 'desc')
    .limit(20)
    .execute()
  return rows.map((r) => ({
    headSha: r.head_sha,
    conversation: r.conversation,
    label: r.label,
    url: r.url,
    postedAt: r.posted_at === null ? null : new Date(r.posted_at).toISOString(),
    current: r.head_sha === headSha,
  }))
}

/** The review requests posted for a pull request, newest first; any member reads them. */
export function reviewRequests(ctx: Ctx, projectKey: string, id: string): Promise<ReviewRequestView> {
  return run(ctx, async (trx) => {
    const { pr } = await pullRequestOf(trx, projectKey, id)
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

/**
 * The composer's text (what the person sees: `@Nome`, no chat markup) as message parts (cx-env pr-format.ts
 * prComposeText, which the web's highlight mirrors). An `@` starts a mention only at a word start; there, in order:
 * a token the composer inserted (`{ name, id }`, longest name first), whose id must be one of `people` (else
 * `unknown`); a typed name that matches exactly one person (name, real name or handle, accents ignored); else it stays
 * text. Every other piece is text, escaped by the provider, so the editor never smuggles markup or a broadcast in.
 */
export function composeText(
  visible: string,
  tokens: { name: string; id: string }[],
  people: DirectoryPerson[],
): { parts: MessagePart[]; unknown: string[] } {
  const known = new Set(people.map((p) => p.id))
  const byLength = tokens.filter((t) => t.name.trim() !== '').sort((a, b) => b.name.length - a.name.length)
  const candidates: { fold: string; length: number; id: string }[] = []
  for (const p of people) {
    for (const n of new Set([p.name, p.realName ?? '', p.handle])) {
      if (n.trim() !== '') candidates.push({ fold: fold(n), length: n.trim().length, id: p.id })
    }
  }
  candidates.sort((a, b) => b.length - a.length)
  const wordChar = /[\p{L}\p{N}_]/u
  const ends = (at: number) => at >= visible.length || !wordChar.test(visible[at] as string)
  const parts: MessagePart[] = []
  const unknown: string[] = []
  const text = (s: string) => {
    const last = parts[parts.length - 1]
    if (last !== undefined && 'text' in last) last.text += s
    else parts.push({ text: s })
  }
  let i = 0
  while (i < visible.length) {
    const prev = i === 0 ? '' : (visible[i - 1] as string)
    if (visible[i] !== '@' || (prev !== '' && (wordChar.test(prev) || prev === '.'))) {
      text(visible[i] as string)
      i += 1
      continue
    }
    const token = byLength.find((t) => visible.startsWith(t.name, i + 1) && ends(i + 1 + t.name.length))
    if (token !== undefined) {
      if (known.has(token.id)) parts.push({ mention: token.id })
      else {
        if (!unknown.includes(token.id)) unknown.push(token.id)
        text(`@${token.name}`)
      }
      i += 1 + token.name.length
      continue
    }
    let hit: { length: number; id: string } | null = null
    for (const c of candidates) {
      if (hit !== null && c.length < hit.length) break
      if (!ends(i + 1 + c.length) || fold(visible.slice(i + 1, i + 1 + c.length)) !== c.fold) continue
      if (hit === null) hit = c
      else if (hit.id !== c.id) {
        hit = null
        break
      }
    }
    if (hit !== null) {
      parts.push({ mention: hit.id })
      i += 1 + hit.length
      continue
    }
    text('@')
    i += 1
  }
  return { parts, unknown }
}

function targetOf(value: unknown): ReviewTarget | null {
  const v = value as { conversation?: unknown; mentions?: unknown } | null
  if (typeof v?.conversation !== 'string' || v.conversation === '') return null
  const mentions = Array.isArray(v.mentions) ? v.mentions.filter((m): m is string => typeof m === 'string') : []
  return { conversation: v.conversation, mentions: mentions.slice(0, MAX_MENTIONS), label: null }
}

/** The ids of the people an RFR to `channel` mentions: the id learnt on save, else the one person with that name. */
function mentionIds(settings: ReviewSettings, channel: string, people: DirectoryPerson[]): string[] {
  return mentionsFor(settings, channel).flatMap((m) => {
    const id = m.id ?? personNamed(people, m.name)?.id ?? null
    return id === null ? [] : [id]
  })
}

/** Where the settings send this pull request's RFR, as a target, or null (no prefix routed, channel not found). */
async function settingsTarget(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  settings: ReviewSettings,
  key: string | null,
): Promise<ReviewTarget | null> {
  const channel = channelForKey(settings, key)
  if (channel === null) return null
  const directory = await messagingDirectory(db, vault, ctx)
  const found = directory.channels.find((c) => c.name === channel)
  if (!found) return null
  return { conversation: found.id, mentions: mentionIds(settings, channel, directory.people), label: `#${channel}` }
}

export type ReviewRequestResult = { posted: boolean; post: ReviewPost }

const postedView = (
  headSha: string,
  row: { conversation: string; label: string | null; url: string | null; posted_at: Date | null },
): ReviewPost => ({
  headSha,
  conversation: row.conversation,
  label: row.label,
  url: row.url,
  postedAt: row.posted_at === null ? null : new Date(row.posted_at).toISOString(),
  current: true,
})

/** DR324 unless the pull request can ask for review now (open, with a known head and link). */
function checkOpen(pr: PullRequestRow): { headSha: string; url: string } {
  const refuse = (reason: string): never => fail('DR324', { pullRequest: `#${pr.number}`, reason })
  if (pr.state !== 'open') refuse(`it is ${pr.state}`)
  if (pr.head_sha === null) refuse('its head commit is not known yet')
  if (pr.url === null) refuse('its page on the code host is not known yet')
  return { headSha: pr.head_sha as string, url: pr.url as string }
}

/**
 * Claims destination `conversation` of the pull request for one post: the new claim's id. DR324 while another
 * request posts there; a claim older than CLAIM_STALE_MS is taken over.
 */
async function claim(
  trx: Trx,
  ctx: Ctx,
  pr: PullRequestRow,
  headSha: string,
  conversation: string,
  label: string | null,
): Promise<string> {
  const inserted = await trx
    .insertInto('pull_request_review_posts')
    .values({
      tenant_id: ctx.tenantId,
      pull_request_id: pr.id,
      head_sha: headSha,
      conversation,
      label,
      created_by: ctx.actor.id,
    })
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'pull_request_id', 'conversation']).where('posted_at', 'is', null).doNothing(),
    )
    .returning('id')
    .executeTakeFirst()
  if (inserted) return inserted.id
  const existing = await trx
    .selectFrom('pull_request_review_posts')
    .select(['id', 'claimed_at'])
    .where('pull_request_id', '=', pr.id)
    .where('conversation', '=', conversation)
    .where('posted_at', 'is', null)
    .forUpdate()
    .executeTakeFirstOrThrow()
  if (Date.now() - new Date(existing.claimed_at).getTime() < CLAIM_STALE_MS) {
    fail('DR324', {
      pullRequest: `#${pr.number}`,
      reason: `a review request to ${label ?? conversation} is being posted`,
    })
  }
  await trx
    .updateTable('pull_request_review_posts')
    .set({ claimed_at: sql<Date>`now()`, created_by: ctx.actor.id, head_sha: headSha, label })
    .where('id', '=', existing.id)
    .execute()
  return existing.id
}

/** Sends a claimed post, then completes its row; a failed send frees the claim for the next click. */
async function send(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  claimId: string,
  to: { conversation: string } | { person: string },
  lines: MessagePart[][],
) {
  let sent: Awaited<ReturnType<typeof publishMessage>>
  try {
    sent = await publishMessage(db, vault, ctx, { ...to, lines })
  } catch (err) {
    await run(ctx, (trx) =>
      trx.deleteFrom('pull_request_review_posts').where('id', '=', claimId).where('posted_at', 'is', null).execute(),
    )
    throw err
  }
  return run(ctx, (trx) =>
    trx
      .updateTable('pull_request_review_posts')
      .set({ message_id: sent.id, url: sent.url, posted_at: sql<Date>`now()` })
      .where('id', '=', claimId)
      .returning(['head_sha', 'conversation', 'label', 'url', 'posted_at'])
      .executeTakeFirstOrThrow(),
  )
}

/**
 * Posts the review request for the pull request's current head, or answers the one already posted for it (`posted`
 * false). DR324 when the pull request is not open, has no head or link, or a request to the same place is being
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
  const read = await run(ctx, async (trx) => {
    const { project, pr } = await pullRequestOf(trx, projectKey, id)
    const { headSha } = checkOpen(pr)
    // Posted already for this head: the answer, whoever asks and wherever they would have posted.
    const done = await trx
      .selectFrom('pull_request_review_posts')
      .select(['conversation', 'label', 'url', 'posted_at'])
      .where('pull_request_id', '=', pr.id)
      .where('head_sha', '=', headSha)
      .where('posted_at', 'is not', null)
      .orderBy('posted_at', 'desc')
      .executeTakeFirst()
    const saved = targetOf((await getPref({ ...ctx, trx }, projectKey, REVIEW_PREF)).value)
    return { pr, headSha, done, saved, settings: await settingsOf(trx, project.id) }
  })
  if (read.done) return { posted: false, post: postedView(read.headSha, read.done) }
  const { pr, headSha, saved } = read
  const target: ReviewTarget | null =
    input.conversation !== undefined
      ? { conversation: input.conversation, mentions: saved?.mentions ?? [], label: null }
      : ((await settingsTarget(db, vault, ctx, read.settings, keyOf(pr))) ?? saved)
  if (target === null) {
    fail('DR101', {
      path: '/conversation',
      reason: `is required until the project's PR settings route this task key or pref ${REVIEW_PREF} names a conversation`,
    })
  }
  const claimId = await run(ctx, (trx) => claim(trx, ctx, pr, headSha, target.conversation, target.label))
  const posted = await send(
    db,
    vault,
    ctx,
    claimId,
    { conversation: target.conversation },
    reviewLines({ url: pr.url as string, title: pr.title, task: pr.task }, target.mentions),
  )
  return { posted: true, post: postedView(posted.head_sha, posted) }
}

export type PublishItem = {
  pullRequest: string
  // A channel by name (`cx-dev-review`), or `@<person id>` for a DM.
  to: string
  // The text the person saw and maybe edited, `@Nome` as typed; without it the RFR is generated.
  text?: string
  mentions?: { name: string; id: string }[]
}

export type PublishResult =
  | { pullRequest: string; to: string; outcome: 'posted'; label: string; url: string | null }
  | { pullRequest: string; to: string; outcome: 'error'; code: string; message: string }

/** One composer item's destination: where to send, the claim key, its name, and who the generated text mentions. */
function destinationOf(
  directory: MessagingDirectory,
  settings: ReviewSettings,
  to: string,
): { send: { conversation: string } | { person: string }; key: string; label: string; mentions: string[] } {
  if (to.startsWith('@')) {
    const person = directory.people.find((p) => p.id === to.slice(1))
    if (!person) fail('DR101', { path: '/items/to', reason: `${to} is not a person of the chat workspace` })
    // A DM carries no mention line: pinging people inside someone else's DM is noise (cx-env prsDefaultEdit).
    return { send: { person: person.id }, key: to, label: `@${person.name}`, mentions: [] }
  }
  const name = to.replace(/^#/, '')
  const channel = directory.channels.find((c) => c.name === name)
  if (!channel) fail('DR101', { path: '/items/to', reason: `#${name} is not a channel you are in` })
  return {
    send: { conversation: channel.id },
    key: channel.id,
    label: `#${name}`,
    mentions: mentionIds(settings, name, directory.people),
  }
}

/**
 * "Publicar no Slack" (P5-T112; cx-env pr-panel.ts publish): one message per item, to a channel or to a person's DM;
 * a pull request may come in several items. Per item `posted` (with its link) or `error` (the DR code and its text);
 * one failing item never stops the others. A destination the pull request was posted to before is refused (DR324)
 * unless `again`.
 */
export async function publishReviews(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  projectKey: string,
  input: { items: PublishItem[]; again?: boolean },
): Promise<{ results: PublishResult[] }> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'ask for review on chat' })
  if (input.items.length === 0 || input.items.length > MAX_PUBLISH_ITEMS) {
    fail('DR101', { path: '/items', reason: `must be 1..${MAX_PUBLISH_ITEMS} destinations` })
  }
  const directory = await messagingDirectory(db, vault, ctx)
  const seen = new Set<string>()
  const results: PublishResult[] = []
  for (const item of input.items) {
    try {
      const { pr, settings, before } = await run(ctx, async (trx) => {
        const found = await pullRequestOf(trx, projectKey, item.pullRequest)
        const rows = await trx
          .selectFrom('pull_request_review_posts')
          .select(['conversation', 'label'])
          .where('pull_request_id', '=', found.pr.id)
          .where('posted_at', 'is not', null)
          .execute()
        return { pr: found.pr, settings: await settingsOf(trx, found.project.id), before: rows }
      })
      const { headSha, url } = checkOpen(pr)
      const dest = destinationOf(directory, settings, item.to)
      const where = `${pr.id}|${dest.key}`
      if (seen.has(where)) fail('DR101', { path: '/items', reason: `${dest.label} twice for #${pr.number}` })
      seen.add(where)
      if (!input.again && before.some((b) => b.conversation === dest.key)) {
        fail('DR324', { pullRequest: `#${pr.number}`, reason: `it was already posted to ${dest.label}` })
      }
      let lines: MessagePart[][]
      if (item.text === undefined) {
        lines = reviewLines({ url, title: pr.title, task: pr.task }, dest.mentions)
      } else {
        if (item.text.trim() === '' || item.text.length > REVIEW_TEXT_MAX) {
          fail('DR101', { path: '/items/text', reason: `must be 1..${REVIEW_TEXT_MAX} characters` })
        }
        if (BROADCAST.test(item.text)) {
          fail('DR101', { path: '/items/text', reason: '@here, @channel and @everyone are never sent' })
        }
        const composed = composeText(item.text, item.mentions ?? [], directory.people)
        if (composed.unknown.length > 0) {
          fail('DR101', {
            path: '/items/mentions',
            reason: `${composed.unknown.join(', ')} is not a person of the chat workspace`,
          })
        }
        lines = [composed.parts]
      }
      const claimId = await run(ctx, (trx) => claim(trx, ctx, pr, headSha, dest.key, dest.label))
      const posted = await send(db, vault, ctx, claimId, dest.send, lines)
      results.push({
        pullRequest: item.pullRequest,
        to: item.to,
        outcome: 'posted',
        label: dest.label,
        url: posted.url,
      })
    } catch (err) {
      if (!(err instanceof DevRoundsError)) throw err
      results.push({
        pullRequest: item.pullRequest,
        to: item.to,
        outcome: 'error',
        code: err.code,
        message: err.message,
      })
    }
  }
  return { results }
}
