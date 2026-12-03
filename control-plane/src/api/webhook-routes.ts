import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { pollUserLogin, startUserLogin } from '../engines/credentials/service.ts'
import {
  MERGE_METHODS,
  mergePullRequest,
  pullRequestConflicts,
  startPullRequestRound,
} from '../engines/webhooks/merge.ts'
import {
  appView,
  getPullRequest,
  linkRepo,
  listDeliveries,
  listPullRequests,
  type PullRequestFilter,
  RepoLinkInput,
  repoViews,
  webhookStatus,
} from '../engines/webhooks/service.ts'
import {
  fireTriggerNow,
  getTrigger,
  listTriggers,
  putTrigger,
  setTriggerEnabled,
} from '../engines/webhooks/triggers.ts'
import type { Vault } from '../secrets/vault.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Id = Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })
const Limit = Type.Optional(Type.Integer({ minimum: 1, maximum: 200 }))

// What the webhook intake stored and the code host's state it keeps (engines/webhooks/service.ts). There is no route a
// code host delivers to: deliveries reach the control plane only by its own pull from the relay (engines/webhooks/
// loop.ts), so nothing here is reachable without a member's session or key.
export const webhookRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; vault: Vault }> = async (
  app,
  { db, vault },
) => {
  authenticateMembers(app, db)

  app.get(
    '/webhooks/deliveries',
    {
      schema: {
        querystring: Type.Object(
          { event: Type.Optional(Key), repo: Type.Optional(Key), limit: Limit },
          { additionalProperties: false },
        ),
      },
    },
    async (r) => ({
      deliveries: await listDeliveries(memberCtx(db, r), {
        event: r.query.event,
        repo: r.query.repo,
        limit: r.query.limit ?? 50,
      }),
    }),
  )

  app.get('/webhooks/status', async (r) => webhookStatus(memberCtx(db, r)))

  app.get('/vcs/repos', async (r) => ({ repos: await repoViews(memberCtx(db, r)) }))

  app.put('/vcs/repos', { schema: { headers: Headers, body: RepoLinkInput } }, (r, reply) =>
    mutateIdempotent(db, r, reply, async (ctx) => ({ repo: await linkRepo(ctx, r.body) })),
  )

  // A human member's login to the code host (engines/credentials): the first call returns the code to approve in a
  // browser, the second (repeated at the returned interval) stores the token in the vault once it is approved.
  app.post(
    '/vcs/login',
    {
      schema: {
        headers: Headers,
        body: Type.Object({ provider: Type.Optional(Id) }, { additionalProperties: false }),
      },
    },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => startUserLogin(ctx, vault, r.body.provider ?? 'github')),
  )

  app.post(
    '/vcs/login/:login',
    {
      schema: { params: Type.Object({ login: Type.String({ pattern: '^drl_[A-Za-z0-9_-]{22}$' }) }), headers: Headers },
    },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => pollUserLogin(ctx, vault, r.params.login)),
  )

  // `check` reads the registered app from the host with the provider's credentials; without it nothing leaves.
  app.get(
    '/vcs/app',
    {
      schema: {
        querystring: Type.Object(
          {
            provider: Type.Optional(Id),
            webhook_url: Type.String({ pattern: '^https://', maxLength: 2000 }),
            name: Type.Optional(Type.String({ minLength: 1, maxLength: 34 })),
            url: Type.Optional(Type.String({ pattern: '^https://', maxLength: 2000 })),
            check: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (r) =>
      appView(db, vault, memberCtx(db, r).tenantId, {
        provider: r.query.provider ?? 'github',
        webhookUrl: r.query.webhook_url,
        name: r.query.name ?? 'DevRounds',
        url: r.query.url ?? r.query.webhook_url,
        check: r.query.check ?? false,
      }),
  )
}

// One project's triggers and pull requests (P4 design §3.G). A trigger document is checked by putTrigger, so a problem
// is DR101 with its path in the document rather than a schema error of the route. The conflict map and the merge go
// through the code host's provider (engines/webhooks/merge.ts): both are a human member's.
export const projectWebhookRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; vault: Vault }> = async (
  app,
  { db, vault },
) => {
  authenticateMembers(app, db)

  app.post(
    '/triggers',
    { schema: { params: Type.Object({ key: Key }), headers: Headers, body: Type.Unknown() } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => putTrigger(ctx, r.params.key, r.body)),
  )

  app.get('/triggers', { schema: { params: Type.Object({ key: Key }) } }, async (r) => ({
    triggers: await listTriggers(memberCtx(db, r), r.params.key),
  }))

  // Pause or resume only, nothing else of the trigger; resuming makes its runs act as the caller (setTriggerEnabled).
  app.post(
    '/triggers/:trigger/enabled',
    {
      schema: {
        params: Type.Object({ key: Key, trigger: Key }),
        headers: Headers,
        body: Type.Object({ enabled: Type.Boolean() }, { additionalProperties: false }),
      },
    },
    (r, reply) =>
      mutateIdempotent(db, r, reply, (ctx) => setTriggerEnabled(ctx, r.params.key, r.params.trigger, r.body.enabled)),
  )

  // One trigger with its newest fires, for the web's triggers page (P5-T41); setting one stays `trigger set`.
  app.get(
    '/triggers/:trigger',
    {
      schema: {
        params: Type.Object({ key: Key, trigger: Key }),
        querystring: Type.Object(
          { limit: Limit, days: Type.Optional(Type.Integer({ minimum: 1, maximum: 90 })) },
          { additionalProperties: false },
        ),
      },
    },
    async (r) => getTrigger(memberCtx(db, r), r.params.key, r.params.trigger, r.query.limit ?? 50, r.query.days ?? 14),
  )

  // "Disparar agora": the trigger once more for its newest event's subject (fireTriggerNow), a human's click.
  app.post(
    '/triggers/:trigger/fire',
    { schema: { params: Type.Object({ key: Key, trigger: Key }), headers: Headers } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => fireTriggerNow(ctx, r.params.key, r.params.trigger)),
  )

  app.get(
    '/pull-requests',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object(
          {
            state: Type.Optional(Type.Union(['open', 'closed', 'merged', 'all'].map((s) => Type.Literal(s)))),
            repo: Type.Optional(Key),
            limit: Limit,
          },
          { additionalProperties: false },
        ),
      },
    },
    async (r) => ({
      pullRequests: await listPullRequests(memberCtx(db, r), r.params.key, {
        state: r.query.state as PullRequestFilter['state'],
        repo: r.query.repo,
        limit: r.query.limit ?? 50,
      }),
    }),
  )

  app.get('/pull-requests/:id', { schema: { params: Type.Object({ key: Key, id: Key }) } }, async (r) => ({
    pullRequest: await getPullRequest(memberCtx(db, r), r.params.key, r.params.id),
  }))

  app.get(
    '/pull-request-conflicts',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object({ repo: Type.Optional(Key) }, { additionalProperties: false }),
      },
    },
    (r) => pullRequestConflicts(db, vault, memberCtx(db, r), r.params.key, { repo: r.query.repo }),
  )

  app.post(
    '/pull-requests/:id/merge',
    {
      schema: {
        params: Type.Object({ key: Key, id: Key }),
        headers: Headers,
        body: Type.Object(
          {
            method: Type.Union(MERGE_METHODS.map((m) => Type.Literal(m))),
            sha: Type.String({ pattern: '^[0-9a-f]{40}$' }),
          },
          { additionalProperties: false },
        ),
      },
    },
    (r, reply) =>
      mutateIdempotent(db, r, reply, (ctx) =>
        mergePullRequest(db, vault, ctx, r.params.key, r.params.id, { method: r.body.method, sha: r.body.sha }),
      ),
  )

  app.post(
    '/pull-requests/:id/round',
    { schema: { params: Type.Object({ key: Key, id: Key }), headers: Headers } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => startPullRequestRound(ctx, r.params.key, r.params.id)),
  )
}
