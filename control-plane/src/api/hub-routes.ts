import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import { bearer } from '../auth/tokens.ts'
import type { Database } from '../db/schema.ts'
import { PoolReport, StorageState } from '../engines/browser/contract.ts'
import { resolveBrowserLogin, saveBrowserLogin } from '../engines/browser/logins.ts'
import { type PoolReports, recordPoolReport } from '../engines/browser/pool.ts'
import { CODE_RUN_TOOL } from '../engines/code/contract.ts'
import { callCodeRun } from '../engines/code/tool.ts'
import {
  callTool,
  listHubCalls,
  listToolsFor,
  memberReadCaller,
  memberTrackerWriteCaller,
} from '../engines/hub/calls.ts'
import { auditMachineCall, authorizeMachineCall } from '../engines/hub/machine.ts'
import { type HubCaller, type HubServer, resolveHubCaller, resolveHubServer } from '../engines/hub/tokens.ts'
import type { Vault } from '../secrets/vault.ts'
import { mutateIdempotent } from './idempotency.ts'
import { authenticateMembers, memberCtx } from './members.ts'

// The integration hub's side of the control plane (engines/hub). Three callers under one prefix, each in its own
// plugin so their auth hooks never mix:
// - the machine's hub process (hub/server.ts): `Authorization: Bearer <its own run's hub token>` plus
//   RUN_TOKEN_HEADER with the calling run's token; both must be live on one machine (DR454). No member token works
//   here and no hub token works on a member route.
// - members: the audit of calls, and a human member's read of a provider from the web (POST /reads, the issue-tracker
//   page): read tools only, audited like a run's call with no run and no machine (calls.ts memberReadCaller); and a
//   human member's write to an issue tracker (POST /writes: the page's new issue, field edits and comments), its
//   write-internal tools only (calls.ts memberTrackerWriteCaller).
// - the hub process on its own behalf, with only its own run's token: its browser pool report (hubServerSide).
//
// POST /calls takes no Idempotency-Key: the caller is a run, not a member, MCP has no such key, and a stored replay
// would keep a tool's answer for 24 h. A retried tool call is the agent's decision, and each one is audited. POST /reads
// takes none for the same reasons: it changes nothing, and a stored replay would serve a stale answer.

export const RUN_TOKEN_HEADER = 'x-devrounds-run-token'

const ToolName = Type.String({ pattern: '^[a-z][a-z0-9_]{0,63}$' })

declare module 'fastify' {
  interface FastifyRequest {
    // Set by the hub auth hook on the hub's routes; null elsewhere.
    hubCaller: HubCaller | null
    // Set on the hub run's own routes (its pool report); null elsewhere.
    hubServer: HubServer | null
  }
}

