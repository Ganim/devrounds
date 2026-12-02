import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { FastifyRequest } from 'fastify'
import type { Kysely } from 'kysely'
import type { WebSocket } from 'ws'
import { bearer } from '../auth/tokens.ts'
import type { Database } from '../db/schema.ts'
import {
  type Drawers,
  type DrawerViewer,
  drawerMachine,
  drawerView,
  type HubChannel,
  liveDrawerHub,
  resolveDrawerLogin,
} from '../engines/browser/drawer.ts'
import { drawerUrlProblem, parseViewerMessage, VIEWPORT_LIMITS } from '../engines/browser/drawer-protocol.ts'
import { ERROR_CODES, type ErrorCode } from '../errors/codes.ts'
import { explain, fail } from '../errors/error.ts'
import type { Vault } from '../secrets/vault.ts'
import { authenticateMembers, memberCtx } from './members.ts'

// The browser drawer (P5-T22, engines/browser/drawer.ts). Two audiences, each in its own plugin so their auth hooks
// never mix:
// - the machine's hub keeps one socket open on GET /api/hub/browser/drawer with its own run's token (DR454 for any
//   other token or a revoked machine, before the upgrade), and serves every drawer of the machine over it. While one
//   hub run holds the machine another run's socket is closed with DR359; the token is read again every
//   HUB_RECHECK_MS and before each open and login (drawer.ts), so a hub whose run ended loses its socket.
// - members: GET /api/projects/:key/browser lists where a drawer can open and the logins granted to the caller; GET
//   /api/projects/:key/browser/drawer is the drawer itself, a WebSocket. Only a human opens one (DR453): the drawer is a
//   person's own browser, and an agent has the pool's tools (engine.ts). The browser sends the session cookie on a
//   WebSocket from any page, so a cookie attach must come from the web view's own origin (DR402), as for a terminal.
// A refusal after the upgrade closes the socket with 4000 + the code's number and the code as the reason.

type DrawerHub = Awaited<ReturnType<typeof liveDrawerHub>>

const Key = Type.String({ minLength: 1, maxLength: 200 })
const Side = Type.Integer({ minimum: VIEWPORT_LIMITS.min, maximum: VIEWPORT_LIMITS.max })

declare module 'fastify' {
  interface FastifyRequest {
    // Set on the hub's drawer socket; null elsewhere.
    drawerHub: DrawerHub | null
  }
}

const knownCode = (code: unknown): code is ErrorCode =>
  typeof code === 'string' && (ERROR_CODES as readonly string[]).includes(code)

// A code no one defined (a hub's, say) closes as DR501: the close code must stay in 4000-4999.
function closeWith(socket: WebSocket, code: string | null) {
  if (socket.readyState === socket.CLOSED || socket.readyState === socket.CLOSING) return
  if (code === null) return socket.close(1000, 'ended')
  const known = knownCode(code) ? code : 'DR501'
  socket.close(4000 + Number(known.slice(2)), known)
}

// How often a connected hub's run, token and machine are read again: a run that ends or a machine that is revoked
// loses its socket within this, even with no drawer open.
const HUB_RECHECK_MS = 30_000

/** An error for the viewer, with the words the web view shows (errors/words.ts). */
function errorMessage(code: string, data: Record<string, unknown> = {}) {
  const known = knownCode(code) ? code : 'DR501'
  const { text, hint } = explain(known, known === 'DR501' ? {} : data)
  return { t: 'error', code: known, text, hint }
}

export const browserHubRoutes: FastifyPluginAsyncTypebox<{ db: Kysely<Database>; drawers: Drawers }> = async (
  app,
  { db, drawers },
) => {
  app.decorateRequest('drawerHub', null)
  app.addHook('onRequest', async (request) => {
    request.drawerHub = await liveDrawerHub(db, bearer(request.headers.authorization))
  })

  app.get('/browser/drawer', { websocket: true }, (socket, request) => {
    const server = request.drawerHub as DrawerHub
    const token = bearer(request.headers.authorization)
    const channel: HubChannel = {
      tenantId: server.tenantId,
      hubRun: server.runId,
      machine: server.machine,
      startedByHuman: server.startedByHuman,
      live: () =>
        liveDrawerHub(db, token).then(
          (now) => now.runId === server.runId && now.machineId === server.machineId,
          () => false,
        ),
      send: (data) => {
        if (socket.readyState === socket.OPEN) socket.send(data)
      },
      close: (code) => closeWith(socket, code),
    }
    let gone = false
    let recheck: NodeJS.Timeout | undefined
    socket.on('close', () => {
      gone = true
      clearInterval(recheck)
      drawers.hubGone(server.machineId, channel)
    })
    drawers.connectHub(server.machineId, channel).then(
      () => {
        // The socket may have closed while the held channel was checked.
        if (gone) return drawers.hubGone(server.machineId, channel)
        recheck = setInterval(() => {
          channel.live().then((live) => {
            if (!live) closeWith(socket, 'DR454')
          })
        }, HUB_RECHECK_MS)
        recheck.unref()
      },
      (err: { code?: string }) => closeWith(socket, err.code ?? 'DR501'),
    )
    socket.on('message', (data, binary) => {
      // Nothing a hub sends may take the server down: a bad message is logged and dropped.
      try {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
        drawers.fromHub(server.machineId, bytes, binary)
      } catch (err) {
        request.log.error({ err }, 'browser drawer hub message failed')
      }
    })
  })
}

