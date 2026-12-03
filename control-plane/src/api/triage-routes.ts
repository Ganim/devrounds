import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database, ItemKind } from '../db/schema.ts'
import {
  addBoardItem,
  architectBoard,
  BoardItemInput,
  closeBoardItem,
  launchTriager,
  setAutoRun,
} from '../planning/architect.ts'
import {
  AnswerInput,
  AttachmentInput,
  addAttachment,
  answerPlan,
  ITEM_KINDS,
  MAX_ATTACHMENT_BYTES,
  PlanInput,
  PromoteInput,
  promoteTask,
  readAttachment,
  removeAttachment,
  setItemKind,
  triageBoard,
  triageItem,
  writePlan,
} from '../planning/triage.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })
const TaskParams = Type.Object({ key: Key, taskKey: Key })
const ItemKindValue = Type.Union([...ITEM_KINDS.map((k) => Type.Literal(k)), Type.Null()])
// The base64 of the largest attachment, plus room for the JSON around it.
const ATTACHMENT_BODY_LIMIT = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 64 * 1024
// Shown in the page itself (an image in the modal); anything else downloads, so a dropped HTML or SVG file never runs
// as a page of the control plane's origin.
const INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain'])

// Triage of one project's tasks (planning/triage.ts): any member reads, writes plans, kinds and attachments; answers,
// promotion and removing an attachment are a human member's (DR453), checked by the service.
export const triageRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database> }> = async (app, { db }) => {
  authenticateMembers(app, db)

  app.get('/triage', { schema: { params: Type.Object({ key: Key }) } }, (r) =>
    triageBoard(memberCtx(db, r), r.params.key),
  )

  app.get('/tasks/:taskKey/triage', { schema: { params: TaskParams } }, (r) =>
    triageItem(memberCtx(db, r), r.params.key, r.params.taskKey),
  )

  app.post(
    '/tasks/:taskKey/item-kind',
    { schema: { params: TaskParams, headers: Headers, body: Type.Object({ itemKind: ItemKindValue }) } },
    (r, reply) =>
      mutateIdempotent(db, r, reply, (ctx) =>
        setItemKind(ctx, r.params.key, r.params.taskKey, r.body.itemKind as ItemKind | null),
      ),
  )

  app.post('/tasks/:taskKey/plans', { schema: { params: TaskParams, headers: Headers, body: PlanInput } }, (r, reply) =>
    mutateIdempotent(db, r, reply, (ctx) => writePlan(ctx, r.params.key, r.params.taskKey, r.body)),
  )

  app.post(
    '/tasks/:taskKey/plans/:version/answers',
    {
      schema: {
        params: Type.Object({ key: Key, taskKey: Key, version: Type.Integer({ minimum: 1 }) }),
        headers: Headers,
        body: AnswerInput,
      },
    },
    (r, reply) =>
      mutateIdempotent(db, r, reply, (ctx) =>
        answerPlan(ctx, r.params.key, r.params.taskKey, r.params.version, r.body),
      ),
  )

  app.post(
    '/tasks/:taskKey/promote',
    { schema: { params: TaskParams, headers: Headers, body: PromoteInput } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => promoteTask(ctx, r.params.key, r.params.taskKey, r.body)),
  )

  app.post(
    '/tasks/:taskKey/attachments',
    { bodyLimit: ATTACHMENT_BODY_LIMIT, schema: { params: TaskParams, headers: Headers, body: AttachmentInput } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => addAttachment(ctx, r.params.key, r.params.taskKey, r.body)),
  )

  app.get(
    '/tasks/:taskKey/attachments/:id',
    { schema: { params: Type.Object({ key: Key, taskKey: Key, id: Key }) } },
    async (r, reply) => {
      const file = await readAttachment(memberCtx(db, r), r.params.key, r.params.taskKey, r.params.id)
      const inline = INLINE.has(file.mediaType)
      const name = encodeURIComponent(file.name)
      return reply
        .header('content-type', inline ? file.mediaType : 'application/octet-stream')
        .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${name}`)
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('cache-control', 'private, max-age=3600')
        .send(file.content)
    },
  )

  app.delete(
    '/tasks/:taskKey/attachments/:id',
    { schema: { params: Type.Object({ key: Key, taskKey: Key, id: Key }), headers: Headers } },
    (r, reply) =>
      mutateIdempotent(db, r, reply, (ctx) => removeAttachment(ctx, r.params.key, r.params.taskKey, r.params.id)),
  )

  // The Agentes screen (planning/architect.ts): cx-env's Architect board on this triage.
  app.get('/architect', { schema: { params: Type.Object({ key: Key }) } }, (r) =>
    architectBoard(memberCtx(db, r), r.params.key),
  )

  app.post(
    '/architect/items',
    {
      // Up to MAX_ATTACHMENTS dropped files of MAX_ATTACHMENT_BYTES each, base64.
      bodyLimit: ATTACHMENT_BODY_LIMIT * 4,
      schema: { params: Type.Object({ key: Key }), headers: Headers, body: BoardItemInput },
    },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => addBoardItem(ctx, r.params.key, r.body)),
  )

  app.post('/architect/launch', { schema: { params: Type.Object({ key: Key }), headers: Headers } }, (r, reply) =>
    mutateIdempotent(db, r, reply, (ctx) => launchTriager(ctx, r.params.key)),
  )

  app.post(
    '/architect/auto-run',
    { schema: { params: Type.Object({ key: Key }), headers: Headers, body: Type.Object({ on: Type.Boolean() }) } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => setAutoRun(ctx, r.params.key, r.body.on)),
  )

  app.post(
    '/tasks/:taskKey/board/:verb',
    {
      schema: {
        params: Type.Object({
          key: Key,
          taskKey: Key,
          verb: Type.Union([Type.Literal('discard'), Type.Literal('resolve')]),
        }),
        headers: Headers,
      },
    },
    (r, reply) =>
      mutateIdempotent(db, r, reply, (ctx) =>
        closeBoardItem(ctx, r.params.key, r.params.taskKey, r.params.verb as 'discard' | 'resolve'),
      ),
  )
}
