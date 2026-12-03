import { type Static, Type } from '@sinclair/typebox'
import { type Kysely, sql } from 'kysely'
import type { Database, DeliveryOrigin, FlowRunState, PullRequestState, TaskState } from '../../db/schema.ts'
import { fail } from '../../errors/error.ts'
import { type Ctx, findProject, run, type TenantCtx, type Trx } from '../../planning/resolve.ts'
import { isUuid } from '../../runs/view.ts'
import type { Vault } from '../../secrets/vault.ts'
import { validate } from '../../validate.ts'
import { providerSettings } from '../hub/settings.ts'
import { findHubProvider, findWebhookSource, listWebhookRelays, listWebhookSources } from '../registry.ts'
import type { ReviewDetail } from './contract.ts'
import { intakeIo } from './io.ts'
import { OVERDUE_INTERVALS, OVERDUE_MIN_MS, PULL_EVERY_MS, RECONCILE_EVERY_MS } from './loop.ts'

// What the webhook intake shows and the one decision a human makes about it, which project a repository belongs to.
// Read by `devrounds webhook ...`, `devrounds vcs ...` and the PR panel (P4 design §3.G); nothing here returns a
// delivery's body or a secret.

export type DeliveryView = {
  id: string
  provider: string
  deliveryId: string
  origin: DeliveryOrigin
  event: string
  action: string | null
  repo: string | null
  project: string | null
  signatureOk: boolean
  receivedAt: string
  pulledAt: string
  processedAt: string | null
  note: string | null
  fires: { trigger: string; subject: string; outcome: string; flowRun: string | null; errorCode: string | null }[]
}

export type DeliveryFilter = { event?: string; repo?: string; limit: number }

/** The tenant's stored deliveries, newest first, with what each fired. */
export function listDeliveries(ctx: TenantCtx, filter: DeliveryFilter): Promise<DeliveryView[]> {
  return run(ctx, async (trx) => {
    const rows = await trx
      .selectFrom('webhook_deliveries as d')
      .leftJoin('projects as p', 'p.id', 'd.project_id')
      .select([
        'd.id',
        'd.provider',
        'd.delivery_id',
        'd.origin',
        'd.event',
        'd.action',
        'd.repo',
        'p.key as project',
        'd.signature_ok',
        'd.received_at',
        'd.pulled_at',
        'd.processed_at',
        'd.note',
      ])
      .$if(filter.event !== undefined, (q) => q.where('d.event', '=', filter.event as string))
      .$if(filter.repo !== undefined, (q) => q.where('d.repo', '=', filter.repo as string))
      .orderBy('d.pulled_at', 'desc')
      .orderBy('d.id', 'desc')
      .limit(filter.limit)
      .execute()
    const fires =
      rows.length === 0
        ? []
        : await trx
            .selectFrom('trigger_fires as f')
            .innerJoin('triggers as t', 't.id', 'f.trigger_id')
            .select(['f.delivery_id', 't.key', 'f.subject', 'f.outcome', 'f.flow_run_id', 'f.error_code'])
            .where(
              'f.delivery_id',
              'in',
              rows.map((r) => r.id),
            )
            .orderBy('f.at')
            .execute()
    const iso = (at: Date | string | null) => (at === null ? null : new Date(at).toISOString())
    return rows.map((r) => ({
      id: r.id,
      provider: r.provider,
      deliveryId: r.delivery_id,
      origin: r.origin,
      event: r.event,
      action: r.action,
      repo: r.repo,
      project: r.project,
      signatureOk: r.signature_ok,
      receivedAt: new Date(r.received_at).toISOString(),
      pulledAt: new Date(r.pulled_at).toISOString(),
      processedAt: iso(r.processed_at),
      note: r.note,
      fires: fires
        .filter((f) => f.delivery_id === r.id)
        .map((f) => ({
          trigger: f.key,
          subject: f.subject,
          outcome: f.outcome,
          flowRun: f.flow_run_id,
          errorCode: f.error_code,
        })),
    }))
  })
}

type PassView = {
  at: string | null
  okAt: string | null
  error: { code: string; data: Record<string, unknown> } | null
  /** Seconds between passes of serve's loop. */
  everyS: number
  /** The last pass is older than OVERDUE_INTERVALS periods (OVERDUE_MIN_MS at least): the loop or serve has stopped. */
  overdue: boolean
}

export type WebhookStatusView = {
  relays: { provider: string; enabled: boolean; configured: boolean }[]
  pull: PassView
  reconcile: PassView
  deliveries24h: number
  unverified24h: number
}

