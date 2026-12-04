import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import { archiveProject, saveProject } from '../planning/project-admin.ts'
import { listProjects } from '../planning/projects.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })
// cx-env V2 openProjectForm's limits: name 40, path 260, up to 5 start commands.
const ProjectBody = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 40, pattern: '\\S' }),
    path: Type.String({ minLength: 1, maxLength: 260, pattern: '\\S' }),
    skipPermissions: Type.Boolean(),
    startCommands: Type.Array(Type.String({ maxLength: 500 }), { maxItems: 5 }),
    default: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

// /api/projects: the tenant's projects with their live counts, for the header's project picker, and the picker's
// "Criar projeto" / "Gerenciar projetos" writes (P5-T124, cx-env V2 openProjects). Switching only changes which
// project the view's other routes name, so it needs no new session. Writes are human only (planning/service.ts).
export const projectListRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database> }> = async (app, { db }) => {
  authenticateMembers(app, db)

  app.get('/', async (request) => ({ projects: await listProjects(memberCtx(db, request)) }))

  app.post('/', { schema: { headers: Headers, body: ProjectBody } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) => saveProject(ctx, request.body)),
  )

  app.put(
    '/:key/launcher',
    { schema: { params: Type.Object({ key: Key }), headers: Headers, body: ProjectBody } },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) => saveProject(ctx, { ...request.body, key: request.params.key })),
  )

  app.delete('/:key', { schema: { params: Type.Object({ key: Key }), headers: Headers } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) => archiveProject(ctx, request.params.key)),
  )
}
