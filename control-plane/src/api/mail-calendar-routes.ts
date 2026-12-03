import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { MAIL_CHANGES } from '../engines/mail-calendar/contract.ts'
import {
  changeThread,
  disconnect,
  finishConsent,
  forwardThread,
  listEvents,
  listMailboxes,
  listThreads,
  MAX_REPLY_CHARS,
  mailCalendarStatus,
  readThread,
  replyToThread,
  startConsent,
} from '../engines/mail-calendar/service.ts'
import type { Vault } from '../secrets/vault.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Id = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Type.String({ minLength: 1, maxLength: 200 })) })
const Thread = Type.Object({ id: Id })
const Instant = Type.Integer({ minimum: 0, maximum: 8_640_000_000_000_000 })

// Mail and calendar from the web (engines/mail-calendar): the Mail and Calendar screens and the dock. Reads are any
// member's; the consent, the disconnect and every change to the mailbox are a human's (DR453), checked by the service.
export const mailCalendarRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; vault: Vault }> = async (
  app,
  { db, vault },
) => {
  authenticateMembers(app, db)

  app.get('/', (request) => mailCalendarStatus(memberCtx(db, request)))

  // The browser goes to the answer's `url`; the provider sends it back to the callback below, then to the origin the
  // request came from when it is one the web view is served from (else the control plane's own page).
  app.post('/consent', { schema: { headers: Headers } }, (request, reply) => {
    const origin = request.headers.origin
    const returnTo = origin !== undefined && app.sessionAuth?.origins.includes(origin) ? origin : ''
    return mutateIdempotent(db, request, reply, (ctx) => startConsent(ctx, returnTo))
  })

  app.delete('/consent', { schema: { headers: Headers } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) => disconnect(ctx)),
  )

  app.get('/mail/boxes', (request) => listMailboxes(db, vault, memberCtx(db, request)))

  app.get(
    '/mail/threads',
    {
      schema: {
        querystring: Type.Object(
          { box: Id, q: Type.Optional(Type.String({ maxLength: 300 })), page: Type.Optional(Id) },
          { additionalProperties: false },
        ),
      },
    },
    (request) =>
      listThreads(db, vault, memberCtx(db, request), {
        box: request.query.box,
        search: request.query.q,
        page: request.query.page,
      }),
  )

  app.get('/mail/threads/:id', { schema: { params: Thread } }, (request) =>
    readThread(db, vault, memberCtx(db, request), request.params.id),
  )

  app.post(
    '/mail/threads/:id/changes',
    {
      schema: {
        params: Thread,
        headers: Headers,
        body: Type.Object(
          { change: Type.Union(MAIL_CHANGES.map((change) => Type.Literal(change))) },
          { additionalProperties: false },
        ),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        changeThread(db, vault, ctx, { id: request.params.id, change: request.body.change }),
      ),
  )

  app.post(
    '/mail/threads/:id/replies',
    {
      schema: {
        params: Thread,
        headers: Headers,
        body: Type.Object(
          { text: Type.String({ minLength: 1, maxLength: MAX_REPLY_CHARS }), all: Type.Optional(Type.Boolean()) },
          { additionalProperties: false },
        ),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        replyToThread(db, vault, ctx, {
          id: request.params.id,
          text: request.body.text,
          all: request.body.all ?? false,
        }),
      ),
  )

  app.post(
    '/mail/threads/:id/forwards',
    {
      schema: {
        params: Thread,
        headers: Headers,
        body: Type.Object(
          { to: Type.String({ minLength: 3, maxLength: 2000 }), text: Type.String({ maxLength: MAX_REPLY_CHARS }) },
          { additionalProperties: false },
        ),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        forwardThread(db, vault, ctx, { id: request.params.id, to: request.body.to, text: request.body.text }),
      ),
  )

  app.get(
    '/calendar/events',
    {
      schema: { querystring: Type.Object({ from: Instant, to: Instant }, { additionalProperties: false }) },
    },
    (request) => listEvents(db, vault, memberCtx(db, request), { from: request.query.from, to: request.query.to }),
  )
}

/**
 * The provider's redirect after the consent, outside member auth: the browser arrives from the provider's page with
 * no header a member route would accept, and the consent's `state` is the credential (single use, bound to the tenant
 * and member that started it; an unknown one is DR201 and changes nothing). The browser is sent back to the Mail
 * screen, which shows the outcome.
 */
export const mailCalendarConsentRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; vault: Vault }> = async (
  app,
  { db, vault },
) => {
  app.get(
    '/consent/callback',
    {
      schema: {
        querystring: Type.Object({
          state: Type.String({ minLength: 1, maxLength: 200 }),
          code: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
          error: Type.Optional(Type.String({ maxLength: 200 })),
        }),
      },
    },
    async (request, reply) => {
      const { returnTo } = await finishConsent(db, vault, {
        state: request.query.state,
        code: request.query.code,
        error: request.query.error,
      })
      return reply.redirect(`${returnTo}/#/mail`, 303)
    },
  )
}
