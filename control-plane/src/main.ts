#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { sql } from 'kysely'
import { IDEMPOTENCY_TTL_MS, pruneIdempotencyKeys } from './api/idempotency.ts'
import { buildServer } from './api/server.ts'
import { parseAccessConfig, RemoteAccess } from './auth/remote-access.ts'
import { startAuth } from './auth/session.ts'
import { ComputeEngine } from './compute/engine.ts'
import { VpsContainerProvider } from './compute/providers.ts'
import { configPath, defaultArtifactsRoot, loadServerConfig } from './config.ts'
import { toDevRoundsError } from './convert-error.ts'
import { createDb } from './db/connection.ts'
import { assertMigrated } from './db/pending.ts'
import { ModelBatches } from './engines/agent-runtime/batches.ts'
import { CredentialLoop } from './engines/credentials/loop.ts'
import { pruneExpiredArtifacts } from './engines/storage/artifacts.ts'
import { WebhookLoop } from './engines/webhooks/loop.ts'
import { explain, fail } from './errors/error.ts'
import { Sessions } from './executor/gateway.ts'
import { LiveHub } from './live/hub.ts'
import { AutoReviewLoop } from './notifications/auto-review.ts'
import { PushLoop } from './notifications/loop.ts'
import { pruneLogSegments } from './runs/log-store.ts'
import { Scheduler } from './scheduler/scheduler.ts'
import { loadDpapiKek, loadFileKek } from './secrets/kek.ts'
import { Vault } from './secrets/vault.ts'
import { startTelemetry } from './telemetry/otel.ts'
import { rollupUsage } from './tenancy/usage.ts'

// The control plane. `serve` never migrates (that needs the owner URL; see `devrounds-admin migrate`) and binds to
// loopback only: the API is reached locally or through the local reverse proxy.
// Read once, at start. Without a KEK (none made yet, or DPAPI refused it) serve still runs: everything but the vault
// works, and each secret operation answers DR505 until the KEK is in place and serve restarts.
async function loadKek(path: string) {
  try {
    // DPAPI exists only on Windows; elsewhere (the cloud container) kekFile is the raw key in a Docker secret.
    const kek = process.platform === 'win32' ? await loadDpapiKek(path) : await loadFileKek(path)
    if (!kek) console.error(`no key encryption key at ${path}; secrets answer DR505 (devrounds-admin kek init)`)
    return kek
  } catch (err) {
    console.error(`key encryption key at ${path} is unusable (${toDevRoundsError(err).code}); secrets answer DR505`)
    return null
  }
}

