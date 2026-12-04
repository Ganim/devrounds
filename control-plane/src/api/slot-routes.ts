import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import {
  SLOT_ACTIONS,
  SLOT_NAME,
  SLOT_SLUG,
  SLOT_TAG,
  SLOT_UNIT,
  SLOT_VERBS,
  type SlotVerb,
} from '../slots/contract.ts'
import {
  configureSlot,
  createSlot,
  renameSlot,
  reportSlot,
  saveSlotSettings,
  slotJob,
  slotsView,
  startVerb,
  tickSlots,
} from '../slots/service.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Name = Type.String({ pattern: SLOT_NAME })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })
const OneOf = <T extends readonly string[]>(words: T) => Type.Union(words.map((w) => Type.Literal(w)))
const Setup = {
  profile: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_.-]{1,100}$' })),
  units: Type.Optional(Type.Array(Type.String({ pattern: SLOT_UNIT }), { maxItems: 50, uniqueItems: true })),
  autoRefresh: Type.Optional(Type.Boolean()),
}
const SlotParams = Type.Object({ key: Key, name: Name })
const Health = Type.Unknown()

// Configurações › Slots de trabalho (P5-T63): the screen's reads and verbs, and the machine's job read and report
// (slots/machine.ts, run by the work-slot job with the machine's agent token).
export const slotRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database> }> = async (app, { db }) => {
  authenticateMembers(app, db)

  app.get(
    '/slots',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object({ fresh: Type.Optional(Type.Literal('1')) }, { additionalProperties: false }),
      },
    },
    (request) => slotsView(memberCtx(db, request), request.params.key, { fresh: request.query.fresh === '1' }),
  )

  app.post(
    '/slots',
    {
      schema: {
        params: Type.Object({ key: Key }),
        headers: Headers,
        body: Type.Object({ name: Name, ...Setup }, { additionalProperties: false }),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) => createSlot(ctx, request.params.key, request.body)),
  )

  app.put(
    '/slots/settings',
    {
      schema: {
        params: Type.Object({ key: Key }),
        headers: Headers,
        body: Type.Object(
          { autoRefreshMinutes: Type.Integer({ minimum: 1, maximum: 1440 }) },
          { additionalProperties: false },
        ),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        saveSlotSettings(ctx, request.params.key, request.body.autoRefreshMinutes),
      ),
  )

  app.post('/slots/tick', { schema: { params: Type.Object({ key: Key }), headers: Headers } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) => tickSlots(ctx, request.params.key)),
  )

  app.post(
    '/slots/:name/configure',
    {
      schema: { params: SlotParams, headers: Headers, body: Type.Object(Setup, { additionalProperties: false }) },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        configureSlot(ctx, request.params.key, request.params.name, request.body),
      ),
  )

  app.post(
    '/slots/:name/rename',
    {
      schema: {
        params: SlotParams,
        headers: Headers,
        body: Type.Object({ to: Name }, { additionalProperties: false }),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        renameSlot(ctx, request.params.key, request.params.name, request.body.to),
      ),
  )

  app.post(
    '/slots/:name/:verb',
    {
      schema: {
        params: Type.Object({ key: Key, name: Name, verb: OneOf(SLOT_ACTIONS) }),
        headers: Headers,
        body: Type.Optional(
          Type.Object(
            {
              slug: Type.Optional(Type.String({ pattern: SLOT_SLUG })),
              tag: Type.Optional(Type.String({ pattern: SLOT_TAG })),
              force: Type.Optional(Type.Boolean()),
            },
            { additionalProperties: false },
          ),
        ),
      },
    },
    (request, reply) => {
      const { key, name, verb } = request.params
      const body = request.body ?? {}
      return mutateIdempotent(db, request, reply, (ctx) =>
        startVerb(ctx, key, name, verb as SlotVerb, { ...body, tag: body.tag?.toUpperCase() }),
      )
    },
  )

  app.get('/slots/:name/job', { schema: { params: SlotParams } }, (request) =>
    slotJob(memberCtx(db, request), request.params.key, request.params.name),
  )

  app.put(
    '/slots/:name/report',
    {
      schema: {
        params: SlotParams,
        headers: Headers,
        body: Type.Object(
          {
            verb: OneOf(SLOT_VERBS),
            state: Type.Optional(OneOf(['ready', 'stale', 'failed'] as const)),
            preparedAt: Type.Optional(Type.Integer({ minimum: 0 })),
            prepHead: Type.Optional(Type.Union([Type.String({ maxLength: 64 }), Type.Null()])),
            templateDb: Type.Optional(
              Type.Union([Type.String({ pattern: '^[a-z][a-z0-9_]{0,60}_tpl$' }), Type.Null()]),
            ),
            lastRefresh: Type.Optional(Type.Record(Type.String({ maxLength: 50 }), Type.Integer({ minimum: 0 }))),
            lastStartMs: Type.Optional(Type.Integer({ minimum: 0 })),
            lastError: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
            health: Type.Optional(Health),
            options: Type.Optional(Type.Unknown()),
            detail: Type.Optional(Type.Union([Type.String({ maxLength: 2000 }), Type.Null()])),
            deleted: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        // health and options come as the machine read them and are only ever drawn, so their shape is not checked here.
        reportSlot(ctx, request.params.key, request.params.name, request.body as Parameters<typeof reportSlot>[3]),
      ),
  )
}
