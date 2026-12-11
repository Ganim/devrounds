import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { DatasetAddInput, ExperimentRunInput } from '../experiments/file.ts'
import {
  addDatasetCases,
  cancelExperiment,
  datasetView,
  experimentView,
  listExperiments,
  startExperiment,
} from '../experiments/service.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })
const Id = Type.String({ minLength: 1, maxLength: 64 })

// Agent experiments of one project (P6-T09, experiments/service.ts). Bodies are checked again by the service, so a
// problem is DR101 with its path in the input. Any member may run one; shipping its candidate is putJobType's rule.
export const experimentRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database> }> = async (app, { db }) => {
  authenticateMembers(app, db)

  app.post(
    '/experiment-datasets',
    { schema: { params: Type.Object({ key: Key }), headers: Headers, body: DatasetAddInput } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => addDatasetCases(ctx, r.params.key, r.body)),
  )

  app.get(
    '/experiment-datasets/:dataset',
    {
      schema: {
        params: Type.Object({ key: Key, dataset: Key }),
        querystring: Type.Object({ version: Type.Optional(Type.Integer({ minimum: 1 })) }),
      },
    },
    (r) => datasetView(memberCtx(db, r), r.params.key, r.params.dataset, r.query.version),
  )

  app.get('/experiments', { schema: { params: Type.Object({ key: Key }) } }, (r) =>
    listExperiments(memberCtx(db, r), r.params.key),
  )

  app.post(
    '/experiments',
    { schema: { params: Type.Object({ key: Key }), headers: Headers, body: ExperimentRunInput } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => startExperiment(ctx, r.params.key, r.body)),
  )

  app.get('/experiments/:id', { schema: { params: Type.Object({ key: Key, id: Id }) } }, (r) =>
    experimentView(memberCtx(db, r), r.params.key, r.params.id),
  )

  app.post(
    '/experiments/:id/cancel',
    { schema: { params: Type.Object({ key: Key, id: Id }), headers: Headers } },
    (r, reply) => mutateIdempotent(db, r, reply, (ctx) => cancelExperiment(ctx, r.params.key, r.params.id)),
  )
}
