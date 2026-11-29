import { type Static, Type } from '@sinclair/typebox'
import { type Kysely, sql } from 'kysely'
import type { Database, DeliveryOrigin, PullRequestState } from '../../db/schema.ts'
import { fail } from '../../errors/error.ts'
import { type Ctx, findProject, run, type TenantCtx } from '../../planning/resolve.ts'
import type { Vault } from '../../secrets/vault.ts'
import { validate } from '../../validate.ts'
import { providerSettings } from '../hub/settings.ts'
import { findHubProvider, findWebhookSource, listWebhookRelays, listWebhookSources } from '../registry.ts'
import { intakeIo } from './io.ts'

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
      .select([sql<string>`count(*)`.as('all'), sql<string>`count(*) filter (where not signature_ok)`.as('unverified')])
      .where('pulled_at', '>', sql<Date>`now() - interval '24 hours'`)
      .executeTakeFirstOrThrow()
    const iso = (at: Date | string | null | undefined) => (at ? new Date(at).toISOString() : null)
    const pass = (p: 'pull' | 'reconcile'): PassView => ({
      at: iso(status?.[`last_${p}_at`]),
      okAt: iso(status?.[`last_${p}_ok_at`]),
      error: (status?.[`last_${p}_error`] as PassView['error'] | undefined) ?? null,
    })
    return {
      relays,
      pull: pass('pull'),
      reconcile: pass('reconcile'),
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

export type PullRequestView = {
  provider: string
  repo: string
  number: number
  title: string | null
  state: PullRequestState
  draft: boolean | null
  headRef: string | null
  headSha: string | null
  ci: string | null
  review: string | null
  mergeable: boolean | null
  task: string | null
  lastEventAt: string
}

/** The project's pull requests by state (default open), most recently changed first: the PR panel's data. */
export function listPullRequests(
  ctx: TenantCtx,
  projectKey: string,
  opts: { state?: PullRequestState; limit: number },
): Promise<PullRequestView[]> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await trx
      .selectFrom('pull_requests as pr')
      .leftJoin('tasks as t', 't.id', 'pr.task_id')
      .selectAll('pr')
      .select('t.key as task')
      .where('pr.project_id', '=', project.id)
      .where('pr.state', '=', opts.state ?? 'open')
      .orderBy('pr.last_event_at', 'desc')
      .limit(opts.limit)
      .execute()
    return rows.map((r) => ({
      provider: r.provider,
      repo: r.repo,
      number: r.number,
      title: r.title,
      state: r.state,
      draft: r.draft,
      headRef: r.head_ref,
      headSha: r.head_sha,
      ci: r.ci,
      review: r.review,
      mergeable: r.mergeable,
      task: r.task,
      lastEventAt: new Date(r.last_event_at).toISOString(),
    }))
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
