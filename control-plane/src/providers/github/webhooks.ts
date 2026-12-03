import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { PullRequestCi, PullRequestReview } from '../../db/schema.ts'
import type { HubIo } from '../../engines/hub/contract.ts'
import type {
  InstallationUpdate,
  KnownPull,
  PullUpdate,
  ReviewComment,
  SourceEvent,
  WebhookSource,
} from '../../engines/webhooks/contract.ts'
import { APP_EVENTS, APP_PERMISSIONS, appManifest, permissionDrift, registeredApp } from './app.ts'
import { rest } from './rest.ts'

// GitHub as a webhook source (engines/webhooks/contract.ts). Deliveries are signed with HMAC-SHA256 of the raw body
// under the App's webhook secret (`X-Hub-Signature-256: sha256=<hex>`); the secret is vault secret
// `github-webhook-secret` granted to provider `github`, the same value the relay holds. The delivery id is
// `X-GitHub-Delivery`, unique per delivery and kept on a redelivery, which is what makes dedup safe.
//
// What each subscribed event (app.ts APP_EVENTS) tells:
// - pull_request: the pull request's state (merged is a closed one with merged true), head, draft, mergeable, whether
//   it is behind its base, labels and page.
// - pull_request_review (submitted): approved or changes_requested; a plain comment review changes nothing.
// - pull_request_review_comment, pull_request_review_thread: that the pull request moved (fields thread, action); a
//   created or edited review comment is also read whole (author, body, path), for a patrol's review_comments source.
//   An edit counts only when its sender is the comment's author: a maintainer can edit anyone's comment, and the
//   stored comment must stay what its author (the reviewer a patrol trusts) wrote.
// - check_suite: one suite's result for its head sha, for each pull request GitHub lists on it. cancelled and stale are
//   superseded runs and forget the suite instead of failing the pull request. GitHub lists only pull requests whose
//   head is in the same repository; one from a fork gets its CI from the reconciliation.
// - check_run: only fields (name, conclusion); a suite carries the result.
// - push: fields ref and after; no pull request.
// - installation, installation_repositories (always sent to an App): the installation's permissions, events, repos.

export const WEBHOOK_SECRET = 'github-webhook-secret'
const SOURCE = 'github'

type Json = Record<string, unknown>
const obj = (value: unknown): Json => (typeof value === 'object' && value !== null ? (value as Json) : {})
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

function verify(body: Buffer, headers: Record<string, string>, secret: string): boolean {
  const given = headers['x-hub-signature-256'] ?? ''
  if (!/^sha256=[0-9a-f]{64}$/.test(given)) return false
  const expected = createHmac('sha256', secret).update(body).digest()
  return timingSafeEqual(Buffer.from(given.slice(7), 'hex'), expected)
}

/** sha256=<hex> of `body` under `secret`, as GitHub signs (and as a test's fake GitHub signs). */
export function signBody(body: Buffer | string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
}

const deliveryId = (headers: Record<string, string>) => {
  const id = headers['x-github-delivery']
  return id !== undefined && /^[A-Za-z0-9-]{1,100}$/.test(id) ? id : null
}

// A suite's result as the pull request's CI sees it; null forgets the suite (superseded, so not a failure).
function suiteResult(status: unknown, conclusion: unknown): PullRequestCi | null {
  if (status !== 'completed') return 'pending'
  if (['success', 'neutral', 'skipped'].includes(String(conclusion))) return 'success'
  if (['cancelled', 'stale'].includes(String(conclusion))) return null
  return 'failure'
}