/** Whether the tenant's intake works: its relays, the last pull and reconciliation, and the last day's deliveries. */
export function webhookStatus(ctx: TenantCtx): Promise<WebhookStatusView> {
  return run(ctx, async (trx) => {
    const relays = []
    for (const relay of listWebhookRelays()) {
      const settings = await providerSettings(trx, relay)
      relays.push({
        provider: relay.manifest.id,
        enabled: settings.enabled,
        configured: (relay.notReady?.(settings.config) ?? null) === null,
      })
    }
    const status = await trx.selectFrom('webhook_status').selectAll().executeTakeFirst()
    const counts = await trx
      .selectFrom('webhook_deliveries')
      .select([
        sql<string>`count(*)`.as('all'),
        sql<string>`count(*) filter (where not signature_ok)`.as('unverified'),
        sql<Date>`now()`.as('now'),
      ])
      .where('pulled_at', '>', sql<Date>`now() - interval '24 hours'`)
      .executeTakeFirstOrThrow()
    const iso = (at: Date | string | null | undefined) => (at ? new Date(at).toISOString() : null)
    const now = new Date(counts.now).getTime()
    const pass = (p: 'pull' | 'reconcile', everyMs: number): PassView => {
      const at = iso(status?.[`last_${p}_at`])
      return {
        at,
        okAt: iso(status?.[`last_${p}_ok_at`]),
        error: (status?.[`last_${p}_error`] as PassView['error'] | undefined) ?? null,
        everyS: everyMs / 1000,
        // Never having run is not overdue: a tenant with no relay or no linked repository has no pass to run.
        overdue: at !== null && now - new Date(at).getTime() > Math.max(OVERDUE_INTERVALS * everyMs, OVERDUE_MIN_MS),
      }
    }
    return {
      relays,
      pull: pass('pull', PULL_EVERY_MS),
      reconcile: pass('reconcile', RECONCILE_EVERY_MS),
      deliveries24h: Number(counts.all),
      unverified24h: Number(counts.unverified),
    }
  })
}

const Repo = Type.String({ pattern: '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$' })

export const RepoLinkInput = Type.Object(
  {
    provider: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' }),
    repo: Repo,
    project: Type.String({ minLength: 1, maxLength: 200 }),
  },
  { additionalProperties: false },
)

export type RepoLinkInput = Static<typeof RepoLinkInput>

export type RepoView = {
  provider: string
  repo: string
  project: string
  linkedBy: string
  installation: { id: string; account: string | null; suspended: boolean; extra: string[]; missing: string[] } | null
  openPulls: number
}

/**
 * Links repository `repo` of webhook source `provider` to project `project`: its events are applied and routed there
 * from now on (an earlier link is replaced). Human only (DR453): it decides whose flows the repository's events start.
 */
export function linkRepo(ctx: Ctx, i: RepoLinkInput): Promise<RepoView> {
  validate(RepoLinkInput, i)
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'link a repository' })
  if (!findWebhookSource(i.provider)) fail('DR201', { kind: 'provider', key: i.provider })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, i.project)
    await trx
      .insertInto('vcs_repos')
      .values({
        tenant_id: ctx.tenantId,
        provider: i.provider,
        repo: i.repo,
        project_id: project.id,
        created_by: ctx.actor.id,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'provider', 'repo']).doUpdateSet({ project_id: project.id, created_by: ctx.actor.id }),
      )
      .execute()
    const views = await repoViews({ ...ctx, trx })
    return views.find((v) => v.provider === i.provider && v.repo === i.repo) as RepoView
  })
}

/** Every linked repository with its project, the installation that covers it and how it drifts from the manifest. */
export function repoViews(ctx: TenantCtx): Promise<RepoView[]> {
  return run(ctx, async (trx) => {
    const rows = await trx
      .selectFrom('vcs_repos as r')
      .innerJoin('projects as p', 'p.id', 'r.project_id')
      .innerJoin('members as m', 'm.id', 'r.created_by')
      .select(['r.provider', 'r.repo', 'p.key as project', 'm.name as linked_by'])
      .select((eb) =>
        eb
          .selectFrom('pull_requests as pr')
          .select((e) => e.fn.countAll<string>().as('n'))
          .whereRef('pr.provider', '=', 'r.provider')
          .whereRef('pr.repo', '=', 'r.repo')
          .where('pr.state', '=', 'open')
          .as('open'),
      )
      .orderBy('r.provider')
      .orderBy('r.repo')
      .execute()
    const views: RepoView[] = []
    for (const r of rows) {
      const inst = await trx
        .selectFrom('vcs_installations')
        .select(['installation_id', 'account', 'suspended', 'permissions'])
        .where('provider', '=', r.provider)
        .where('removed', '=', false)
        .where(sql<boolean>`${r.repo} = any(repos)`)
        .orderBy('updated_at', 'desc')
        .executeTakeFirst()
      const drift = inst
        ? (findWebhookSource(r.provider)?.app?.drift(inst.permissions as Record<string, string>) ?? {
            extra: [],
            missing: [],
          })
        : null
      views.push({
        provider: r.provider,
        repo: r.repo,
        project: r.project,
        linkedBy: r.linked_by,
        installation:
          inst && drift
            ? { id: String(inst.installation_id), account: inst.account, suspended: inst.suspended, ...drift }
            : null,
        openPulls: Number(r.open ?? 0),
      })
    }
    return views
  })
}

