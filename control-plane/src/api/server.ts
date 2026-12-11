import { stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import fastifyStatic from '@fastify/static'
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox'
import fastifyWebsocket from '@fastify/websocket'
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
  type RouteOptions,
} from 'fastify'
import type { Kysely } from 'kysely'
import pkg from '../../package.json' with { type: 'json' }
import type { RemoteAccess } from '../auth/remote-access.ts'
import { CLIENT_IP_HEADER, type SessionAuth } from '../auth/session.ts'
import type { TokenOwner } from '../auth/tokens.ts'
import { defaultArtifactsRoot, defaultLogsRoot } from '../config.ts'
import { toDevRoundsError } from '../convert-error.ts'
import type { Database } from '../db/schema.ts'
import { Drawers } from '../engines/browser/drawer.ts'
import { PoolReports } from '../engines/browser/pool.ts'
import { DevRoundsError, explain, fail } from '../errors/error.ts'
import { executorRoutes, MAX_PAYLOAD, type SchedulerPoke, Sessions } from '../executor/gateway.ts'
import { LiveHub } from '../live/hub.ts'
import { PairingLimiter } from '../machines/pairing.ts'
import { Vault } from '../secrets/vault.ts'
import type { Telemetry } from '../telemetry/otel.ts'
import { accountRoutes } from './account-routes.ts'
import { agentRoutes } from './agent-routes.ts'
import { artifactRoutes, artifactUploadRoutes, unlistedArtifactRoutes } from './artifact-routes.ts'
import { blueprintRoutes } from './blueprint-routes.ts'
import { browserHubRoutes, browserRoutes } from './browser-routes.ts'
import { clientAddress, NO_PROXY, type ProxyTrust, secureLink } from './client-address.ts'
import { codeRoutes } from './code-routes.ts'
import { conventionRoutes } from './convention-routes.ts'
import { experimentRoutes } from './experiment-routes.ts'
import { flowRoutes } from './flow-routes.ts'
import { gateRoutes } from './gate-routes.ts'
import { hubRoutes } from './hub-routes.ts'
import { jobRoutes } from './job-routes.ts'
import { liveRoutes } from './live-routes.ts'
import { machineRoutes } from './machine-routes.ts'
import { mailCalendarConsentRoutes, mailCalendarRoutes } from './mail-calendar-routes.ts'
import { messagingRoutes } from './messaging-routes.ts'
import { moduleRoutes } from './module-routes.ts'
import { notificationRoutes, pushRoutes } from './notification-routes.ts'
import { patrolRoutes } from './patrol-routes.ts'
import { poolRoutes } from './pool-routes.ts'
import { prefRoutes } from './pref-routes.ts'
import { projectListRoutes } from './project-list-routes.ts'
import { providerRoutes } from './provider-routes.ts'
import { reportRoutes } from './report-routes.ts'
import { projectRoutes } from './routes.ts'
import { runRoutes } from './run-routes.ts'
import { secretRoutes } from './secret-routes.ts'
import { sessionRoutes } from './session-routes.ts'
import { slotRoutes } from './slot-routes.ts'
import { speechRoutes } from './speech-routes.ts'
import { statsRoutes } from './stats-routes.ts'
import { systemRoutes } from './system-routes.ts'
import { triageRoutes } from './triage-routes.ts'
import { usageRoutes } from './usage-routes.ts'
import { viewRoutes } from './view-routes.ts'
import { visualCheckRoutes, visualRoutes } from './visual-routes.ts'
import { projectWebhookRoutes, webhookRoutes } from './webhook-routes.ts'

declare module 'fastify' {
  interface FastifyRequest {
    // Set by the member auth hook on every /api/projects, /api/machines, /api/secrets, /api/providers, /api/speech,
    // /api/messaging, /api/push, /api/system and the session routes (a run's hub token there acts as an agent member, api/session-routes.ts),
    // and every member /api/hub route; null elsewhere.
    owner: TokenOwner | null
    // Who the client is behind the TLS proxy (api/client-address.ts); what rate limits and pairing buckets key by.
    // request.ip is never used for that: Fastify's own trustProxy is left off, so it is always the socket's address.
    readonly clientIp: string
    // Whether the link to the client is encrypted (api/client-address.ts secureLink); the executor gateway keeps it
    // per session, and a run with secrets goes only to a secure one (DR373).
    readonly secureLink: boolean
  }
  interface FastifyInstance {
    // Read by the member auth hook (members.ts); null when session login is off.
    sessionAuth: SessionAuth | null
  }
}

