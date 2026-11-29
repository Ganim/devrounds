import { type Kysely, sql } from 'kysely'
import type { Database } from '../../db/schema.ts'
import { DevRoundsError, fail } from '../../errors/error.ts'
import type { Trx } from '../../planning/resolve.ts'
import type { SchedulerLog } from '../../scheduler/scheduler.ts'
import { NO_REDACTION, type Redactor } from '../../secrets/redact.ts'
import type { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import type { HubProvider } from '../hub/contract.ts'
import { findHubProvider, findWebhookSource, listWebhookRelays, listWebhookSources } from '../registry.ts'
import type { KnownPull, RelayDelivery, WebhookRelay, WebhookSource } from './contract.ts'
import { ingest } from './intake.ts'
import { intakeIo } from './io.ts'

// The webhook intake loop of `serve` (P4 design §2.G 35). Every PULL_EVERY_MS it pulls each tenant's relay (tenants
// with an enabled relay that has an address, webhook_relay_tenants in 0040) and, for each delivery: finds its source,
// verifies the signature on the raw body with the source's webhook secret from the vault, ingests it (intake.ts) in
// one transaction, and only after that commits acknowledges it to the relay. A delivery that cannot be handled now
// (the webhook secret missing or ungranted, the database down) is not acknowledged and comes again next pull; one that
// can never be (no delivery id, an unknown source) is acknowledged and dropped with a warning.
//
// Every RECONCILE_EVERY_MS it reconciles: for each linked repository of a source that reconciles, the source compares
// the open pull requests the engine knows with the host's and makes up an event per change (reconcile in contract.ts),
// ingested like a delivery. A delivery the relay lost (or the relay itself down) delays a round by at most that long.
//
// Each pass's outcome is a webhook_status row per tenant (`devrounds webhook status`), its error redacted of every
// vault value the pass read. Passes never overlap: a slow one delays the next.

export const PULL_EVERY_MS = 10_000
export const RECONCILE_EVERY_MS = 10 * 60 * 1000
const PULL_BATCH = 100
// A pass drains at most this many batches per tenant, so one flooded tenant cannot hold the others.
const MAX_BATCHES = 10
// Requests one repository's reconciliation may send: the open list, one check-suites read per open pull request, one
// read per pull request that closed.
const RECONCILE_MAX_REQUESTS = 250

export type WebhookLoopOptions = {
  db: Kysely<Database>
  vault: Vault
  log: SchedulerLog
  pullEveryMs?: number
  reconcileEveryMs?: number
}

type PassError = { code: string; data: Record<string, unknown> }

function errorOf(err: unknown, redact: Redactor): PassError {
  if (err instanceof DevRoundsError) {
    return { code: err.code, data: JSON.parse(redact(JSON.stringify(err.data))) as Record<string, unknown> }
  }
  return { code: 'DR501', data: {} }
}

async function recordStatus(
  db: Kysely<Database>,
  tenantId: string,
  pass: 'pull' | 'reconcile',
  error: PassError | null,
): Promise<void> {
  const at = `last_${pass}_at` as const
  const okAt = `last_${pass}_ok_at` as const
  const errorColumn = `last_${pass}_error` as const
  const values = {
    [at]: sql<Date>`now()`,
    [errorColumn]: error === null ? null : JSON.stringify(error),
    ...(error === null ? { [okAt]: sql<Date>`now()` } : {}),
  }
  await withTenant(db, tenantId, (trx) =>
    trx
      .insertInto('webhook_status')
      .values({ tenant_id: tenantId, ...values })
      .onConflict((oc) => oc.column('tenant_id').doUpdateSet(values))
      .execute(),
  )
}

function sourceProvider(source: WebhookSource): HubProvider {
  return findHubProvider(source.id) ?? fail('DR501', { reason: `webhook source ${source.id} has no provider` })
}

export class WebhookLoop {
  readonly #o: WebhookLoopOptions
  #pullTimer: NodeJS.Timeout | undefined
  #reconcileTimer: NodeJS.Timeout | undefined
  #pulling: Promise<number> | undefined
  #reconciling: Promise<number> | undefined
  #stopped = false

  constructor(o: WebhookLoopOptions) {
    this.#o = o
  }

  start(): void {
    if (this.#stopped) return
    this.#pullTimer = setInterval(() => void this.pullOnce(), this.#o.pullEveryMs ?? PULL_EVERY_MS)
    this.#reconcileTimer = setInterval(() => void this.reconcileOnce(), this.#o.reconcileEveryMs ?? RECONCILE_EVERY_MS)
  }

  async stop(): Promise<void> {
    this.#stopped = true
    clearInterval(this.#pullTimer)
    clearInterval(this.#reconcileTimer)
    await Promise.all([this.#pulling, this.#reconciling])
  }

  /** One pull of every tenant's relay; resolves with how many deliveries were stored (duplicates not counted). */
  pullOnce(): Promise<number> {
    this.#pulling ??= this.#pullAll().finally(() => {
      this.#pulling = undefined
    })
    return this.#pulling
  }

  /** One reconciliation of every linked repository; resolves with how many made-up events were stored. */
  reconcileOnce(): Promise<number> {
    this.#reconciling ??= this.#reconcileAll().finally(() => {
      this.#reconciling = undefined
    })
    return this.#reconciling
  }

  async #pullAll(): Promise<number> {
    let stored = 0
    for (const relay of listWebhookRelays()) {
      const { rows } = await sql<{ tenant_id: string }>`
        select tenant_id from webhook_relay_tenants(${relay.manifest.id})`.execute(this.#o.db)
      for (const { tenant_id } of rows) {
        if (this.#stopped) return stored
        stored += await this.#pullTenant(tenant_id, relay)
      }
    }
    return stored
  }

  async #pullTenant(tenantId: string, relay: WebhookRelay): Promise<number> {
    const { db, vault } = this.#o
    let redact: Redactor = NO_REDACTION
    let stored = 0
    try {
      for (let batch = 0; batch < MAX_BATCHES; batch++) {
        const relayIo = await intakeIo(db, vault, tenantId, relay, 'webhook-pull')
        const pulled = await relay.pull(relayIo.io, PULL_BATCH)
        const acks: string[] = []
        // Each source's webhook secret, read once per batch.
        const secrets = new Map<string, string>()
        let blocked: unknown = null
        for (const delivery of pulled) {
          try {
            const outcome = await this.#handle(tenantId, delivery, secrets)
            if (outcome === 'stored') stored++
            acks.push(delivery.id)
          } catch (err) {
            // Left in the relay for the next pull; the rest of the batch goes on (an order between deliveries is not
            // promised by the code host either).
            blocked ??= err
          }
        }
        await relay.ack((await intakeIo(db, vault, tenantId, relay, 'webhook-ack')).io, acks)
        redact = relayIo.redact()
        if (blocked !== null) throw blocked
        if (pulled.length < PULL_BATCH) break
      }
      await recordStatus(db, tenantId, 'pull', null)
    } catch (err) {
      const error = errorOf(err, redact)
      this.#o.log.warn({ tenant: tenantId, code: error.code }, 'webhook pull failed')
      await recordStatus(db, tenantId, 'pull', error).catch((e) =>
        this.#o.log.error({ err: e, tenant: tenantId }, 'webhook status write failed'),
      )
    }
    return stored
  }

  // 'stored', 'duplicate' or 'dropped'; throws when the delivery must stay in the relay.
  async #handle(tenantId: string, delivery: RelayDelivery, secrets: Map<string, string>) {
    const { db, vault, log } = this.#o
    const source = findWebhookSource(delivery.source)
    if (!source) {
      log.warn({ tenant: tenantId, source: delivery.source }, 'webhook delivery of an unknown source dropped')
      return 'dropped'
    }
    const deliveryId = source.deliveryId(delivery.headers)
    if (deliveryId === null) {
      log.warn({ tenant: tenantId, source: source.id }, 'webhook delivery without a delivery id dropped')
      return 'dropped'
    }
    let secret = secrets.get(source.id)
    if (secret === undefined) {
      const io = await intakeIo(db, vault, tenantId, sourceProvider(source), 'webhook-verify')
      secret = await io.secret(source.secret)
      secrets.set(source.id, secret)
    }
    let body: unknown = null
    let verified = source.verify(delivery.body, delivery.headers, secret)
    if (verified) {
      try {
        body = JSON.parse(delivery.body.toString('utf8'))
      } catch {
        // Signed but not JSON: nothing a source can read. Kept as unverifiable rather than half parsed.
        verified = false
      }
    }
    const event = verified ? source.parse(delivery.headers, body) : null
    const result = await withTenant(db, tenantId, (trx) =>
      ingest(db, trx, tenantId, {
        provider: source.id,
        origin: 'relay',
        deliveryId,
        receivedAt: delivery.receivedAt,
        event,
        eventName: event?.event ?? source.parse(delivery.headers, {}).event,
        body,
      }),
    )
    return result.duplicate ? 'duplicate' : 'stored'
  }

  async #reconcileAll(): Promise<number> {
    let stored = 0
    for (const source of listWebhookSources()) {
      if (!source.reconcile) continue
      const { rows } = await sql<{ tenant_id: string }>`
        select tenant_id from vcs_repo_tenants(${source.id})`.execute(this.#o.db)
      for (const { tenant_id } of rows) {
        if (this.#stopped) return stored
        stored += await this.#reconcileTenant(tenant_id, source)
      }
    }
    return stored
  }

  async #reconcileTenant(tenantId: string, source: WebhookSource): Promise<number> {
    const { db, vault } = this.#o
    const reconcile = source.reconcile as NonNullable<WebhookSource['reconcile']>
    let stored = 0
    let firstError: PassError | null = null
    const repos = await withTenant(db, tenantId, (trx) =>
      trx.selectFrom('vcs_repos').select('repo').where('provider', '=', source.id).orderBy('repo').execute(),
    )
    for (const { repo } of repos) {
      let redact: Redactor = NO_REDACTION
      try {
        const known = await withTenant(db, tenantId, (trx) => knownPulls(trx, source.id, repo))
        const io = await intakeIo(db, vault, tenantId, sourceProvider(source), 'reconcile', RECONCILE_MAX_REQUESTS)
        try {
          const events = await reconcile(io.io, repo, known)
          for (const event of events) {
            const result = await withTenant(db, tenantId, (trx) =>
              ingest(db, trx, tenantId, {
                provider: source.id,
                origin: 'reconcile',
                deliveryId: event.deliveryId,
                receivedAt: new Date().toISOString(),
                event,
                eventName: event.event,
                body: { pulls: event.pulls, fields: event.fields },
              }),
            )
            if (!result.duplicate) stored++
          }
        } finally {
          redact = io.redact()
        }
      } catch (err) {
        // One repository's failure (its installation gone, the host down) does not stop the others.
        const error = errorOf(err, redact)
        firstError ??= error
        this.#o.log.warn({ tenant: tenantId, repo, code: error.code }, 'webhook reconciliation failed')
      }
    }
    await recordStatus(db, tenantId, 'reconcile', firstError).catch((e) =>
      this.#o.log.error({ err: e, tenant: tenantId }, 'webhook status write failed'),
    )
    return stored
  }
}

async function knownPulls(trx: Trx, provider: string, repo: string) {
  const rows = await trx
    .selectFrom('pull_requests')
    .select(['number', 'state', 'head_sha', 'source_updated_at', 'ci_suites'])
    .where('provider', '=', provider)
    .where('repo', '=', repo)
    .where('state', '=', 'open')
    .execute()
  return rows.map(
    (row): KnownPull => ({
      number: row.number,
      state: row.state,
      headSha: row.head_sha,
      sourceUpdatedAt: row.source_updated_at === null ? null : new Date(row.source_updated_at).toISOString(),
      ciSuites: row.ci_suites as KnownPull['ciSuites'],
    }),
  )
}