export type PullRequestFlowRun = {
  id: string
  flow: string
  state: FlowRunState
  startedAt: string
  endedAt: string | null
}

export type PullRequestView = {
  id: string
  provider: string
  repo: string
  number: number
  title: string | null
  state: PullRequestState
  draft: boolean | null
  headRef: string | null
  headSha: string | null
  baseRef: string | null
  ci: string | null
  // The current head's check suites by result; ci is their aggregate.
  checks: { success: number; failure: number; pending: number }
  review: string | null
  mergeable: boolean | null
  behind: boolean | null
  labels: string[]
  url: string | null
  task: string | null
  taskTitle: string | null
  taskState: TaskState | null
  // The flow runs of this pull request (source key `<provider>:<repo>#<number>`, as a trigger starts them) and of its
  // task, newest first, at most FLOW_RUNS_SHOWN.
  flowRuns: PullRequestFlowRun[]
  // The stored event that last changed the row.
  lastEvent: { event: string; action: string | null; origin: DeliveryOrigin } | null
  sourceUpdatedAt: string | null
  lastEventAt: string
  // The newest review request posted to Slack for any head (notifications/review-request.ts): the PRs list's "Slack"
  // column and its "Sem RFR" filter.
  lastReviewPost: ReviewPostView | null
  // Every destination posted to, newest first (at most REVIEW_POSTS_SHOWN): the PR detail's Slack card and the
  // composer's "já publicado" guard.
  reviewPosts: ReviewPostView[]
  // Kody, threads, reviewers, failing checks and head time as the last reconciliation read them; null before it.
  detail: ReviewDetail | null
}

// `label` is `#canal` or `@Nome` as it was when posted (null before 0067); `conversation` the destination ref.
export type ReviewPostView = { conversation: string; label: string | null; url: string | null; postedAt: string }

export type PullRequestFilter = { state?: PullRequestState | 'all'; repo?: string; limit: number }

const FLOW_RUNS_SHOWN = 5
const REVIEW_POSTS_SHOWN = 10

/** A pull request's trigger subject (triggers.ts routeEvent): the source key of the flow runs a trigger starts for it. */
const subjectOf = (pr: { provider: string; repo: string; number: number }) => `${pr.provider}:${pr.repo}#${pr.number}`

function pullRequestRows(trx: Trx, projectId: string) {
  return trx
    .selectFrom('pull_requests as pr')
    .leftJoin('tasks as t', 't.id', 'pr.task_id')
    .leftJoin('webhook_deliveries as d', 'd.id', 'pr.last_delivery_id')
    .selectAll('pr')
    .select(['t.key as task', 't.title as task_title', 't.state as task_state'])
    .select(['d.event as last_event', 'd.action as last_action', 'd.origin as last_origin'])
    .where('pr.project_id', '=', projectId)
}

type PullRequestRow = Awaited<ReturnType<ReturnType<typeof pullRequestRows>['execute']>>[number]