function pullOf(pr: Json): PullUpdate {
  const head = obj(pr.head)
  const base = obj(pr.base)
  const update: PullUpdate = { number: Number(pr.number) }
  if (str(pr.title) !== undefined) update.title = str(pr.title)
  if (str(pr.state) !== undefined)
    update.state = pr.merged === true || pr.merged_at ? 'merged' : str(pr.state) === 'open' ? 'open' : 'closed'
  if (typeof pr.draft === 'boolean') update.draft = pr.draft
  if (str(head.ref) !== undefined) update.headRef = str(head.ref)
  if (str(head.sha) !== undefined) update.headSha = str(head.sha)
  if (str(base.ref) !== undefined) update.baseRef = str(base.ref)
  if ('mergeable' in pr) update.mergeable = typeof pr.mergeable === 'boolean' ? pr.mergeable : null
  // `behind` only when the base's protection asks the branch to be up to date; `unknown` (not computed yet, the usual
  // value right after a push) tells nothing. The list of open pull requests the reconciliation reads omits the field.
  const mergeState = str(pr.mergeable_state)
  if (mergeState !== undefined && mergeState !== 'unknown') update.behind = mergeState === 'behind'
  if (Array.isArray(pr.labels)) {
    update.labels = pr.labels
      .map((label) => str(obj(label).name))
      .filter((name): name is string => name !== undefined && name.length <= 100)
      .slice(0, 100)
  }
  const url = str(pr.html_url)
  if (url?.startsWith('https://') && url.length <= 2000) update.url = url
  if (str(pr.updated_at) !== undefined) update.sourceUpdatedAt = str(pr.updated_at)
  const openedAt = str(pr.created_at)
  if (openedAt !== undefined && !Number.isNaN(Date.parse(openedAt))) update.openedAt = openedAt
  // GitHub sets merge_commit_sha on open pull requests too (a test merge); only a merged one's is the commit on base.
  if (update.state === 'merged') {
    const mergedAt = str(pr.merged_at)
    if (mergedAt !== undefined && !Number.isNaN(Date.parse(mergedAt))) update.mergedAt = mergedAt
    const sha = str(pr.merge_commit_sha)
    if (sha !== undefined && /^[0-9a-f]{40}$/.test(sha)) update.mergeCommitSha = sha
  }
  return update
}

function installationOf(event: string, action: string | null, body: Json): InstallationUpdate | undefined {
  const inst = obj(body.installation)
  if (typeof inst.id !== 'number') return undefined
  const update: InstallationUpdate = { installationId: inst.id }
  if (event === 'installation') {
    const account = str(obj(inst.account).login)
    if (account !== undefined) update.account = account
    if (typeof inst.permissions === 'object' && inst.permissions !== null) {
      update.permissions = inst.permissions as Record<string, string>
    }
    if (Array.isArray(inst.events)) update.events = inst.events.map(String)
    const names = (list: unknown) => (Array.isArray(list) ? list.map((r) => String(obj(r).full_name)) : undefined)
    if (action === 'created') update.repos = { set: names(body.repositories) ?? [] }
    if (action === 'deleted') update.removed = true
    if (action === 'suspend') update.suspended = true
    if (action === 'unsuspend') update.suspended = false
  } else if (event === 'installation_repositories') {
    const names = (list: unknown) => (Array.isArray(list) ? list.map((r) => String(obj(r).full_name)) : [])
    update.repos = { add: names(body.repositories_added), remove: names(body.repositories_removed) }
  }
  return update
}

// A pull_request_review_comment's comment; undefined when a field the engine keys on is missing.
function reviewCommentOf(comment: Json, number: unknown): ReviewComment | undefined {
  const author = str(obj(comment.user).login)
  const createdAt = str(comment.created_at)
  if (typeof comment.id !== 'number' || typeof number !== 'number' || author === undefined || createdAt === undefined) {
    return undefined
  }
  return {
    id: String(comment.id),
    number,
    author,
    body: str(comment.body) ?? '',
    path: str(comment.path) ?? null,
    createdAt,
    updatedAt: str(comment.updated_at) ?? createdAt,
  }
}

