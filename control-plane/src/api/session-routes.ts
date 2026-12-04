import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { FastifyRequest } from 'fastify'
import { type Kysely, sql } from 'kysely'
import type { WebSocket } from 'ws'
import { bearer } from '../auth/tokens.ts'
import type { Database } from '../db/schema.ts'
import { JobInput } from '../engines/agent-runtime/contract.ts'
import { isHubToken, type RunCaller, resolveRunToken } from '../engines/hub/tokens.ts'
import { fail } from '../errors/error.ts'
import type { Sessions } from '../executor/gateway.ts'
import type { TerminalViewer } from '../executor/terminals.ts'
import { JobArgs } from '../job-types/file.ts'
import { type Ctx, run } from '../planning/resolve.ts'
import { TERMINAL } from '../runs/states.ts'
import { runRedactor } from '../secrets/service.ts'
import type { Vault } from '../secrets/vault.ts'
import { addSessionFile, MAX_SESSION_FILE_BYTES, readSessionFile, SessionFileInput } from '../sessions/attachments.ts'
import {
  clearSessionDefaults,
  getSessionDefaults,
  LaunchTarget,
  launchSession,
  SessionDefaultsInput,
  setSessionDefaults,
} from '../sessions/defaults.ts'
import { QuestionAnswers, QuestionReport } from '../sessions/questions.ts'
import {
  answerQuestion,
  cancelInstruction,
  canSteer,
  closeSession,
  closeSessionDialog,
  getSession,
  instruct,
  interruptSession,
  listSessions,
  mergeInstruction,
  openSession,
  openSessionAgain,
  parkSessionNow,
  pendingAnswers,
  reopenSession,
  report,
  resumeSession,
  runCtx,
  type SessionCaller,
  sendInstructionNow,
  sessionJobTypes,
} from '../sessions/service.ts'
import { TelemetrySchema } from '../sessions/telemetry.ts'
import { listTurns, MAX_TURN_TEXT } from '../sessions/turns.ts'
import { mutateIdempotent } from './idempotency.ts'
import { memberCtx, memberOf } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Headers = Type.Object({ 'idempotency-key': Type.Optional(Key) })
const SessionParams = Type.Object({ key: Key, id: Key })
// The largest input frame a viewer sends: a paste, never a file.
const MAX_INPUT_BYTES = 64 * 1024
// The base64 of the largest session file, plus room for the JSON around it.
const FILE_BODY_LIMIT = Math.ceil(MAX_SESSION_FILE_BYTES / 3) * 4 + 64 * 1024

declare module 'fastify' {
  interface FastifyRequest {
    // Set on the session routes when the caller is a run with its own hub token; null for a member.
    runCaller: RunCaller | null
  }
}

