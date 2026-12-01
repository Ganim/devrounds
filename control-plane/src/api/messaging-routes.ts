import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import {
  editMessage,
  forwardMessage,
  listConversations,
  MAX_TEXT_CHARS,
  markRead,
  messagingStatus,
  reactToMessage,
  readConversation,
  readFeed,
  readThread,
  sendMessage,
} from '../engines/messaging/service.ts'
import type { Vault } from '../secrets/vault.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Id = Type.String({ minLength: 1, maxLength: 100 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Type.String({ minLength: 1, maxLength: 200 })) })
const Text = Type.String({ minLength: 1, maxLength: MAX_TEXT_CHARS })
const Conversation = Type.Object({ id: Id })
const Message = Type.Object({ id: Id, message: Id })

// Messaging from the web (engines/messaging): the Messages screen and, later, the notification dock. Reads are any
// member's; writes are a human's (DR453), and each is the service's to check, ids and text included.
//
// A write with an Idempotency-Key replays its answer instead of posting twice when the web retries it: the key row is
// held for the length of the call to the service (api/idempotency.ts), which is what makes a concurrent duplicate wait
// for the first send instead of sending again.
export const messagingRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; vault: Vault }> = async (
  app,
  { db, vault },
) => {
  authenticateMembers(app, db)

  app.get('/', (request) => messagingStatus(memberCtx(db, request)))

  app.get('/conversations', (request) => listConversations(db, vault, memberCtx(db, request)))

  app.get(
    '/conversations/:id',
    {
      schema: {
        params: Conversation,
        querystring: Type.Object({ before: Type.Optional(Id) }, { additionalProperties: false }),
      },
    },
    (request) => readConversation(db, vault, memberCtx(db, request), request.params.id, request.query.before),
  )

  app.get(
    '/conversations/:id/threads/:thread',
    { schema: { params: Type.Object({ id: Id, thread: Id }) } },
    (request) => readThread(db, vault, memberCtx(db, request), request.params.id, request.params.thread),
  )

  app.get('/feed', (request) => readFeed(db, vault, memberCtx(db, request)))

  app.post(
    '/conversations/:id/messages',
    {
      schema: {
        params: Conversation,
        headers: Headers,
        body: Type.Object({ text: Text, thread: Type.Optional(Id) }, { additionalProperties: false }),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        sendMessage(db, vault, ctx, {
          conversation: request.params.id,
          text: request.body.text,
          threadId: request.body.thread,
        }),
      ),
  )

  app.put(
    '/conversations/:id/messages/:message',
    {
      schema: {
        params: Message,
        headers: Headers,
        body: Type.Object({ text: Text }, { additionalProperties: false }),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        editMessage(db, vault, ctx, {
          conversation: request.params.id,
          message: request.params.message,
          text: request.body.text,
        }),
      ),
  )

  app.post(
    '/conversations/:id/messages/:message/reactions',
    {
      schema: {
        params: Message,
        headers: Headers,
        body: Type.Object(
          { name: Type.String({ minLength: 1, maxLength: 100 }), add: Type.Boolean() },
          { additionalProperties: false },
        ),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        reactToMessage(db, vault, ctx, {
          conversation: request.params.id,
          message: request.params.message,
          name: request.body.name,
          add: request.body.add,
        }),
      ),
  )

  app.post(
    '/conversations/:id/messages/:message/forward',
    {
      schema: {
        params: Message,
        headers: Headers,
        body: Type.Object(
          { target: Id, comment: Type.Optional(Type.String({ maxLength: MAX_TEXT_CHARS })) },
          { additionalProperties: false },
        ),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        forwardMessage(db, vault, ctx, {
          conversation: request.params.id,
          message: request.params.message,
          target: request.body.target,
          comment: request.body.comment,
        }),
      ),
  )

  app.post(
    '/conversations/:id/read',
    {
      schema: {
        params: Conversation,
        headers: Headers,
        body: Type.Object({ message: Id }, { additionalProperties: false }),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        markRead(db, vault, ctx, { conversation: request.params.id, message: request.body.message }),
      ),
  )
}
