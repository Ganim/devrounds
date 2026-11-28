import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import { bearer } from '../auth/tokens.ts'
import type { Database } from '../db/schema.ts'
import { callTool, listHubCalls, listToolsFor } from '../engines/hub/calls.ts'
import { type HubCaller, resolveHubCaller } from '../engines/hub/tokens.ts'
import type { Vault } from '../secrets/vault.ts'
import { authenticateMembers, memberCtx } from './members.ts'

// The integration hub's side of the control plane (engines/hub). Two audiences under one prefix, each in its own
// plugin so their auth hooks never mix:
// - the machine's hub process (hub/server.ts): `Authorization: Bearer <its own run's hub token>` plus
//   RUN_TOKEN_HEADER with the calling run's token; both must be live on one machine (DR454). No member token works
//   here and no hub token works on a member route.
// - members: the audit of calls, read-only.
//
// POST /calls takes no Idempotency-Key: the caller is a run, not a member, MCP has no such key, and a stored replay
// would keep a tool's answer for 24 h. A retried tool call is the agent's decision, and each one is audited.

export const RUN_TOKEN_HEADER = 'x-devrounds-run-token'

const ToolName = Type.String({ pattern: '^[a-z][a-z0-9_]{0,63}$' })

declare module 'fastify' {
  interface FastifyRequest {
    // Set by the hub auth hook on the hub's routes; null elsewhere.
    hubCaller: HubCaller | null
  }
}

const hubSide: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; vault: Vault }> = async (app, { db, vault }) => {
  app.decorateRequest('hubCaller', null)
  // onRequest, before the body is parsed: a caller without valid tokens gets DR454, never a DR101 about its body.
  app.addHook('onRequest', async (request) => {
    const runToken = request.headers[RUN_TOKEN_HEADER]
    request.hubCaller = await resolveHubCaller(
      db,
      bearer(request.headers.authorization),
      typeof runToken === 'string' ? runToken : undefined,
    )
  })

  app.get('/tools', async (request) => ({ tools: listToolsFor(request.hubCaller as HubCaller) }))

  app.post(
    '/calls',
    {
      schema: {
        body: Type.Object(
          { tool: ToolName, args: Type.Optional(Type.Object({}, { additionalProperties: true })) },
          { additionalProperties: false },
        ),
      },
    },
    async (request) => ({
      result: await callTool(db, vault, request.hubCaller as HubCaller, request.body.tool, request.body.args ?? {}),
    }),
  )
}

const memberSide: FastifyPluginAsyncTypebox<{ db: Kysely<Database> }> = async (app, { db }) => {
  authenticateMembers(app, db)

  app.get(
    '/calls',
    {
      schema: {
        querystring: Type.Object(
          {
            run: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
            task: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
            tool: Type.Optional(ToolName),
            limit: Type.Integer({ minimum: 1, maximum: 500, default: 100 }),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (request) => ({ calls: await listHubCalls(memberCtx(db, request), request.query) }),
  )
}

export const hubRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; vault: Vault }> = async (app, opts) => {
  // GET /calls is the members'; GET /tools and POST /calls are the hub's.
  await app.register(memberSide, { db: opts.db })
  // Not `opts` itself: it carries this plugin's prefix, which the child would add a second time.
  await app.register(hubSide, { db: opts.db, vault: opts.vault })
}