// Terminal sessions (sessions/service.ts) under /api/projects/:key/sessions. Two kinds of callers share the routes:
// members (Bearer API token or the web view's cookie) and runs calling with their own hub token (drh_, the
// DEVROUNDS_HUB_TOKEN of a terminal run: its hooks report, and it opens and steers its child sessions). A run's
// request acts as an agent member (sessions/service.ts runCtx), so no human-only check passes for it.
//
// GET /sessions/:id/pty is the terminal: a WebSocket that streams the run's output (binary frames, after a
// `{"type":"reset"}` text frame for a snapshot) and takes input (binary frames) and `{"type":"resize"}` text frames.
// Any member may watch; input needs a human or the parent run (DR456, sent once as a text frame, input dropped).
// Every attach is a session_attaches row with how much it typed. The browser sends the cookie on a WebSocket from any
// page, so a cookie attach must come from the web view's own origin (DR402), as a cookie write must.
export const sessionRoutes: FastifyPluginAsyncTypebox<{
  db: Kysely<Database>
  sessions: Sessions
  vault: Vault
}> = async (app, { db, sessions: gateway, vault }) => {
  app.decorateRequest('runCaller', null)
  app.addHook('onRequest', async (request) => {
    const token = bearer(request.headers.authorization)
    if (isHubToken(token)) {
      const caller = await resolveRunToken(db, token)
      request.runCaller = caller
      request.owner = { tenantId: caller.tenantId, member: runCtx(db, caller).actor }
      return
    }
    request.owner = await memberOf(app, db, request)
  })

  const callerOf = (request: FastifyRequest, ctx: Ctx): SessionCaller => ({ ctx, run: request.runCaller })

  app.get(
    '/sessions',
    {
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object(
          { parent: Type.Optional(Key), task: Type.Optional(Key) },
          { additionalProperties: false },
        ),
      },
    },
    (request) => listSessions(memberCtx(db, request), request.params.key, request.query),
  )

  app.post(
    '/sessions',
    {
      schema: {
        params: Type.Object({ key: Key }),
        headers: Headers,
        body: Type.Object(
          {
            jobType: Key,
            cwd: Type.String({ minLength: 1, maxLength: 1000 }),
            mode: Type.Union([Type.Literal('hidden'), Type.Literal('visible')], { default: 'hidden' }),
            machine: Type.Optional(Key),
            queue: Type.Optional(Key),
            task: Type.Optional(Key),
            args: Type.Optional(JobArgs),
            input: Type.Optional(JobInput),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request, reply) => {
      const { jobType, machine, queue, task, ...rest } = request.body
      return mutateIdempotent(db, request, reply, (ctx) =>
        openSession(callerOf(request, ctx), request.params.key, {
          ...rest,
          jobTypeKey: jobType,
          machineName: machine,
          queueKey: queue,
          taskKey: task,
        }),
      )
    },
  )

  // The agent's hooks (`devrounds session hook <event>`): only the session's own run reports. No Idempotency-Key:
  // a Stop that hands out an instruction must not hand the same one to a retried hook from a stored answer.
  app.post(
    '/sessions/report',
    {
      schema: {
        params: Type.Object({ key: Key }),
        body: Type.Object(
          {
            event: Type.Union([
              Type.Literal('start'),
              Type.Literal('prompt'),
              Type.Literal('notification'),
              Type.Literal('stop'),
              Type.Literal('subagent'),
              Type.Literal('ask'),
              Type.Literal('asked'),
              Type.Literal('command'),
            ]),
            message: Type.Optional(Type.String({ maxLength: 20000 })),
            notificationType: Type.Optional(Type.String({ maxLength: 100 })),
            // At start: startup, resume, clear or compact (hook input `source`).
            source: Type.Optional(Type.String({ maxLength: 20 })),
            telemetry: Type.Optional(TelemetrySchema),
            // The prompt (at prompt) or the answer (at stop) for the conversation (sessions/turns.ts).
            turn: Type.Optional(Type.String({ maxLength: MAX_TURN_TEXT })),
            // At ask: the AskUserQuestion dialog (tool_use_id and the tool's questions), sessions/questions.ts.
            question: Type.Optional(QuestionReport),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request) => {
      const caller = request.runCaller ?? fail('DR454')
      const { event, ...input } = request.body
      return report(db, gateway, vault, caller, event, input)
    },
  )

  // The agent's ask hook waits on this for the answers a member gave in the question card.
  app.get(
    '/sessions/question/:question',
    { schema: { params: Type.Object({ key: Key, question: Type.String({ minLength: 1, maxLength: 200 }) }) } },
    (request) => pendingAnswers(db, request.runCaller ?? fail('DR454'), request.params.question),
  )

  // "Novo terminal" in one click (sessions/defaults.ts): what the project opens, and the launch itself.
  app.get('/sessions/defaults', { schema: { params: Type.Object({ key: Key }) } }, (request) =>
    getSessionDefaults(memberCtx(db, request), request.params.key),
  )

  app.put(
    '/sessions/defaults',
    { schema: { params: Type.Object({ key: Key }), headers: Headers, body: SessionDefaultsInput } },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) => setSessionDefaults(ctx, request.params.key, request.body)),
  )

  app.delete(
    '/sessions/defaults',
    { schema: { params: Type.Object({ key: Key }), headers: Headers } },
    (request, reply) => mutateIdempotent(db, request, reply, (ctx) => clearSessionDefaults(ctx, request.params.key)),
  )

  // The body is optional: none is "Novo terminal", a Linear target is the Projetos screen's ▶ (P5-T66).
  app.post(
    '/sessions/launch',
    {
      schema: {
        params: Type.Object({ key: Key }),
        headers: Headers,
        body: Type.Optional(Type.Union([LaunchTarget, Type.Null()])),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        launchSession(callerOf(request, ctx), gateway, vault, request.params.key, request.body ?? undefined),
      ),
  )

  // The terminal job types with what their runtime offers a composer: slash commands and models (P5-T16).
  app.get('/sessions/job-types', { schema: { params: Type.Object({ key: Key }) } }, (request) =>
    sessionJobTypes(memberCtx(db, request), request.params.key),
  )

  // The session modal's conversation, a page at a time from the newest back (sessions/turns.ts).
  app.get(
    '/sessions/:id/turns',
    {
      schema: {
        params: SessionParams,
        querystring: Type.Object(
          {
            before: Type.Optional(Type.String({ maxLength: 20 })),
            limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request) => listTurns(memberCtx(db, request), request.params.key, request.params.id, request.query),
  )

  app.get('/sessions/:id', { schema: { params: SessionParams } }, (request) =>
    getSession(memberCtx(db, request), request.params.key, request.params.id),
  )

  app.post(
    '/sessions/:id/instructions',
    {
      schema: {
        params: SessionParams,
        headers: Headers,
        body: Type.Object(
          {
            kind: Type.Union([Type.Literal('prompt'), Type.Literal('answer')], { default: 'prompt' }),
            body: Type.String({ minLength: 1, maxLength: 20000 }),
          },
          { additionalProperties: false },
        ),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        instruct(callerOf(request, ctx), gateway, vault, request.params.key, request.params.id, request.body),
      ),
  )

  // The question card (cx-env questionCard): one answer per question of the dialog the agent waits on.
  app.post(
    '/sessions/:id/answer',
    {
      schema: {
        params: SessionParams,
        headers: Headers,
        body: Type.Object(
          { questionId: Type.String({ minLength: 1, maxLength: 200 }), answers: QuestionAnswers },
          { additionalProperties: false },
        ),
      },
    },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        answerQuestion(callerOf(request, ctx), request.params.key, request.params.id, request.body),
      ),
  )

  app.post('/sessions/:id/close', { schema: { params: SessionParams, headers: Headers } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) =>
      closeSession(callerOf(request, ctx), gateway, request.params.key, request.params.id),
    ),
  )

  app.post('/sessions/:id/resume', { schema: { params: SessionParams, headers: Headers } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) =>
      resumeSession(callerOf(request, ctx), request.params.key, request.params.id),
    ),
  )

  // Steering from the sessions page (P5-T30): the waiting queue, unsticking, park and reopen.
  const InstructionParams = Type.Object({ key: Key, id: Key, instruction: Key })

  app.delete(
    '/sessions/:id/instructions/:instruction',
    { schema: { params: InstructionParams, headers: Headers } },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        cancelInstruction(callerOf(request, ctx), request.params.key, request.params.id, request.params.instruction),
      ),
  )

  app.post(
    '/sessions/:id/instructions/:instruction/merge',
    { schema: { params: InstructionParams, headers: Headers } },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        mergeInstruction(callerOf(request, ctx), request.params.key, request.params.id, request.params.instruction),
      ),
  )

  app.post(
    '/sessions/:id/instructions/:instruction/send-now',
    { schema: { params: InstructionParams, headers: Headers } },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        sendInstructionNow(
          callerOf(request, ctx),
          gateway,
          vault,
          request.params.key,
          request.params.id,
          request.params.instruction,
        ),
      ),
  )

  app.post('/sessions/:id/interrupt', { schema: { params: SessionParams, headers: Headers } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) =>
      interruptSession(callerOf(request, ctx), gateway, vault, request.params.key, request.params.id),
    ),
  )

  // The card of a dialog open in the terminal (/mcp): "Fechar" presses Esc there (P5-T126).
  app.post('/sessions/:id/close-dialog', { schema: { params: SessionParams, headers: Headers } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) =>
      closeSessionDialog(callerOf(request, ctx), gateway, vault, request.params.key, request.params.id),
    ),
  )

  app.post('/sessions/:id/park', { schema: { params: SessionParams, headers: Headers } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) =>
      parkSessionNow(callerOf(request, ctx), gateway, request.params.key, request.params.id),
    ),
  )

  app.post('/sessions/:id/reopen', { schema: { params: SessionParams, headers: Headers } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) =>
      reopenSession(callerOf(request, ctx), request.params.key, request.params.id),
    ),
  )

  // A fresh session with the inputs session :id was opened with (a routine section of the sessions page opens its
  // sessions this way); reopen continues the old conversation instead.
  app.post('/sessions/:id/again', { schema: { params: SessionParams, headers: Headers } }, (request, reply) =>
    mutateIdempotent(db, request, reply, (ctx) =>
      openSessionAgain(callerOf(request, ctx), request.params.key, request.params.id),
    ),
  )

  app.post(
    '/sessions/:id/attachments',
    { bodyLimit: FILE_BODY_LIMIT, schema: { params: SessionParams, headers: Headers, body: SessionFileInput } },
    (request, reply) =>
      mutateIdempotent(db, request, reply, (ctx) =>
        addSessionFile(callerOf(request, ctx), request.params.key, request.params.id, request.body),
      ),
  )

  // Always a download: a dropped HTML or SVG file never runs as a page of the control plane's origin.
  app.get(
    '/sessions/:id/attachments/:attachment',
    { schema: { params: Type.Object({ key: Key, id: Key, attachment: Key }) } },
    async (request, reply) => {
      const ctx = memberCtx(db, request)
      const { key, id, attachment } = request.params
      const file = await readSessionFile(callerOf(request, ctx), key, id, attachment)
      return reply
        .header('content-type', 'application/octet-stream')
        .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`)
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('cache-control', 'private, max-age=3600')
        .send(file.content)
    },
  )

  app.get(
    '/sessions/:id/pty',
    {
      websocket: true,
      schema: {
        params: SessionParams,
        querystring: Type.Object(
          {
            cols: Type.Integer({ minimum: 20, maximum: 1000, default: 120 }),
            rows: Type.Integer({ minimum: 5, maximum: 500, default: 32 }),
          },
          { additionalProperties: false },
        ),
      },
    },
    (socket, request) => {
      attach(socket, request).catch((err) => {
        const code = (err as { code?: string }).code ?? 'DR501'
        if (code === 'DR501') request.log.error({ err }, 'terminal attach failed')
        closeWith(socket, code)
      })
    },
  )

  async function attach(socket: WebSocket, request: FastifyRequest) {
    const { key, id } = request.params as { key: string; id: string }
    const size = request.query as { cols: number; rows: number }
    if (request.headers.authorization === undefined) {
      const origin = request.headers.origin
      if (origin === undefined || !(app.sessionAuth?.origins ?? []).includes(origin)) {
        fail('DR402', { method: 'GET', route: request.url, reason: 'comes from another origin' })
      }
    }
    const ctx = memberCtx(db, request)
    const caller = callerOf(request, ctx)
    const steer = await canSteer(caller, key, id)
    const { session, allowed, machineId } = steer
    if (session.state === 'ended' || session.state === 'parked' || TERMINAL.includes(session.run.state)) {
      fail('DR355', { run: session.run.id })
    }
    if (machineId === null || session.run.state !== 'running') fail('DR355', { run: session.run.id })
    const runId = session.run.id
    const redact = await runRedactor(ctx, vault, runId)
    const { id: attachId } = await run(ctx, (trx) =>
      trx
        .insertInto('session_attaches')
        .values({
          tenant_id: ctx.tenantId,
          session_id: id,
          run_id: runId,
          member_id: ctx.actor.id,
          by_run_id: caller.run?.runId ?? null,
          can_write: allowed,
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    )
    const counts = { bytes: 0, frames: 0, resizes: 0 }
    let refused = false
    const viewer: TerminalViewer = {
      output(data, snapshot) {
        if (snapshot) socket.send(JSON.stringify({ type: 'reset' }))
        socket.send(data)
      },
      closed(error) {
        closeWith(socket, error)
      },
    }
    socket.send(JSON.stringify({ type: 'attached', session: id, run: runId, canWrite: allowed }))
    if (!gateway.terminals.attach(machineId, runId, size, redact, viewer)) {
      await endAttach(ctx, attachId, counts)
      fail('DR355', { run: runId })
    }
    socket.on('message', (data, binary) => {
      if (!allowed) {
        if (!refused) socket.send(JSON.stringify({ type: 'error', code: 'DR456' }))
        refused = true
        return
      }
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
      if (binary) {
        if (bytes.length === 0 || bytes.length > MAX_INPUT_BYTES) return
        counts.bytes += bytes.length
        counts.frames += 1
        gateway.terminals.input(runId, bytes)
        return
      }
      const control = parseControl(bytes.toString('utf8'))
      if (control) {
        counts.resizes += 1
        gateway.terminals.resize(runId, control)
      }
    })
    socket.on('close', () => {
      gateway.terminals.detach(runId, viewer)
      endAttach(ctx, attachId, counts).catch((err) => request.log.error({ err }, 'terminal attach audit failed'))
    })
  }

  function endAttach(ctx: Ctx, attachId: string, counts: { bytes: number; frames: number; resizes: number }) {
    return run({ db, tenantId: ctx.tenantId }, (trx) =>
      trx
        .updateTable('session_attaches')
        .set({
          ended_at: sql<Date>`now()`,
          input_bytes: counts.bytes,
          input_frames: counts.frames,
          resizes: counts.resizes,
        })
        .where('id', '=', attachId)
        .execute(),
    )
  }
}

// A resize, the only text frame a viewer sends; anything else is ignored.
function parseControl(text: string): { cols: number; rows: number } | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  const { type, cols, rows } = (value ?? {}) as { type?: unknown; cols?: unknown; rows?: unknown }
  const fits = (n: unknown, min: number, max: number): n is number =>
    Number.isInteger(n) && (n as number) >= min && (n as number) <= max
  return type === 'resize' && fits(cols, 20, 1000) && fits(rows, 5, 500) ? { cols, rows } : null
}

// WebSocket close 4xxx with the error code as the reason (`DR355`), or a normal close when the run ended.
function closeWith(socket: WebSocket, code: string | null) {
  if (socket.readyState === socket.CLOSED || socket.readyState === socket.CLOSING) return
  if (code === null) socket.close(1000, 'ended')
  else socket.close(4000 + Number(code.slice(2)), code)
}
