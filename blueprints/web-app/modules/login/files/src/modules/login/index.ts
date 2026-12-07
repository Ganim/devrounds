import { betterAuth } from 'better-auth'
import { getMigrations } from 'better-auth/db/migration'
import { toNodeHandler } from 'better-auth/node'
import type { Kysely } from 'kysely'
import type { AppModule, ModuleContext } from '../../modules.ts'
import { authOptions, CLIENT_IP_HEADER } from './auth.ts'
import { loadLoginSettings } from './settings.ts'

export default function create({ db, env }: ModuleContext): AppModule {
  const options = authOptions(loadLoginSettings(env), db as Kysely<unknown>)
  const auth = betterAuth(options)
  const handle = toNodeHandler(auth)
  return {
    id: 'login',
    async migrate() {
      const { runMigrations } = await getMigrations(options)
      await runMigrations()
    },
    routes: async (app) => {
      // Better Auth reads the request body itself: every body is kept as text and handed over as `raw.body`.
      app.removeAllContentTypeParsers()
      app.addContentTypeParser('*', { parseAs: 'string' }, (_request, body, done) => done(null, body))
      app.route({
        method: ['GET', 'POST'],
        url: '/api/auth/*',
        handler: async (request, reply) => {
          reply.hijack()
          const raw = request.raw as typeof request.raw & { body?: unknown }
          raw.body = request.body
          raw.headers[CLIENT_IP_HEADER] = request.ip
          try {
            await handle(raw, reply.raw)
          } catch (err) {
            // Hijacked: Fastify no longer answers, so an unanswered socket would hang until it times out.
            request.log.error({ err }, 'sign-in request failed')
            if (!reply.raw.headersSent) reply.raw.writeHead(500, { 'content-type': 'application/json' })
            reply.raw.end(JSON.stringify({ error: 'sign-in failed' }))
          }
        },
      })
      app.get('/api/me', async (request, reply) => {
        // No cookie, no session: answered without a database query.
        if (request.headers.cookie === undefined) return reply.code(401).send({ error: 'not signed in' })
        const session = await auth.api.getSession({ headers: new Headers(request.headers as Record<string, string>) })
        if (session === null) return reply.code(401).send({ error: 'not signed in' })
        return { id: session.user.id, email: session.user.email }
      })
    },
  }
}
