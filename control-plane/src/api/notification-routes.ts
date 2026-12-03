import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import type { Sessions } from '../executor/gateway.ts'
import { digestMessage } from '../flows/fluxo.ts'
import { markItemRead, markSourceRead, readDock } from '../notifications/dock.ts'
import { pushStatus, sendDigestPush, sendTestPush, subscribe, unsubscribe } from '../notifications/push.ts'
import { requestReview, reviewRequests } from '../notifications/review-request.ts'
import { platformPushFetch } from '../notifications/web-push.ts'
import type { Vault } from '../secrets/vault.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })
const Source = Type.String({ pattern: '^[a-z][a-z0-9-]{0,39}$' })

// The notification dock and a pull request's review request, per project (P5-T23). Reads are any member's; the
// writes (mark read, ask for review) are a human's, each checked by its service.
export const notificationRoutes: FastifyPluginAsyncTypebox<{
  db: Kysely<Database>
  vault: Vault
  sessions: Sessions
}> = async (app, { db, vault, sessions }) => {
  authenticateMembers(app, db)

  app.get('/notifications', { schema: { params: Type.Object({ key: Key }) } }, (r) =>
    readDock(db, vault, memberCtx(db, r), r.params.key),
  )

  app.post(
    '/notifications/:source/read',
    {
      schema: {
        params: Type.Object({ key: Key, source: Source }),
        headers: Headers,
        body: Type.Object({ item: Type.String({ minLength: 1, maxLength: 201 }) }, { additionalProperties: false }),
      },
    },
    (r, reply) =>
      mutateIdempotent(db, r, reply, (ctx) => markItemRead(db, vault, ctx, r.params.key, r.params.source, r.body.item)),
  )

  app.post(
    '/notifications/:source/read-all',
    { schema: { params: Type.Object({ key: Key, source: Source }), headers: Headers } },
    (r, reply) =>
      mutateIdempotent(db, r, reply, (ctx) => markSourceRead(db, vault, ctx, r.params.key, r.params.source)),
  )

  // The Fluxo home's "Enviar resumo agora" (P5-T80): the last 24 h to every human; a toast opens the web it came from.
  app.post('/fluxo/digest/send', { schema: { params: Type.Object({ key: Key }), headers: Headers } }, (r, reply) =>
    mutateIdempotent(db, r, reply, async (ctx) =>
      sendDigestPush(db, vault, ctx, await digestMessage(ctx, r.params.key), platformPushFetch, {
        sessions,
        origin: r.headers.origin ?? `http://${r.headers.host ?? '127.0.0.1'}`,
      }),
    ),
  )

  app.get('/pull-requests/:id/review-request', { schema: { params: Type.Object({ key: Key, id: Key }) } }, (r) =>
    reviewRequests(memberCtx(db, r), r.params.key, r.params.id),
  )

  app.post(
    '/pull-requests/:id/review-request',
    {
      schema: {
        params: Type.Object({ key: Key, id: Key }),
        headers: Headers,
        body: Type.Object(
          { conversation: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })) },
          { additionalProperties: false },
        ),
      },
    },
    (r, reply) =>
      mutateIdempotent(db, r, reply, (ctx) =>
        requestReview(db, vault, ctx, r.params.key, r.params.id, { conversation: r.body.conversation }),
      ),
  )
}

// Web push devices of the calling member (tenant-wide: a browser gets the tenant's notifications of every project).
export const pushRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; vault: Vault; sessions: Sessions }> = async (
  app,
  { db, vault, sessions },
) => {
  authenticateMembers(app, db)

  // The web's origin names the sender to the push services (VAPID `sub`) when it is https.
  app.get('/', (r) => pushStatus(db, vault, memberCtx(db, r), r.headers.origin ?? null))

  app.put(
    '/subscriptions',
    {
      schema: {
        headers: Headers,
        body: Type.Object(
          {
            endpoint: Type.String({ minLength: 1, maxLength: 2000 }),
            p256dh: Type.String({ minLength: 1, maxLength: 200 }),
            auth: Type.String({ minLength: 1, maxLength: 200 }),
            label: Type.String({ maxLength: 200 }),
          },
          { additionalProperties: false },
        ),
      },
    },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => subscribe(ctx, r.body)),
  )

  app.delete('/subscriptions/:id', { schema: { params: Type.Object({ id: Key }), headers: Headers } }, (r, reply) =>
    mutateIdempotent(db, r, reply, (ctx) => unsubscribe(ctx, r.params.id)),
  )

  app.post('/test', { schema: { headers: Headers } }, (r, reply) =>
    // The toast opens the web where the button was clicked; a call with no Origin (the CLI) gets loopback.
    mutateIdempotent(db, r, reply, (ctx) =>
      sendTestPush(db, vault, ctx, platformPushFetch, {
        sessions,
        origin: r.headers.origin ?? `http://${r.headers.host ?? '127.0.0.1'}`,
      }),
    ),
  )
}