const hubSide: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; vault: Vault; logsRoot: string }> = async (
  app,
  { db, vault, logsRoot },
) => {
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
    async (request) => {
      const caller = request.hubCaller as HubCaller
      const args = request.body.args ?? {}
      // code_run has no provider: it starts a child run here and waits for it (engines/code/tool.ts).
      if (request.body.tool === CODE_RUN_TOOL.name) return { result: await callCodeRun(db, logsRoot, caller, args) }
      return { result: await callTool(db, vault, caller, request.body.tool, args) }
    },
  )

  // Machine tools (engines/hub/machine.ts): the hub asks before it runs one and reports after.
  const MachineBody = Type.Object(
    { tool: ToolName, args: Type.Optional(Type.Object({}, { additionalProperties: true })) },
    { additionalProperties: false },
  )
  app.post('/machine/authorize', { schema: { body: MachineBody } }, (request) =>
    authorizeMachineCall(db, request.hubCaller as HubCaller, request.body.tool, request.body.args ?? {}),
  )
  app.post(
    '/machine/audit',
    {
      schema: {
        body: Type.Object(
          {
            tool: ToolName,
            args: Type.Object({}, { additionalProperties: true }),
            durationMs: Type.Number({ minimum: 0, maximum: 86_400_000 }),
            error: Type.Union([
              Type.Null(),
              Type.Object(
                {
                  code: Type.String({ pattern: '^DR[0-9]{3}$' }),
                  data: Type.Object({}, { additionalProperties: true }),
                },
                { additionalProperties: false },
              ),
            ]),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request) => auditMachineCall(db, request.hubCaller as HubCaller, request.body),
  )

  // Site logins for the hub's browser (engines/browser/logins.ts): one handed over, one saved.
  app.post(
    '/browser/login',
    {
      schema: {
        body: Type.Object(
          {
            name: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$' }),
            url: Type.String({ minLength: 1, maxLength: 4000 }),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request) => resolveBrowserLogin(db, vault, request.hubCaller as HubCaller, request.body),
  )
  app.post(
    '/browser/logins',
    {
      bodyLimit: 2 * 1024 * 1024,
      schema: {
        body: Type.Object(
          {
            origin: Type.String({ minLength: 1, maxLength: 300 }),
            name: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
            state: StorageState,
          },
          { additionalProperties: false },
        ),
      },
    },
    (request) => saveBrowserLogin(db, vault, request.hubCaller as HubCaller, request.body),
  )
}

const memberSide: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; vault: Vault }> = async (app, { db, vault }) => {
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
            outcome: Type.Optional(Type.Union([Type.Literal('ok'), Type.Literal('error'), Type.Literal('refused')])),
            limit: Type.Integer({ minimum: 1, maximum: 500, default: 100 }),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (request) => ({ calls: await listHubCalls(memberCtx(db, request), request.query) }),
  )

  // A human member's write to an issue tracker (the issues page: new issue, field edits, comments). Unlike /reads it
  // takes an Idempotency-Key: a web retry of a create would otherwise open the issue twice. The key row is held while
  // the tracker is asked (api/idempotency.ts), so a concurrent duplicate waits for the first answer; a failed write is
  // not stored, and its hub_calls row stays (callTool writes it outside that transaction).
  app.post(
    '/writes',
    {
      schema: {
        headers: Type.Object({ 'idempotency-key': Type.Optional(Type.String({ minLength: 1, maxLength: 200 })) }),
        body: Type.Object(
          {
            tool: ToolName,
            args: Type.Optional(Type.Object({}, { additionalProperties: true })),
            project: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, async (ctx) => {
        const caller = await memberTrackerWriteCaller(ctx, request.body.tool, request.body.project)
        return { result: await callTool(db, vault, caller, request.body.tool, request.body.args ?? {}) }
      }),
  )

  app.post(
    '/reads',
    {
      schema: {
        body: Type.Object(
          {
            tool: ToolName,
            args: Type.Optional(Type.Object({}, { additionalProperties: true })),
            project: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          },
          { additionalProperties: false },
        ),
      },
    },
    async (request) => {
      const caller = await memberReadCaller(memberCtx(db, request), request.body.project)
      return { result: await callTool(db, vault, caller, request.body.tool, request.body.args ?? {}) }
    },
  )
}

// The hub run on its own, with no calling run: its browser pool report (engines/browser/pool.ts), sent every
// REPORT_MS while it has a browser. Only a live serving hub run's token works (DR454).
const hubServerSide: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; pools: PoolReports }> = async (
  app,
  { db, pools },
) => {
  app.decorateRequest('hubServer', null)
  app.addHook('onRequest', async (request) => {
    request.hubServer = await resolveHubServer(db, bearer(request.headers.authorization))
  })
  // No Idempotency-Key: a report replaces the previous one, and its answer must be current, never a stored replay.
  app.post('/browser/pool', { schema: { body: PoolReport } }, (request) =>
    recordPoolReport(db, pools, request.hubServer as HubServer, request.body),
  )
}

export const hubRoutes: FastifyPluginAsyncTypebox<{
  db: Kysely<Database>
  vault: Vault
  pools: PoolReports
  logsRoot: string
}> = async (app, opts) => {
  // GET /calls, POST /reads and POST /writes are the members'; GET /tools and POST /calls are the hub's.
  await app.register(memberSide, { db: opts.db, vault: opts.vault })
  // Not `opts` itself: it carries this plugin's prefix, which the child would add a second time.
  await app.register(hubSide, { db: opts.db, vault: opts.vault, logsRoot: opts.logsRoot })
  await app.register(hubServerSide, { db: opts.db, pools: opts.pools })
}
