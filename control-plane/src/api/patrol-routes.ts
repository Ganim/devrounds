import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { patrolMonitor, patrolReview } from '../patrols/monitor.ts'
import {
  armPatrol,
  disarmPatrol,
  getPatrol,
  listPatrols,
  PatrolArmInput,
  PatrolPutInput,
  putPatrol,
  runPatrol,
} from '../patrols/service.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })
const Params = Type.Object({ key: Key, patrol: Key })

// Patrols of one project (P4-T22, patrols/service.ts). The document is checked by putPatrol, so a problem is DR101 with
// its path in the document. Arm is a human's (DR453); the rest any member's.
export const patrolRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database> }> = async (app, { db }) => {
  authenticateMembers(app, db)

  app.post(
    '/patrols',
    { schema: { params: Type.Object({ key: Key }), headers: Headers, body: PatrolPutInput } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => putPatrol(ctx, r.params.key, r.body)),
  )

  app.get('/patrols', { schema: { params: Type.Object({ key: Key }) } }, (r) =>
    listPatrols(memberCtx(db, r), r.params.key),
  )

  app.get(
    '/patrols/:patrol',
    {
      schema: {
        params: Params,
        querystring: Type.Object({ version: Type.Optional(Type.Integer({ minimum: 1 })) }),
      },
    },
    (r) => getPatrol(memberCtx(db, r), r.params.key, r.params.patrol, r.query.version),
  )

  app.post('/patrols/:patrol/arm', { schema: { params: Params, headers: Headers, body: PatrolArmInput } }, (r, reply) =>
    mutateIdempotent(db, r, reply, (ctx) => armPatrol(ctx, r.params.key, r.params.patrol, r.body)),
  )

  app.post('/patrols/:patrol/disarm', { schema: { params: Params, headers: Headers } }, (r, reply) =>
    mutateIdempotent(db, r, reply, (ctx) => disarmPatrol(ctx, r.params.key, r.params.patrol)),
  )

  app.post('/patrols/:patrol/runs', { schema: { params: Params, headers: Headers } }, (r, reply) =>
    mutateIdempotent(db, r, reply, (ctx) => runPatrol(ctx, r.params.key, r.params.patrol)),
  )

  // The monitors screen (P5-T27, patrols/monitor.ts): the list with each patrol's totals, and a version with its
  // defaults resolved for the confirmation. Outside /patrols/:patrol, so no patrol key can shadow them.
  app.get('/patrol-monitor', { schema: { params: Type.Object({ key: Key }) } }, (r) =>
    patrolMonitor(memberCtx(db, r), r.params.key),
  )

  app.get(
    '/patrol-reviews/:patrol',
    {
      schema: {
        params: Params,
        querystring: Type.Object({ version: Type.Optional(Type.Integer({ minimum: 1 })) }),
      },
    },
    (r) => patrolReview(memberCtx(db, r), r.params.key, r.params.patrol, r.query.version),
  )
}