async function serve(): Promise<void> {
  const config = await loadServerConfig()
  const db = createDb(config.databaseUrl)
  try {
    // First: a database behind the code made every query on a new column fail with DR501 until someone migrated (F-0107).
    await assertMigrated(db)
  } catch (err) {
    await db.destroy()
    throw err
  }
  // Before the gateway listens, as a HelloAck pokes the scheduler and a tick expires offers: an offer still pending
  // was made by an earlier process, and its executor may have answered while no control plane was up to hear it.
  // Each gets a full timeout again instead of being withdrawn and requeued at the first tick.
  try {
    await sql`select rearm_offers(${config.offerTimeoutS})`.execute(db)
  } catch (err) {
    await db.destroy()
    throw err
  }
  // The app logger exists only once the server is built with the telemetry; until then SDK warnings go to stderr.
  let warn = (message: string) => console.error(message)
  const telemetry = await startTelemetry(config.otlpEndpoint, undefined, (message) => warn(message))
  // Session login only once `devrounds-admin migrate` has written authSecret; until then the token API alone works.
  const sessionAuth = config.authSecret
    ? await startAuth({
        databaseUrl: config.databaseUrl,
        port: config.port,
        secret: config.authSecret,
        // The public origin is where the web view is opened behind the TLS proxy, so sign-in from it is allowed.
        extraOrigins: [...(config.publicUrl ? [config.publicUrl] : []), ...(config.webOrigins ?? [])],
      })
    : undefined
  const vault = new Vault(await loadKek(config.kekFile))
  const sessions = new Sessions()
  // The scheduler is built before the server (the gateway pokes it) and logs through the server's logger once it exists.
  const scheduler = new Scheduler({
    db,
    sessions,
    offerTimeoutS: config.offerTimeoutS,
    pollMs: config.schedulerPollS * 1000,
    telemetry,
    vault,
    log: {
      warn: (data, message) => app.log.warn(data, message),
      error: (data, message) => app.log.error(data, message),
    },
  })
  // Sends the runs of model_batch job types to their provider's batch API and lands the answers, on the scheduler's
  // poll; a batch itself is looked at once a minute.
  const modelBatches = new ModelBatches({
    db,
    vault,
    tickMs: config.schedulerPollS * 1000,
    log: {
      warn: (data, message) => app.log.warn(data, message),
      error: (data, message) => app.log.error(data, message),
    },
  })
  // Scales compute pools and reaps leaked pool machines (compute/engine.ts); idle while no tenant has an enabled pool.
  const compute = new ComputeEngine({
    db,
    sessions,
    providers: { 'vps-container': new VpsContainerProvider(sessions) },
    url: config.publicUrl ?? null,
    log: {
      warn: (data, message) => app.log.warn(data, message),
      error: (data, message) => app.log.error(data, message),
    },
  })
  const live = new LiveHub({ warn: (data, message) => app.log.warn(data, message) })
  // Pulls the relays and reconciles the linked repositories; outbound only, so serve still listens on loopback alone.
  const webhooks = new WebhookLoop({
    db,
    vault,
    log: {
      warn: (data, message) => app.log.warn(data, message),
      error: (data, message) => app.log.error(data, message),
    },
  })
  // Refreshes the user login tokens runs get from the vault (engines/credentials); outbound only, like the intake.
  const credentials = new CredentialLoop({
    db,
    vault,
    log: {
      warn: (data, message) => app.log.warn(data, message),
      error: (data, message) => app.log.error(data, message),
    },
  })
  // Pushes what is new in the notification dock to the members' subscribed browsers (notifications/loop.ts).
  const push = new PushLoop({
    db,
    vault,
    alerts: true,
    // A toast opens the web at its item: the https proxy when one is configured, else loopback.
    toasts: {
      sessions,
      origin:
        config.publicUrl ??
        config.webOrigins?.find((origin) => origin.startsWith('https://')) ??
        `http://127.0.0.1:${config.port}`,
    },
    log: {
      warn: (data, message) => app.log.warn(data, message),
      error: (data, message) => app.log.error(data, message),
    },
  })
  // Posts the RFR of pull requests that reached "waiting for review" (notifications/auto-review.ts). Idle unless the
  // file `auto-rfr-on` exists beside server.json, so it never doubles the posts of a cx-env that still does them.
  const autoReview = new AutoReviewLoop({
    db,
    vault,
    flagFile: join(dirname(configPath()), 'auto-rfr-on'),
    log: {
      warn: (data, message) => app.log.warn(data, message),
      error: (data, message) => app.log.error(data, message),
    },
  })
  const artifactsRoot = defaultArtifactsRoot()
  const accessConfig = parseAccessConfig(config.access)
  if (accessConfig && !accessConfig.complete) {
    console.error('server.json access block is incomplete; every request on its public hosts answers DR405')
  }
  const remoteAccess = accessConfig ? new RemoteAccess({ config: accessConfig, home: dirname(configPath()) }) : null
  const app = buildServer({
    remoteAccess,
    db,
    logsRoot: config.logsRoot,
    artifactsRoot,
    telemetry,
    sessions,
    scheduler,
    sessionAuth,
    vault,
    live,
    publicUrl: config.publicUrl,
    proxyTrust: config.trustProxy ? { proxies: config.trustProxy, header: config.clientIpHeader ?? null } : undefined,
  })
  warn = (message) => app.log.warn(message)
  // At start and then hourly; a failed prune is logged and the next one tries again.
  const prune = () =>
    Promise.all([
      pruneLogSegments(db, config.logsRoot, new Date(), config.logRetentionDays).catch((err) =>
        app.log.error({ err }, 'log segment prune failed'),
      ),
      // Keys live IDEMPOTENCY_TTL_MS (runIdempotent); this removes the ones whose request never came back.
      pruneIdempotencyKeys(db, new Date(Date.now() - IDEMPOTENCY_TTL_MS)).catch((err) =>
        app.log.error({ err }, 'idempotency key prune failed'),
      ),
      // Unlisted artifacts after 15 days, private after 30 (engines/storage/artifacts.ts); an object a provider refuses
      // to delete keeps its row and is tried again next hour.
      pruneExpiredArtifacts(db, vault, artifactsRoot, new Date(), {
        warn: (data, message) => app.log.warn(data, message),
      }).catch((err) => app.log.error({ err }, 'artifact prune failed')),
      // Today's usage per tenant (tenancy/usage.ts), so GET /api/usage and the admin report read what the hour saw.
      rollupUsage(db, (tenantId, err) => app.log.error({ err, tenantId }, 'usage rollup failed')).catch((err) =>
        app.log.error({ err }, 'usage rollup failed'),
      ),
    ])
  const pruning = setInterval(prune, PRUNE_EVERY_MS)
  const stop = async () => {
    clearInterval(pruning)
    // First, so no tick claims against a closing pool or offers to a closing gateway.
    await scheduler.stop()
    await compute.stop()
    await modelBatches.stop()
    await webhooks.stop()
    await credentials.stop()
    await push.stop()
    await autoReview.stop()
    await live.stop()
    // The 'disconnect' listener below keeps the IPC channel, and so this process, alive until it is closed.
    process.off('disconnect', stop)
    if (process.connected) process.disconnect()
    await app.close()
    await sessionAuth?.close()
    await db.destroy()
    await telemetry?.shutdown()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  // Only under the supervisor (it spawns serve with an IPC channel): when the supervisor dies, the channel closes and
  // serve stops too, so the next supervisor finds the port free instead of an orphan holding it.
  process.once('disconnect', stop)
  try {
    await app.listen({ host: config.host ?? '127.0.0.1', port: config.port })
  } catch (err) {
    // Release the prune timer and the IPC channel, or a serve that cannot listen (port taken) prints the error and
    // then stays up forever, and the supervisor waiting for its exit never restarts it.
    await stop()
    if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      fail('DR504', { port: config.port, holder: await portHolder(config.port) })
    }
    throw err
  }
  // LISTEN uses the server's own URL on a dedicated connection, outside the pool.
  await scheduler.start(config.databaseUrl)
  modelBatches.start()
  compute.start()
  await live.start(config.databaseUrl)
  webhooks.start()
  credentials.start()
  push.start()
  autoReview.start()
  await prune()
}

