import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { DELIVERY_MAX_DAYS, deliveryReport } from '../stats/delivery.ts'
import { GoalsInput, getGoals, saveGoals } from '../stats/goals.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })
const Ms = Type.Integer({ minimum: 1, maximum: 8_640_000_000_000 })

// The Métricas screen (P5-T64): a period's delivery report with its goals evaluated, and the goals' own read and write.
export const statsRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database> }> = async (app, { db }) => {
  authenticateMembers(app, db)

  app.get(
    '/stats/delivery',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object(
          {
            days: Type.Optional(Type.Integer({ minimum: 1, maximum: DELIVERY_MAX_DAYS })),
            since: Type.Optional(Ms),
            until: Type.Optional(Ms),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request) => deliveryReport(memberCtx(db, request), request.params.key, request.query),
  )

  app.get('/stats/goals', { schema: { params: Type.Object({ key: Key }) } }, (request) =>
    getGoals(memberCtx(db, request), request.params.key),
  )

  app.put(
    '/stats/goals',
    { schema: { params: Type.Object({ key: Key }), headers: Headers, body: GoalsInput } },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) => saveGoals(ctx, request.params.key, request.body.goals)),
  )
}
