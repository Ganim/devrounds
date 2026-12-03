import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import { accountView, createAccountToken, revokeAccountToken } from '../auth/account.ts'
import type { Database } from '../db/schema.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Id = Type.String({ pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' })

// /api/account (P5-T68, auth/account.ts): who is signed in, the tenant's members and their live tokens. Creating a
// token is not idempotent on purpose: a replay would have to store the plaintext to answer it again.
export const accountRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database> }> = async (app, { db }) => {
  authenticateMembers(app, db)

  app.get('/', (request) => accountView(memberCtx(db, request)))

  app.post('/tokens', { schema: { body: Type.Object({ member: Id }, { additionalProperties: false }) } }, (request) =>
    createAccountToken(memberCtx(db, request), request.body.member),
  )

  app.delete('/tokens/:id', { schema: { params: Type.Object({ id: Id }) } }, (request) =>
    revokeAccountToken(memberCtx(db, request), request.params.id),
  )
}
