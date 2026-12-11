import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import {
  connectPoolMachine,
  listPools,
  POOL_KEY,
  PoolInput,
  type ReleaseOutcome,
  releasePoolMachine,
  setPool,
  showPool,
} from '../compute/service.ts'
import type { Database } from '../db/schema.ts'
import { fail } from '../errors/error.ts'
import type { Sessions } from '../executor/gateway.ts'
import { MACHINE_NAME } from '../machines/pairing.ts'
import { closeRevoked } from '../machines/service.ts'
import { runEvents } from '../runs/dispatch.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Key = Type.String({ pattern: POOL_KEY })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Type.String({ minLength: 1, maxLength: 200 })) })

// Member routes for the tenant's compute pools (P6-T02, compute/service.ts). Setting a pool, connecting a machine to
// it and releasing one are for human members (DR453).
export const poolRoutes: FastifyPluginAsyncTypebox<{
  db: Kysely<Database>
  sessions: Sessions
  publicUrl?: string
}> = async (app, { db, sessions, publicUrl }) => {
  authenticateMembers(app, db)

  app.get('/', (request) => listPools(memberCtx(db, request)))

  app.get('/:pool', { schema: { params: Type.Object({ pool: Key }) } }, (request) =>
    showPool(memberCtx(db, request), request.params.pool),
  )

  app.put(
    '/:pool',
    { schema: { params: Type.Object({ pool: Key }), headers: Headers, body: PoolInput } },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) => setPool(ctx, request.params.pool, request.body, 'update')),
  )

  // A code bound to a local or vps pool and the commands to run where the machine is. Exempt from Idempotency-Key
  // like POST /api/machines/pairing-codes: a stored replay would keep the code's plaintext.
  app.post(
    '/:pool/pairing-codes',
    {
      schema: {
        params: Type.Object({ pool: Key }),
        body: Type.Object({ name: Type.String({ pattern: MACHINE_NAME }) }, { additionalProperties: false }),
      },
    },
    (request) => {
      const url = publicUrl ?? fail('DR101', { path: '/publicUrl', reason: 'the control plane has no public URL' })
      return connectPoolMachine(memberCtx(db, request), request.params.pool, request.body.name, url)
    },
  )

  app.post(
    '/:pool/machines/:name/release',
    {
      schema: {
        params: Type.Object({ pool: Key, name: Type.String({ pattern: MACHINE_NAME }) }),
        headers: Headers,
        body: Type.Object({ drain: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
      },
    },
    async (request, reply) => {
      let outcome: ReleaseOutcome | undefined
      const sent = await mutateIdempotent(db, request, reply, async (ctx) => {
        outcome = await releasePoolMachine(ctx, request.params.pool, request.params.name, request.body.drain ?? false)
        return { name: outcome.name, released: outcome.released }
      })
      // Committed by now. The engine's next reap ends the instance, which has no live machine row any more.
      if (outcome?.released) {
        closeRevoked(sessions, outcome.machineId)
        for (const run of outcome.changedRuns) runEvents.emit('changed', run)
      }
      return sent
    },
  )

  // Registered last: cross-tenant.test.ts calls routes in this order, and a pool tenant B creates here would otherwise
  // answer B's later calls by key with B's own pool.
  app.post(
    '/',
    {
      schema: {
        headers: Headers,
        body: Type.Object({ key: Key, ...PoolInput.properties }, { additionalProperties: false }),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) => {
        const { key, ...input } = request.body
        return setPool(ctx, key, input, 'create')
      }),
  )
}