export type ServerOptions = {
  db: Kysely<Database>
  logger?: FastifyServerOptions['logger']
  // Built by Task 10; served at `/` only when the directory exists.
  webDir?: string
  // One per process, shared by the gateway and the routes that reach executors; tests pass their own.
  sessions?: Sessions
  // Tests pass one on a manual clock.
  pairingLimiter?: PairingLimiter
  // Where run log segments are written (runs/log-store.ts); `serve` passes the configured one.
  logsRoot?: string
  // Where private artifacts are stored (providers/local-fs/storage.ts); tests pass a temporary one.
  artifactsRoot?: string
  // The OpenTelemetry exporter (telemetry/otel.ts); none, the default, means no spans.
  telemetry?: Telemetry | null
  // Woken by the gateway after each HelloAck and MachineReport (scheduler/scheduler.ts); `serve` passes its own.
  scheduler?: SchedulerPoke
  // The executor session ping interval (executor/gateway.ts PING_MS); tests pass a short one.
  pingMs?: number
  // Session login (auth/session.ts); `serve` builds it only when authSecret is set. Without it /api/auth/* has no route
  // and the member routes take API tokens only.
  sessionAuth?: SessionAuth
  // The vault (secrets/vault.ts), shared with the scheduler; `serve` passes the one holding the KEK it read. Without
  // one there is no KEK, and every secret operation that encrypts or decrypts answers DR505.
  vault?: Vault
  // Fans live events out to the web view's streams (live/hub.ts); `serve` starts its LISTEN. Without one the server
  // builds its own, which never LISTENs: its streams get only the events this process publishes.
  live?: LiveHub
  // Remote access through Cloudflare Access (auth/remote-access.ts); `serve` builds it from server.json's `access`
  // block. Without one no host is public and nothing changes.
  remoteAccess?: RemoteAccess | null
  // Called for every route as it is registered, root ones included; the cross-tenant suite lists them with it, so a
  // new route cannot slip past it (tenancy/cross-tenant.test.ts).
  onRoute?: (route: RouteOptions) => void
  // The TLS proxy in front of `serve` (config trustProxy and clientIpHeader); none, the default, means every socket is
  // its own client.
  proxyTrust?: ProxyTrust
  // The public origin unlisted artifact URLs are built on (config publicUrl).
  publicUrl?: string
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

const DEFAULT_WEB_DIR = fileURLToPath(new URL('../../../web/dist', import.meta.url))

// Fastify's own 4xx errors (bad JSON, unsupported media type, body too large) reach clients as DR101.
function inputError(err: FastifyError): DevRoundsError | null {
  if (err.validation) {
    const [first] = err.validation
    // Ajv points at the parent object for a missing or unknown field; name the field itself.
    const field = first.params.missingProperty ?? first.params.additionalProperty
    // An absent reason is the same DR104 the service answers for a blank one.
    if (err.validationContext === 'body' && first.keyword === 'required' && field === 'reason' && !first.instancePath) {
      return new DevRoundsError('DR104')
    }
    const reasons: Record<string, string> = {
      additionalProperties: 'is not a known field',
      enum: `must be one of ${String(first.params.allowedValues).replaceAll(',', ', ')}`,
    }
    const reason = reasons[first.keyword] ?? first.message
    // Body paths read like the service's (`/title`); query and params name their part (`querystring/limit`).
    const path = `${first.instancePath}${field === undefined ? '' : `/${String(field)}`}` || '/'
    const where = err.validationContext === 'body' ? '' : err.validationContext
    return new DevRoundsError('DR101', { path: `${where ?? ''}${path}`, reason: reason ?? 'is invalid' })
  }
  if (err.code?.startsWith('FST_') && err.statusCode !== undefined && err.statusCode < 500) {
    return new DevRoundsError('DR101', { path: '/', reason: err.message })
  }
  return null
}

export function buildServer(opts: ServerOptions) {
  const app = Fastify({
    logger: opts.logger ?? true,
    // Reject unknown body fields instead of silently dropping them.
    ajv: { customOptions: { removeAdditional: false } },
  }).withTypeProvider<TypeBoxTypeProvider>()

  if (opts.onRoute) app.addHook('onRoute', opts.onRoute)
  app.decorateRequest('owner', null)
  const proxyTrust = opts.proxyTrust ?? NO_PROXY
  app.decorateRequest('clientIp', {
    getter(this: FastifyRequest) {
      return clientAddress(this.socket.remoteAddress ?? '', this.headers, proxyTrust)
    },
  })
  app.decorateRequest('secureLink', {
    getter(this: FastifyRequest) {
      return secureLink(this.socket.remoteAddress ?? '', this.headers, proxyTrust)
    },
  })
  app.decorate('sessionAuth', opts.sessionAuth ?? null)

  for (const type of ['text/yaml', 'application/yaml']) {
    app.addContentTypeParser(type, { parseAs: 'string' }, (_req, body, done) => done(null, body))
  }

  app.setErrorHandler((err: FastifyError, request, reply) => {
    const error = inputError(err) ?? toDevRoundsError(err)
    const { text, hint, httpStatus } = explain(error.code, error.data)
    // 5xx data carries raw internal messages (DR501's cause): log it, never send it.
    if (httpStatus >= 500) request.log.error({ err, code: error.code, data: error.data }, 'request failed')
    const data = httpStatus >= 500 ? {} : error.data
    return reply.code(httpStatus).send({ code: error.code, text, hint, data })
  })

  // Not DR201: that one is about plan keys. A wrong route usually means the CLI and the server versions differ.
  app.setNotFoundHandler(async (request) => fail('DR202', { route: `${request.method} ${request.url}` }))

  // A public-host request (P5-T125) passes the Access check before anything else, health and static files included;
  // the member auth of each route still follows. Writes and stream opens on it are audited.
  const remote = opts.remoteAccess ?? null
  if (remote) {
    app.addHook('onRequest', async (request) => {
      if (!remote.isPublicHost(request.headers.host)) return
      const admission = await remote.admit(request.headers['cf-access-jwt-assertion'])
      if (!admission.ok) {
        if (admission.code === 'DR507') fail('DR507')
        fail('DR405')
      }
      const stream = request.headers.upgrade?.toLowerCase() === 'websocket'
      if (stream || WRITE_METHODS.has(request.method)) {
        await remote.audit(admission.email, stream ? 'STREAM' : request.method, request.url)
      }
    })
  }

  const { sessionAuth } = opts
  if (sessionAuth) app.register(authRoutes, { sessionAuth })

  const sessions = opts.sessions ?? new Sessions()
  const limiter = opts.pairingLimiter ?? new PairingLimiter()
  app.register(fastifyWebsocket, { options: { maxPayload: MAX_PAYLOAD } })
  app.register(projectRoutes, { prefix: '/api/projects/:key', db: opts.db })
  const logsRoot = opts.logsRoot ?? defaultLogsRoot()
  const telemetry = opts.telemetry ?? null
  const vault = opts.vault ?? new Vault(null)
  // `kek` names where the vault key lives (null: none loaded): a cloud deployment shows `kek/file` (P6 §2R R4).
  app.get('/api/health', async () => ({ ok: true, version: pkg.version, kek: vault.provider }))
  app.register(runRoutes, { prefix: '/api/projects/:key', db: opts.db, sessions, logsRoot, vault })
  app.register(agentRoutes, { prefix: '/api/projects/:key', db: opts.db, vault })
  app.register(sessionRoutes, { prefix: '/api/projects/:key', db: opts.db, sessions, vault })
  app.register(jobRoutes, { prefix: '/api/projects/:key', db: opts.db })
  app.register(patrolRoutes, { prefix: '/api/projects/:key', db: opts.db })
  app.register(experimentRoutes, { prefix: '/api/projects/:key', db: opts.db })
  app.register(gateRoutes, { prefix: '/api/projects/:key', db: opts.db, sessions })
  app.register(flowRoutes, { prefix: '/api/projects/:key', db: opts.db, sessions })
  app.register(triageRoutes, { prefix: '/api/projects/:key', db: opts.db })
  app.register(conventionRoutes, { prefix: '/api/projects/:key', db: opts.db })
  app.register(viewRoutes, { prefix: '/api/projects/:key', db: opts.db })
  app.register(statsRoutes, { prefix: '/api/projects/:key', db: opts.db })
  app.register(slotRoutes, { prefix: '/api/projects/:key', db: opts.db })
  app.register(reportRoutes, { prefix: '/api/projects/:key', db: opts.db })
  app.register(prefRoutes, { prefix: '/api/projects/:key', db: opts.db })
  const live = opts.live ?? new LiveHub(app.log)
  // Whether a machine is connected lives only in this process, so its sessions publish the change themselves.
  const unwatch = sessions.watch((tenantId, machineId) =>
    live.publish({ tenant: tenantId, project: null, topic: 'machine', key: machineId }),
  )
  app.addHook('onClose', async () => unwatch())
  app.register(liveRoutes, { prefix: '/api/projects/:key', db: opts.db, live })
  // The machines' browser pool reports (engines/browser/pool.ts): written by each hub, read by members.
  const pools = new PoolReports()
  app.register(machineRoutes, { prefix: '/api/machines', db: opts.db, sessions, pools })
  app.register(poolRoutes, { prefix: '/api/pools', db: opts.db, sessions, publicUrl: opts.publicUrl })
  app.register(secretRoutes, { prefix: '/api/secrets', db: opts.db, vault })
  app.register(hubRoutes, { prefix: '/api/hub', db: opts.db, vault, pools, logsRoot })
  // The browser drawer (P5-T22): each machine's hub keeps a socket here, and members' drawers are relayed over it.
  const drawers = new Drawers()
  app.register(browserHubRoutes, { prefix: '/api/hub', db: opts.db, drawers })
  app.register(browserRoutes, { prefix: '/api/projects/:key', db: opts.db, drawers, vault })
  const artifactsRoot = opts.artifactsRoot ?? defaultArtifactsRoot()
  app.register(artifactUploadRoutes, {
    prefix: '/api/artifacts',
    db: opts.db,
    vault,
    artifactsRoot,
    publicUrl: opts.publicUrl,
  })
  app.register(unlistedArtifactRoutes, { db: opts.db, vault, artifactsRoot })
  app.register(artifactRoutes, { prefix: '/api/projects/:key', db: opts.db, vault, artifactsRoot })
  app.register(visualCheckRoutes, { prefix: '/api/projects/:key', db: opts.db, vault, artifactsRoot })
  app.register(visualRoutes, { prefix: '/api/projects/:key', db: opts.db })
  app.register(codeRoutes, { prefix: '/api/projects/:key', db: opts.db, vault })
  app.register(providerRoutes, { prefix: '/api/providers', db: opts.db })
  app.register(speechRoutes, { prefix: '/api/speech', db: opts.db, vault })
  app.register(messagingRoutes, { prefix: '/api/messaging', db: opts.db, vault })
  app.register(mailCalendarRoutes, { prefix: '/api/mail-calendar', db: opts.db, vault })
  app.register(mailCalendarConsentRoutes, { prefix: '/api/mail-calendar', db: opts.db, vault })
  app.register(notificationRoutes, { prefix: '/api/projects/:key', db: opts.db, vault, sessions })
  app.register(pushRoutes, { prefix: '/api/push', db: opts.db, vault, sessions })
  app.register(webhookRoutes, { prefix: '/api', db: opts.db, vault })
  app.register(projectWebhookRoutes, { prefix: '/api/projects/:key', db: opts.db, vault })
  app.register(systemRoutes, { prefix: '/api/system', db: opts.db, sessions })
  app.register(accountRoutes, { prefix: '/api/account', db: opts.db })
  app.register(usageRoutes, { prefix: '/api/usage', db: opts.db })
  app.register(projectListRoutes, { prefix: '/api/projects', db: opts.db })
  app.register(blueprintRoutes, { prefix: '/api/blueprints', db: opts.db, vault })
  app.register(moduleRoutes, { prefix: '/api/modules', db: opts.db, vault })
  app.register(executorRoutes, {
    prefix: '/api/executor',
    db: opts.db,
    sessions,
    limiter,
    logsRoot,
    telemetry,
    scheduler: opts.scheduler,
    pingMs: opts.pingMs,
    vault,
    artifactsRoot,
  })

  const webDir = opts.webDir ?? DEFAULT_WEB_DIR
  app.register(async (instance) => {
    const found = await stat(webDir).then(
      (s) => s.isDirectory(),
      () => false,
    )
    // Exact /api routes win over the static wildcard in Fastify's router, so the API is never shadowed.
    if (found) await instance.register(fastifyStatic, { root: webDir, prefix: '/' })
  })

  return app
}

// Better Auth parses bodies itself. This plugin reads every body as text under the server's bodyLimit and hands it over
// as `raw.body`, which Better Auth's node handler uses once the stream is consumed. Encapsulated: the rest of the API
// keeps its JSON and YAML parsers.
async function authRoutes(app: FastifyInstance, { sessionAuth }: { sessionAuth: SessionAuth }): Promise<void> {
  app.removeAllContentTypeParsers()
  app.addContentTypeParser('*', { parseAs: 'string', bodyLimit: app.initialConfig.bodyLimit }, (_req, body, done) =>
    done(null, body),
  )
  app.route({
    method: ['GET', 'POST'],
    url: '/api/auth/*',
    handler: async (request, reply) => {
      reply.hijack()
      const raw = request.raw as typeof request.raw & { body?: unknown }
      raw.body = request.body
      raw.headers[CLIENT_IP_HEADER] = request.clientIp
      try {
        await sessionAuth.handler(raw, reply.raw)
      } catch (err) {
        // Hijacked: Fastify's error handler no longer answers, so an unanswered socket would hang until it times out.
        request.log.error({ err }, 'session auth request failed')
        if (!reply.raw.headersSent) {
          const { text, hint } = explain('DR501')
          reply.raw.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
          reply.raw.end(JSON.stringify({ code: 'DR501', text, hint, data: {} }))
        } else reply.raw.end()
      }
    },
  })
}

export type Server = ReturnType<typeof buildServer>