function parse(headers: Record<string, string>, raw: unknown): SourceEvent {
  const body = obj(raw)
  const event = headers['x-github-event'] ?? 'unknown'
  const action = str(body.action) ?? null
  const repo = str(obj(body.repository).full_name) ?? null
  const fields: Record<string, string> = {}
  const sender = str(obj(body.sender).login)
  if (sender !== undefined) fields.sender = sender
  const pulls: PullUpdate[] = []
  const comments: ReviewComment[] = []
  switch (event) {
    case 'pull_request':
    case 'pull_request_review_comment':
    case 'pull_request_review_thread':
      if (typeof obj(body.pull_request).number === 'number') pulls.push(pullOf(obj(body.pull_request)))
      if (event === 'pull_request_review_comment' && (action === 'created' || action === 'edited')) {
        const comment = reviewCommentOf(obj(body.comment), obj(body.pull_request).number)
        if (comment && (action === 'created' || sender === comment.author)) comments.push(comment)
      }
      break
    case 'pull_request_review': {
      const pull = pullOf(obj(body.pull_request))
      const state = str(obj(body.review).state)?.toLowerCase()
      if (action === 'submitted' && (state === 'approved' || state === 'changes_requested')) {
        pull.review = state as PullRequestReview
      }
      if (state !== undefined) fields.review_state = state
      if (typeof obj(body.pull_request).number === 'number') pulls.push(pull)
      break
    }
    case 'check_suite': {
      const suite = obj(body.check_suite)
      const sha = str(suite.head_sha)
      const result = suiteResult(suite.status, suite.conclusion)
      fields.conclusion = str(suite.conclusion) ?? ''
      fields.suite_status = str(suite.status) ?? ''
      fields.check_app = str(obj(suite.app).slug) ?? ''
      for (const pr of Array.isArray(suite.pull_requests) ? suite.pull_requests : []) {
        const number = obj(pr).number
        if (typeof number !== 'number' || sha === undefined) continue
        pulls.push({ number, suites: { sha, results: { [String(suite.id)]: result } } })
      }
      break
    }
    case 'check_run': {
      const run = obj(body.check_run)
      fields.check_name = str(run.name) ?? ''
      fields.conclusion = str(run.conclusion) ?? ''
      for (const pr of Array.isArray(run.pull_requests) ? run.pull_requests : []) {
        if (typeof obj(pr).number === 'number') pulls.push({ number: obj(pr).number as number })
      }
      break
    }
    case 'push':
      fields.ref = str(body.ref) ?? ''
      fields.after = str(body.after) ?? ''
      break
  }
  const installation = installationOf(event, action, body)
  return {
    deliveryId: headers['x-github-delivery'] ?? '',
    event,
    action,
    repo,
    pulls: pulls.filter((pull) => Number.isInteger(pull.number) && pull.number > 0),
    ...(comments.length > 0 ? { comments } : {}),
    ...(installation ? { installation } : {}),
    fields,
  }
}

// --- Reconciliation -------------------------------------------------------------------------------------------------

// One page: a repository with more open pull requests than this has its oldest ones left to the deliveries.
const OPEN_PAGE = 100

const ciOf = (results: Record<string, PullRequestCi>) => {
  const values = Object.values(results)
  if (values.includes('failure')) return 'failure'
  if (values.length === 0 || values.includes('pending')) return 'pending'
  return 'success'
}

async function suitesOf(io: HubIo, repo: string, sha: string): Promise<Record<string, PullRequestCi>> {
  const body = obj(
    await rest(io, repo, { method: 'GET', path: `/repos/${repo}/commits/${sha}/check-suites?per_page=100` }),
  )
  const results: Record<string, PullRequestCi> = {}
  for (const suite of Array.isArray(body.check_suites) ? body.check_suites : []) {
    const s = obj(suite)
    const result = suiteResult(s.status, s.conclusion)
    if (result !== null) results[String(s.id)] = result
  }
  return results
}

// A delivery id for a made-up event, from the state it describes: two passes over one change make one delivery.
function reconcileId(repo: string, event: string, action: string, pull: PullUpdate): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        repo,
        event,
        action,
        pull.number,
        pull.state,
        pull.headSha,
        pull.sourceUpdatedAt,
        pull.suites,
        pull.mergeable,
        pull.behind,
      ]),
    )
    .digest('hex')
  return `reconcile-${digest.slice(0, 40)}`
}

