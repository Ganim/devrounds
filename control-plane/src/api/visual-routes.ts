import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import { bearer } from '../auth/tokens.ts'
import type { Database } from '../db/schema.ts'
import { type HubCaller, resolveClientCaller } from '../engines/hub/tokens.ts'
import type { Vault } from '../secrets/vault.ts'
import { CheckInput, checkTarget, decideBaseline, MAX_PNG_BASE64, visualSummary } from '../visual/service.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

// The visual gate (visual/service.ts) under /api/projects/:key/visual. Two audiences, each in its own plugin so their
// auth hooks never mix (as api/artifact-routes.ts):
// - a `visual-check` run posts each captured target (POST /visual/checks) with its own hub token, the only proof of
//   which run the pictures belong to; a member token holds no run. No Idempotency-Key: a retried check is a second
//   check of the run, audited like the first.
// - members read the targets (GET /visual), and a human approves or rejects a proposed baseline (DR453 otherwise).

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })
// The base64 picture plus the few fields around it.
const CHECK_BODY_LIMIT = MAX_PNG_BASE64 + 64 * 1024

export const visualCheckRoutes: FastifyPluginAsyncTypebox<{
  db: Kysely<Database>
  vault: Vault
  artifactsRoot: string
}> = async (app, { db, vault, artifactsRoot }) => {
  const callers = new WeakMap<object, HubCaller>()
  // Before the body is read: a caller without a live run token gets DR454, never a DR101 about its picture.
  app.addHook('onRequest', async (request) => {
    callers.set(request, await resolveClientCaller(db, bearer(request.headers.authorization)))
  })
  app.post(
    '/visual/checks',
    { bodyLimit: CHECK_BODY_LIMIT, schema: { params: Type.Object({ key: Key }), body: CheckInput } },
    async (request) => {
      const caller = callers.get(request) ?? (await resolveClientCaller(db, undefined))
      return checkTarget(db, vault, artifactsRoot, caller, request.params.key, request.body)
    },
  )
}

export const visualRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database> }> = async (app, { db }) => {
  authenticateMembers(app, db)

  app.get('/visual', { schema: { params: Type.Object({ key: Key }) } }, (request) =>
    visualSummary(memberCtx(db, request), request.params.key),
  )

  for (const decision of ['approve', 'reject'] as const) {
    app.post(
      `/visual/baselines/:id/${decision}`,
      {
        schema: {
          params: Type.Object({ key: Key, id: Key }),
          headers: Headers,
          // A rejection needs a reason; decideBaseline answers DR104 for a missing or blank one.
          body: Type.Object(
            { reason: Type.Optional(Type.String({ maxLength: 2000 })) },
            { additionalProperties: false },
          ),
        },
      },
      (request, reply) =>
        mutateIdempotent(db, request, reply, (ctx) =>
          decideBaseline(ctx, request.params.key, request.params.id, decision, request.body.reason),
        ),
    )
  }
}