// Who listens on `port` on loopback or every address, for DR504. netstat, not Get-NetTCPConnection: no PowerShell
// start (seconds under antivirus), and the columns are the same in every Windows language, unlike the state word
// (a listener is the row whose remote address is `0.0.0.0:0`). Elsewhere, or when it cannot tell, the text stays
// generic.
async function portHolder(port: number): Promise<string> {
  const unknown = 'another process'
  if (process.platform !== 'win32') return unknown
  try {
    // Bounded: a hung netstat would keep this serve, which failed to listen, alive, and the supervisor never restarts it.
    const { stdout } = await promisify(execFile)('netstat', ['-ano', '-p', 'TCP'], {
      windowsHide: true,
      timeout: NETSTAT_TIMEOUT_MS,
    })
    for (const line of stdout.split('\n')) {
      const [proto, local, remote, , pid] = line.trim().split(/\s+/)
      if (proto !== 'TCP' || remote !== '0.0.0.0:0' || !pid) continue
      if (local === `127.0.0.1:${port}` || local === `0.0.0.0:${port}`) return `process ${pid.trim()}`
    }
  } catch {
    // Fall back to the generic text: the port being taken is the news, the pid only helps.
  }
  return unknown
}

const PRUNE_EVERY_MS = 60 * 60 * 1000
const NETSTAT_TIMEOUT_MS = 15_000

const [command] = process.argv.slice(2)
if (command === 'serve') {
  try {
    await serve()
  } catch (err) {
    const error = toDevRoundsError(err)
    const { text, hint, exitCode } = explain(error.code, error.data)
    console.error(`${error.code}: ${text}\n${hint}`)
    if (error.code === 'DR501') console.error(String(error.data.cause))
    process.exitCode = exitCode
  }
} else {
  console.error('usage: main.ts serve')
  process.exitCode = 2
}
