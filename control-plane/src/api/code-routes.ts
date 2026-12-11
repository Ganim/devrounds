import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import { codeFile, codeRepos, codeTree, taskChanges } from '../code/service.ts'
import type { Database } from '../db/schema.ts'
import type { Vault } from '../secrets/vault.ts'
import { authenticateMembers, memberCtx } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Query = Type.Object(
  {
    repo: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$' })),
    ref: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    path: Type.Optional(Type.String({ maxLength: 1000 })),
  },
  { additionalProperties: false },
)

// The code viewer's reads (code/service.ts): repository files a member asked for, streamed through and never kept.
// Every answer of this plugin, errors included, carries `private, no-store`, so neither the browser's cache nor a proxy
// keeps a file either (P7 design §2.D 20).
export const codeRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; vault: Vault }> = async (
  app,
  { db, vault },
) => {
  authenticateMembers(app, db)
  app.addHook('onSend', async (_request, reply) => {
    reply.header('cache-control', 'private, no-store')
  })

  app.get('/code/repos', { schema: { params: Type.Object({ key: Key }) } }, (request) =>
    codeRepos(memberCtx(db, request), request.params.key),
  )

  app.get('/code/tree', { schema: { params: Type.Object({ key: Key }), querystring: Query } }, (request) =>
    codeTree(memberCtx(db, request), vault, request.params.key, request.query),
  )

  app.get('/code/file', { schema: { params: Type.Object({ key: Key }), querystring: Query } }, (request) =>
    codeFile(memberCtx(db, request), vault, request.params.key, request.query),
  )

  app.get('/tasks/:taskKey/changes', { schema: { params: Type.Object({ key: Key, taskKey: Key }) } }, (request) =>
    taskChanges(memberCtx(db, request), vault, request.params.key, request.params.taskKey),
  )
}
