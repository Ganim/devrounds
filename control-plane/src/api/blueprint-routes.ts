import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import { listBlueprints, listModules, loadBlueprint } from '../blueprints/catalog.ts'
import { ProjectNewInput, projectNew } from '../blueprints/install.ts'
import type { Database } from '../db/schema.ts'
import type { Vault } from '../secrets/vault.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })

// The blueprint catalog (files in the repository, no tenant data) and the one write that starts a project from it.
export const blueprintRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; vault: Vault }> = async (
  app,
  { db, vault },
) => {
  authenticateMembers(app, db)

  app.get('/', async () => ({ blueprints: await listBlueprints() }))

  app.get('/:key', { schema: { params: Type.Object({ key: Key }) } }, async (request) => {
    const { key, version, title, description, options } = await loadBlueprint(request.params.key)
    return { key, version, title, description, options }
  })

  app.get('/:key/modules', { schema: { params: Type.Object({ key: Key }) } }, async (request) => ({
    modules: await listModules((await loadBlueprint(request.params.key)).key),
  }))

  // Human only (projectNew answers DR453 to an agent). The body is the project's key, name and repository; the
  // blueprint is the path.
  app.post(
    '/:key/projects',
    {
      schema: {
        params: Type.Object({ key: Key }),
        headers: Headers,
        body: Type.Omit(ProjectNewInput, ['blueprint']),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        projectNew(ctx, vault, { ...request.body, blueprint: request.params.key }),
      ),
  )
}