function made(
  repo: string,
  event: string,
  action: string,
  pull: PullUpdate,
  fields: Record<string, string> = {},
): SourceEvent {
  return {
    deliveryId: reconcileId(repo, event, action, pull),
    event,
    action,
    repo,
    pulls: [pull],
    fields: { ...fields, origin: 'reconcile' },
  }
}

/**
 * The events GitHub would have sent for what changed since `known`: a pull request now closed or merged
 * (pull_request closed), a new head (synchronize), a new one (opened), another change (edited), and a CI result that
 * changed (check_suite completed with the aggregate as conclusion, or requested while pending). Every open pull
 * request costs one check-suites request per pass.
 */
async function reconcile(io: HubIo, repo: string, known: KnownPull[]): Promise<SourceEvent[]> {
  const open = (await rest(io, repo, {
    method: 'GET',
    path: `/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=${OPEN_PAGE}`,
  })) as Json[]
  const byNumber = new Map(known.map((pull) => [pull.number, pull]))
  const events: SourceEvent[] = []
  const seen = new Set<number>()
  for (const pr of Array.isArray(open) ? open : []) {
    const pull = pullOf(pr)
    seen.add(pull.number)
    const before = byNumber.get(pull.number)
    if (pull.headSha === undefined) continue
    // The list leaves `mergeable` out and a delivery carries null while GitHub works it out (F-0051), so a pull request
    // without a stored answer is read on its own: the read also starts GitHub's computation, and a later pass stores
    // the answer when this one still gets null.
    let mergeChanged = false
    if (before === undefined || before.mergeable === null || before.headSha !== pull.headSha) {
      const one = pullOf(obj(await rest(io, repo, { method: 'GET', path: `/repos/${repo}/pulls/${pull.number}` })))
      if (one.mergeable !== undefined) pull.mergeable = one.mergeable
      if (one.behind !== undefined) pull.behind = one.behind
      mergeChanged = before !== undefined && pull.mergeable != null && pull.mergeable !== before.mergeable
    }
    const results = await suitesOf(io, repo, pull.headSha)
    const suites = { sha: pull.headSha, results, replace: true }
    const moved =
      before === undefined
        ? 'opened'
        : before.headSha !== pull.headSha
          ? 'synchronize'
          : before.state !== 'open'
            ? 'reopened'
            : null
    const newer =
      before?.sourceUpdatedAt == null ||
      (pull.sourceUpdatedAt !== undefined && Date.parse(pull.sourceUpdatedAt) > Date.parse(before.sourceUpdatedAt))
    if (moved !== null || newer || mergeChanged) events.push(made(repo, 'pull_request', moved ?? 'edited', pull))
    const ci = ciOf(results)
    const ciBefore = before === undefined || moved === 'synchronize' ? null : ciOf(before.ciSuites)
    if (ci !== ciBefore && !(ci === 'pending' && ciBefore === null)) {
      const action = ci === 'pending' ? 'requested' : 'completed'
      events.push(
        made(repo, 'check_suite', action, { number: pull.number, suites }, { conclusion: ci === 'pending' ? '' : ci }),
      )
    } else if (JSON.stringify(results) !== JSON.stringify(before?.ciSuites ?? {})) {
      // Same aggregate, other suites: keep the stored set right without firing a CI trigger.
      events.push(made(repo, 'pull_request', 'edited', { number: pull.number, suites }))
    }
  }
  // Known open pull requests GitHub no longer lists as open: closed or merged while a delivery was lost.
  for (const before of known) {
    if (before.state !== 'open' || seen.has(before.number)) continue
    const pull = pullOf(obj(await rest(io, repo, { method: 'GET', path: `/repos/${repo}/pulls/${before.number}` })))
    if (pull.state !== 'open') events.push(made(repo, 'pull_request', 'closed', pull))
  }
  return events
}

export const githubWebhooks: WebhookSource = {
  id: SOURCE,
  secret: WEBHOOK_SECRET,
  verify,
  deliveryId,
  parse,
  reconcile,
  app: {
    permissions: APP_PERMISSIONS,
    events: APP_EVENTS,
    manifest: appManifest,
    drift: permissionDrift,
    registered: registeredApp,
  },
}
