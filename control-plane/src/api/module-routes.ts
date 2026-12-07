import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import { addProjectModule, listProjectModules, ModuleAddInput } from '../blueprints/modules.ts'
import type { Database } from '../db/schema.ts'
import type { Vault } from '../secrets/vault.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })

// The modules of a project: what it has, and the proposal of one more as a pull request (human only, in the service).
export const moduleRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; vault: Vault }> = async (
  app,
  { db, vault },
) => {
  authenticateMembers(app, db)

  app.get('/', { schema: { querystring: Type.Object({ project: Key }) } }, async (request) => ({
    modules: await listProjectModules(memberCtx(db, request), request.query.project),
  }))

  app.post('/', { schema: { headers: Headers, body: ModuleAddInput } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) => addProjectModule(ctx, vault, request.body)),
  )
}
