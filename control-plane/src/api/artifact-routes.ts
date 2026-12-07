import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import { bearer } from '../auth/tokens.ts'
import type { Database } from '../db/schema.ts'
import { type HubCaller, resolveHubCaller } from '../engines/hub/tokens.ts'
import {
  isInline,
  listArtifacts,
  putArtifact,
  readArtifact,
  readUnlistedArtifact,
  runWorkspace,
} from '../engines/storage/artifacts.ts'
import { ARTIFACT_KINDS, MAX_ARTIFACT_BYTES } from '../engines/storage/tool.ts'
import type { Vault } from '../secrets/vault.ts'
import { RUN_TOKEN_HEADER } from './hub-routes.ts'
import { authenticateMembers, memberCtx } from './members.ts'

// Artifacts (engines/storage/artifacts.ts). Two audiences, each in its own plugin so their auth hooks never mix:
// - the machine's hub process uploads for a run (POST /api/artifacts): `Authorization: Bearer <its own run's hub
//   token>` plus RUN_TOKEN_HEADER with the run's, both live on one machine (DR454), as for a hub tool call. The file is
//   the raw body; kind, name and visibility are the query. No Idempotency-Key, as POST /api/hub/calls takes none: the
//   caller is a run, and a retried upload is a second artifact the agent chose to make, audited like the first.
//   GET /api/artifacts/workspace tells the hub the run's working directory, the only tree it uploads from.
// - members read the gallery and the bytes under their project (GET /api/projects/:key/artifacts[/:id]), with a token
//   or the web view's session cookie, which an <img> or <video> sends. Bytes go out with the type stored at upload (an
//   image's from its magic bytes) and never as a page: `nosniff`, a sandboxing CSP, and a download for anything a
//   browser should not show inline.

const Key = Type.String({ minLength: 1, maxLength: 200 })

export const artifactUploadRoutes: FastifyPluginAsyncTypebox<{
  db: Kysely<Database>
  vault: Vault
  artifactsRoot: string
  publicUrl?: string
}> = async (app, { db, vault, artifactsRoot, publicUrl }) => {
  // The caller resolved before the body is read; kept here rather than on a request decorator, which hub-routes.ts
  // declares inside its own encapsulated plugin.
  const callers = new WeakMap<object, HubCaller>()
  // Only this plugin reads raw bytes; past the cap the body is DR101 unread.
  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: MAX_ARTIFACT_BYTES },
    (_req, body, done) => done(null, body),
  )

  // Before the body is read: a caller without valid tokens gets DR454, never a DR101 about its file.
  app.addHook('onRequest', async (request) => {
    const runToken = request.headers[RUN_TOKEN_HEADER]
    const caller = await resolveHubCaller(
      db,
      bearer(request.headers.authorization),
      typeof runToken === 'string' ? runToken : undefined,
    )
    callers.set(request, caller)
  })
  const callerOf = async (request: object) => callers.get(request) ?? resolveHubCaller(db, undefined, undefined)

  // Where the run's files are, for the hub to refuse a path outside them before it reads anything.
  app.get('/workspace', async (request) => runWorkspace(db, await callerOf(request)))

  app.post(
    '/',
    {
      bodyLimit: MAX_ARTIFACT_BYTES,
      schema: {
        querystring: Type.Object(
          {
            kind: Type.String({ minLength: 1, maxLength: 40 }),
            name: Type.String({ minLength: 1, maxLength: 1000 }),
            visibility: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (request) => {
      const bytes = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0)
      return putArtifact(db, vault, artifactsRoot, await callerOf(request), { ...request.query, bytes }, publicUrl)
    },
  )
}

// The public read of an unlisted artifact (P6-T11): no member and no token, the 128-bit random key in the path is the
// capability. Registered with no prefix so the address is `<publicUrl>/a/<random>/<name>`. Bytes go out as for a
// member, except the cache may keep them for an hour: the row's expiry, not a header, ends the URL.
export const unlistedArtifactRoutes: FastifyPluginAsyncTypebox<{
  db: Kysely<Database>
  vault: Vault
  artifactsRoot: string
}> = async (app, { db, vault, artifactsRoot }) => {
  app.get(
    '/a/:random/:name',
    { schema: { params: Type.Object({ random: Key, name: Key }) } },
    async (request, reply) => {
      const { random, name } = request.params
      const found = await readUnlistedArtifact(db, vault, artifactsRoot, `${random}/${name}`)
      return reply
        .header('content-type', found.contentType)
        .header('content-length', found.bytes.length)
        .header('content-disposition', `inline; filename="${found.name}"`)
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "sandbox; default-src 'none'")
        .header('cache-control', 'public, max-age=3600')
        .header('etag', `"${found.sha256}"`)
        .send(found.bytes)
    },
  )
}

export const artifactRoutes: FastifyPluginAsyncTypebox<{
  db: Kysely<Database>
  vault: Vault
  artifactsRoot: string
}> = async (app, { db, vault, artifactsRoot }) => {
  authenticateMembers(app, db)

  app.get(
    '/artifacts',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object(
          {
            run: Type.Optional(Key),
            task: Type.Optional(Key),
            kind: Type.Optional(Type.Union(ARTIFACT_KINDS.map((kind) => Type.Literal(kind)))),
            limit: Type.Integer({ minimum: 1, maximum: 500, default: 200 }),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (request) => ({ artifacts: await listArtifacts(memberCtx(db, request), request.params.key, request.query) }),
  )

  app.get('/artifacts/:id', { schema: { params: Type.Object({ key: Key, id: Key }) } }, async (request, reply) => {
    const found = await readArtifact(
      db,
      vault,
      artifactsRoot,
      memberCtx(db, request),
      request.params.key,
      request.params.id,
    )
    if ('redirect' in found) return reply.redirect(found.redirect, 302)
    const { view, bytes } = found
    const disposition = isInline(view.contentType) ? 'inline' : 'attachment'
    return (
      reply
        .header('content-type', view.contentType)
        .header('content-length', bytes.length)
        .header('content-disposition', `${disposition}; filename="${view.name}"`)
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "sandbox; default-src 'none'")
        // An artifact's bytes never change under its id; the session cookie keeps it private to this browser.
        .header('cache-control', 'private, max-age=86400, immutable')
        .header('etag', `"${view.sha256}"`)
        .send(bytes)
    )
  })
}
