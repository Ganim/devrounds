import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { findingMeasurements, projectMeasurements } from '../flows/correction.ts'
import { improvementReport } from '../runs/improvement.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })

// Reports computed from runs. Read only: opening a task per finding is the caller's step (POST /findings), so a
// report can be read without changing the plan.
export const reportRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database> }> = async (app, { db }) => {
  authenticateMembers(app, db)

  app.get(
    '/reports/improvement',
    {
      schema: {
        params: Type.Object({ key: Key }),
        // The service checks the calendar date (DR101 at /day); omitted, the day is yesterday in the tenant time zone.
        querystring: Type.Object(
          { day: Type.Optional(Type.String({ maxLength: 10 })) },
          { additionalProperties: false },
        ),
      },
    },
    (request) => improvementReport(memberCtx(db, request), request.params.key, request.query.day),
  )

  // The correction loop's measurements of one task (P4 design §3.H): the change, before and after, the verdict and
  // the revert task, newest first.
  app.get(
    '/findings/:task/measurement',
    { schema: { params: Type.Object({ key: Key, task: Key }) } },
    async (request) => ({
      measurements: await findingMeasurements(memberCtx(db, request), request.params.key, request.params.task),
    }),
  )

  // Every finding's measurements, newest first: the overview's measured changes (P5-T33).
  app.get(
    '/measurements',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object(
          { limit: Type.Integer({ minimum: 1, maximum: 100, default: 20 }) },
          { additionalProperties: false },
        ),
      },
    },
    async (request) => ({
      measurements: await projectMeasurements(memberCtx(db, request), request.params.key, request.query.limit),
    }),
  )
}