async function pullRequestViews(trx: Trx, projectId: string, rows: PullRequestRow[]): Promise<PullRequestView[]> {
  const subjects = rows.map(subjectOf)
  const taskIds = [...new Set(rows.flatMap((r) => (r.task_id === null ? [] : [r.task_id])))]
  const runs =
    rows.length === 0
      ? []
      : await trx
          .selectFrom('flow_runs')
          .select(['id', 'flow_key', 'state', 'task_id', 'source_key', 'started_at', 'ended_at'])
          .where('project_id', '=', projectId)
          .where((eb) =>
            eb.or([eb('source_key', 'in', subjects), ...(taskIds.length > 0 ? [eb('task_id', 'in', taskIds)] : [])]),
          )
          .orderBy('started_at', 'desc')
          .orderBy('id', 'desc')
          // Bounded: a task with a long history must not slow the list down, and a row shows only its newest runs.
          .limit(rows.length * FLOW_RUNS_SHOWN * 4)
          .execute()
  const posts =
    rows.length === 0
      ? []
      : await trx
          .selectFrom('pull_request_review_posts')
          .select(['pull_request_id', 'conversation', 'label', 'url', 'posted_at'])
          .where(
            'pull_request_id',
            'in',
            rows.map((r) => r.id),
          )
          .where('posted_at', 'is not', null)
          .orderBy('posted_at', 'desc')
          .execute()
  const iso = (at: Date | string | null) => (at === null ? null : new Date(at).toISOString())
  return rows.map((r) => {
    const mine = posts.filter((p) => p.pull_request_id === r.id).slice(0, REVIEW_POSTS_SHOWN)
    const reviewPosts = mine.map((p) => ({
      conversation: p.conversation,
      label: p.label,
      url: p.url,
      postedAt: new Date(p.posted_at as Date).toISOString(),
    }))
    const subject = subjectOf(r)
    const suites = Object.values((r.ci_suites ?? {}) as Record<string, string>)
    const count = (result: string) => suites.filter((s) => s === result).length
    return {
      id: r.id,
      provider: r.provider,
      repo: r.repo,
      number: r.number,
      title: r.title,
      state: r.state,
      draft: r.draft,
      headRef: r.head_ref,
      headSha: r.head_sha,
      baseRef: r.base_ref,
      ci: r.ci,
      checks: { success: count('success'), failure: count('failure'), pending: count('pending') },
      review: r.review,
      mergeable: r.mergeable,
      behind: r.behind,
      labels: r.labels,
      url: r.url,
      task: r.task,
      taskTitle: r.task_title,
      taskState: r.task_state,
      flowRuns: runs
        .filter((f) => f.source_key === subject || (r.task_id !== null && f.task_id === r.task_id))
        .slice(0, FLOW_RUNS_SHOWN)
        .map((f) => ({
          id: f.id,
          flow: f.flow_key,
          state: f.state,
          startedAt: new Date(f.started_at).toISOString(),
          endedAt: iso(f.ended_at),
        })),
      lastEvent:
        r.last_event === null || r.last_origin === null
          ? null
          : { event: r.last_event, action: r.last_action, origin: r.last_origin },
      sourceUpdatedAt: iso(r.source_updated_at),
      lastEventAt: new Date(r.last_event_at).toISOString(),
      lastReviewPost: reviewPosts[0] ?? null,
      reviewPosts,
      detail: (r.review_detail ?? null) as ReviewDetail | null,
    }
  })
}

/**
 * The project's pull requests by state (default open, `all` for any) and repository, most recently changed first: the
 * PR panel's data.
 */
export function listPullRequests(
  ctx: TenantCtx,
  projectKey: string,
  opts: PullRequestFilter,
): Promise<PullRequestView[]> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const state = opts.state ?? 'open'
    const rows = await pullRequestRows(trx, project.id)
      .$if(state !== 'all', (q) => q.where('pr.state', '=', state as PullRequestState))
      .$if(opts.repo !== undefined, (q) => q.where('pr.repo', '=', opts.repo as string))
      .orderBy('pr.last_event_at', 'desc')
      .orderBy('pr.id', 'desc')
      .limit(opts.limit)
      .execute()
    return pullRequestViews(trx, project.id, rows)
  })
}

/** Pull request `id` of the project, whatever its state (DR201 when the project has none by that id). */
export function getPullRequest(ctx: TenantCtx, projectKey: string, id: string): Promise<PullRequestView> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = isUuid(id)
      ? await pullRequestRows(trx, project.id).where('pr.id', '=', id).executeTakeFirst()
      : undefined
    if (!row) fail('DR201', { kind: 'pull request', key: id })
    const [view] = await pullRequestViews(trx, project.id, [row])
    return view
  })
}

export type AppView = {
  provider: string
  manifest: unknown
  registered: {
    slug: string
    extra: string[]
    missing: string[]
    events: { extra: string[]; missing: string[] }
  } | null
}

/**
 * Source `provider`'s app manifest with its webhook at `webhookUrl` and, with `check`, how the app the host registered
 * differs from it (the provider's config and secrets: DR315, DR201, DR403 or DR506 when they are not set up).
 */
export async function appView(
  db: Kysely<Database>,
  vault: Vault,
  tenantId: string,
  i: { provider: string; webhookUrl: string; name: string; url: string; check: boolean },
): Promise<AppView> {
  const source = findWebhookSource(i.provider)
  const app = source?.app ?? fail('DR201', { kind: 'app', key: i.provider })
  const manifest = app.manifest({ name: i.name, url: i.url, webhookUrl: i.webhookUrl })
  if (!i.check) return { provider: i.provider, manifest, registered: null }
  const provider = findHubProvider(i.provider) ?? fail('DR201', { kind: 'provider', key: i.provider })
  const { io } = await intakeIo(db, vault, tenantId, provider, 'app-check')
  const live = await app.registered(io)
  const events = {
    extra: live.events.filter((e) => !app.events.includes(e)).sort(),
    missing: app.events.filter((e) => !live.events.includes(e)).sort(),
  }
  return { provider: i.provider, manifest, registered: { slug: live.slug, ...app.drift(live.permissions), events } }
}

/** The webhook sources with an app manifest, for a DR101 that lists them. */
export function appProviders(): string[] {
  return listWebhookSources()
    .filter((s) => s.app)
    .map((s) => s.id)
}