export const browserRoutes: FastifyPluginAsyncTypebox<{
  db: Kysely<Database>
  drawers: Drawers
  vault: Vault
}> = async (app, { db, drawers, vault }) => {
  authenticateMembers(app, db)

  app.get('/browser', { schema: { params: Type.Object({ key: Key }) } }, (request) => {
    const ctx = memberCtx(db, request)
    return drawerView(ctx, drawers, { projectKey: request.params.key, memberId: ctx.actor.id })
  })

  app.get(
    '/browser/drawer',
    {
      websocket: true,
      schema: {
        params: Type.Object({ key: Key }),
        querystring: Type.Object(
          {
            machine: Type.String({ minLength: 1, maxLength: 200 }),
            width: Type.Optional(Side),
            height: Type.Optional(Side),
            mobile: Type.Optional(Type.Boolean()),
            url: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
          },
          { additionalProperties: false },
        ),
      },
    },
    (socket, request) => {
      open(socket, request).catch((err) => {
        const code = (err as { code?: string }).code ?? 'DR501'
        if (code === 'DR501') request.log.error({ err }, 'browser drawer failed')
        closeWith(socket, code)
      })
    },
  )

  async function open(socket: WebSocket, request: FastifyRequest) {
    const { key } = request.params as { key: string }
    const query = request.query as { machine: string; width?: number; height?: number; mobile?: boolean; url?: string }
    if (request.headers.authorization === undefined) {
      const origin = request.headers.origin
      if (origin === undefined || !(app.sessionAuth?.origins ?? []).includes(origin)) {
        fail('DR402', { method: 'GET', route: request.url, reason: 'comes from another origin' })
      }
    }
    const ctx = memberCtx(db, request)
    if (ctx.actor.kind !== 'human') fail('DR453', { action: 'open the browser drawer' })
    const url = query.url ?? null
    if (url !== null) {
      const problem = drawerUrlProblem(url)
      if (problem !== null) fail('DR101', { path: 'querystring/url', reason: problem })
    }
    const machine = await drawerMachine(ctx, query.machine)
    let ended = false
    const sendText = (message: Record<string, unknown>) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message))
    }
    const viewer: DrawerViewer = {
      // A hub's error carries its code and data only; the viewer gets the words for it.
      text: (message) =>
        sendText(
          message.t === 'error'
            ? errorMessage(String(message.code), (message.data ?? {}) as Record<string, unknown>)
            : message,
        ),
      frame(data) {
        if (socket.readyState === socket.OPEN) socket.send(data, { binary: true })
      },
      closed(code) {
        ended = true
        closeWith(socket, code)
      },
    }
    const session = await drawers.open(
      {
        tenantId: ctx.tenantId,
        machineId: machine.id,
        machine: machine.name,
        memberId: ctx.actor.id,
        viewport: { width: query.width ?? 1280, height: query.height ?? 800, mobile: query.mobile ?? false },
        url,
      },
      viewer,
    )
    // The viewer may have left while the hub was checked: its close event is past, so close the session here.
    if (socket.readyState !== socket.OPEN) return drawers.close(session)
    sendText({ t: 'opened', machine: machine.name })
    socket.on('message', (data, binary) => {
      if (binary) return
      const message = parseViewerMessage((Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)).toString())
      if (message === null) return
      if (message.t === 'navigate') {
        const problem = drawerUrlProblem(message.url)
        if (problem !== null) return sendText(errorMessage('DR101', { path: '/url', reason: problem }))
      }
      if (message.t !== 'login') return drawers.fromViewer(session, message)
      drawers
        .applyLogin(session, message.name, () =>
          resolveDrawerLogin(ctx, vault, {
            projectKey: key,
            memberId: ctx.actor.id,
            name: message.name,
            url: drawers.pageOf(session)?.url ?? null,
          }),
        )
        .catch((err: { code?: string; data?: Record<string, unknown> }) => {
          if (err.code === undefined) request.log.error({ err }, 'browser drawer login failed')
          sendText(errorMessage(err.code ?? 'DR501', err.data))
        })
    })
    socket.on('close', () => {
      if (!ended) drawers.close(session)
    })
  }
}
