import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox'
import { Type } from '@sinclair/typebox'
import type { Kysely } from 'kysely'
import type { Database } from '../db/schema.ts'
import type { LiveHub, LiveMessage } from '../live/hub.ts'
import { findProject, run } from '../planning/resolve.ts'
import { authenticateMembers, memberCtx, memberOf } from './members.ts'

const Key = Type.String({ minLength: 1, maxLength: 200 })

// A comment line every 15 s keeps proxies and the browser from timing the stream out, and the caller is checked again
// every 60 s, so a stream outlives a signed-out or revoked session by at most that (P5 design call 5).
export const HEARTBEAT_MS = 15_000
export const RECHECK_MS = 60_000
// How long the browser waits before reconnecting a dropped stream on its own.
const RETRY_MS = 3000

/**
 * GET /api/projects/:key/live: the project's invalidation stream (Server-Sent Events). Each `data:` line is a
 * LiveMessage, ids only; the client refetches the matching routes. Cookie or Bearer, like every member route; the
 * tenant and project are fixed when it opens. No event ids and no Last-Event-ID replay: a client that reconnects
 * refetches what it shows instead, which a replay buffer would only save a few requests of.
 */
export const liveRoutes: FastifyPluginAsyncTypebox<{
  db: Kysely<Database>
  live: LiveHub
  heartbeatMs?: number
  recheckMs?: number
}> = async (app, { db, live, heartbeatMs = HEARTBEAT_MS, recheckMs = RECHECK_MS }) => {
  authenticateMembers(app, db)

  // Open streams, ended before the server closes: a hijacked response is never ended by Fastify, so close would wait.
  const open = new Set<() => void>()
  app.addHook('preClose', async () => {
    for (const end of open) end()
  })

  app.get('/live', { schema: { params: Type.Object({ key: Key }) } }, async (request, reply) => {
    const ctx = memberCtx(db, request)
    // Before the hijack, so an unknown project (or another tenant's) answers DR201 as JSON.
    const project = await run(ctx, (trx) => findProject(trx, request.params.key))

    reply.hijack()
    const res = reply.raw
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      // no-transform: a proxy must not compress it (a compressor buffers); X-Accel-Buffering: nginx-style proxies.
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      connection: 'keep-alive',
    })
    res.write(`retry: ${RETRY_MS}\n: open\n\n`)

    const send = (message: LiveMessage) => res.write(`data: ${JSON.stringify(message)}\n\n`)
    const unsubscribe = live.subscribe({ tenantId: ctx.tenantId, projectId: project.id, send })
    const heartbeat = setInterval(() => res.write(': ping\n\n'), heartbeatMs)
    const recheck = setInterval(() => {
      memberOf(app, db, request).then(
        (owner) => {
          if (owner.tenantId !== ctx.tenantId) end()
        },
        () => end(),
      )
    }, recheckMs)
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      open.delete(end)
      unsubscribe()
      clearInterval(heartbeat)
      clearInterval(recheck)
      res.end()
    }
    open.add(end)
    res.on('close', end)
  })
}
