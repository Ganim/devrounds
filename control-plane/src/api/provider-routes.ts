import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { listProviders, setProvider } from '../engines/hub/settings.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Id = Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Type.String({ minLength: 1, maxLength: 200 })) })

// The tenant's hub providers (engines/hub/settings.ts): manifests, tools with risk, settings, missing secrets and use.
// Any member reads; only a human changes a provider (DR453).
export const providerRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database> }> = async (app, { db }) => {
  authenticateMembers(app, db)

  app.get(
    '/',
    {
      schema: {
        querystring: Type.Object(
          { project: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })) },
          { additionalProperties: false },
        ),
      },
    },
    async (request) => ({ providers: await listProviders(memberCtx(db, request), request.query) }),
  )

  // `config` replaces the stored settings; omitted, they stay.
  app.put(
    '/:engine/:provider',
    {
      schema: {
        params: Type.Object({ engine: Id, provider: Id }),
        headers: Headers,
        body: Type.Object(
          {
            enabled: Type.Optional(Type.Boolean()),
            config: Type.Optional(Type.Object({}, { additionalProperties: true })),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, async (ctx) => ({
        provider: await setProvider(ctx, request.params.engine, request.params.provider, request.body),
      })),
  )
}
