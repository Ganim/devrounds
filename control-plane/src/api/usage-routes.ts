import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { withTenant } from '../tenancy/scope.ts'
import { usageOf } from '../tenancy/usage.ts'
import { authenticateMembers, memberCtx } from './members.ts'

// GET /api/usage (P6-T14): what the caller's tenant used today next to each limit. Read-only: limits are set by
// `devrounds-admin tenant limit set`, never through the API.
export const usageRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database> }> = async (app, { db }) => {
  authenticateMembers(app, db)

  app.get('/', (request) => withTenant(db, memberCtx(db, request).tenantId, (trx) => usageOf(trx)))
}
