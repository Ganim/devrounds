import { type Kysely, sql } from 'kysely'
import type { Database } from '../../db/schema.ts'
import { DevRoundsError } from '../../errors/error.ts'
import type { SchedulerLog } from '../../scheduler/scheduler.ts'
import { NO_REDACTION, type Redactor, redactor } from '../../secrets/redact.ts'
import { type DueSecret, dueManagedSecret, resolveProviderSecret, storeManagedSecret } from '../../secrets/service.ts'
import type { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { findHubProvider, listUserLoginSources } from '../registry.ts'
import { intakeIo } from '../webhooks/io.ts'
import type { UserGrant, UserLoginSource } from './contract.ts'

// The refresh loop of `serve` for user logins (contract.ts). Every REFRESH_EVERY_MS, for each tenant holding a
// provider-kept secret (managed_secret_tenants, 0041), a login token that ends within REFRESH_BEFORE_MS is refreshed
// with its refresh token and both are written back in one transaction. Dispatch only reads the vault, so no request to
// the service ever runs inside a claim's transaction.
//
// Why a horizon of 6 h on an 8 h token: an env-injected token cannot be replaced inside a running process, so a run
// keeps the one it was dispatched with. Refreshing early means a dispatch always hands out a token with at least about
// 6 h left, which covers a usual agent run; a longer run loses the service when its token ends (P4-T15 report).
//
// A refresh that fails (the refresh token revoked or past its 6 months) is logged, with every vault value it read
// redacted; the token then runs out, and dispatch refuses it (DR320) until a human logs in again. The service rotates
// the refresh token on each use, so two control planes refreshing one tenant would leave one of them with a dead
// one: P4 runs one `serve` per tenant.

export const REFRESH_EVERY_MS = 10 * 60 * 1000
export const REFRESH_BEFORE_MS = 6 * 60 * 60 * 1000
// Waits before the 2nd and 3rd try of the write after a refresh (#store).
const WRITE_RETRY_MS = [1000, 5000]
const REFRESH_TOOL = 'user-token-refresh'

export type CredentialLoopOptions = {
  db: Kysely<Database>
  vault: Vault
  log: SchedulerLog
  everyMs?: number
  // Tests shorten the write retries.
  writeRetryMs?: number[]
}

export class CredentialLoop {
  readonly #o: CredentialLoopOptions
  #timer: NodeJS.Timeout | undefined
  #running: Promise<number> | undefined
  #stopped = false

  constructor(o: CredentialLoopOptions) {
    this.#o = o
  }

  start(): void {
    if (this.#stopped) return
    this.#timer = setInterval(() => void this.refreshOnce(), this.#o.everyMs ?? REFRESH_EVERY_MS)
    // At start too: a control plane down for hours comes back with tokens close to their end.
    void this.refreshOnce()
  }

  async stop(): Promise<void> {
    this.#stopped = true
    clearInterval(this.#timer)
    await this.#running
  }

  /** One pass over every tenant; resolves with how many tokens were refreshed. Passes never overlap. */
  refreshOnce(now = Date.now()): Promise<number> {
    this.#running ??= this.#refreshAll(now).finally(() => {
      this.#running = undefined
    })
    return this.#running
  }

  async #refreshAll(now: number): Promise<number> {
    let refreshed = 0
    for (const source of listUserLoginSources()) {
      const { rows } = await sql<{ tenant_id: string }>`
        select tenant_id from managed_secret_tenants(${source.id})`.execute(this.#o.db)
      for (const { tenant_id } of rows) {
        if (this.#stopped) return refreshed
        if (await this.#refreshTenant(tenant_id, source, now)) refreshed++
      }
    }
    return refreshed
  }

  async #refreshTenant(tenantId: string, source: UserLoginSource, now: number): Promise<boolean> {
    const { db, vault, log } = this.#o
    let redact: Redactor = NO_REDACTION
    try {
      // The due token, the refresh token's version and its value in one transaction (dueManagedSecret locks both
      // rows), so the refresh token sent is exactly the version held; a login landing after this read is caught by the
      // version checks of #store.
      const read = await withTenant(db, tenantId, async (trx) => {
        const horizon = new Date(now + REFRESH_BEFORE_MS)
        const due = await dueManagedSecret(trx, source.id, source.token, source.refresh, horizon)
        if (due === null) return null
        const refresh = await resolveProviderSecret(trx, vault, tenantId, {
          name: source.refresh,
          provider: source.id,
          tool: REFRESH_TOOL,
          runId: null,
          projectId: null,
          taskId: null,
          memberId: null,
        })
        return { due, refresh }
      })
      if (read === null) return false
      const { due, refresh } = read
      const readRedact = redactor([refresh])
      redact = (text) => readRedact(text)
      const provider = findHubProvider(source.id)
      if (!provider) return false
      const io = await intakeIo(db, vault, tenantId, provider, REFRESH_TOOL)
      // Settings changed since the login (the OAuth client removed): no refresh can succeed, so none is sent.
      const notReady = source.notReady(io.io.config)
      if (notReady !== null) {
        log.warn({ tenant: tenantId, provider: source.id, reason: notReady }, 'user token refresh skipped')
        return false
      }
      let grant: UserGrant
      try {
        grant = await source.refreshGrant(io.io, refresh.value)
      } finally {
        const ioRedact = io.redact()
        redact = (text) => ioRedact(readRedact(text))
      }
      return await this.#store(tenantId, source, due, grant, redact)
    } catch (err) {
      const code = err instanceof DevRoundsError ? err.code : 'DR501'
      const data = err instanceof DevRoundsError ? JSON.parse(redact(JSON.stringify(err.data))) : {}
      log.warn({ tenant: tenantId, provider: source.id, code, data }, 'user token refresh failed')
      return false
    }
  }

  /**
   * Writes a refresh's grant back. The service has already rotated the refresh token, so the one in the vault is dead
   * and the grant's is the only live one: the write is retried, and a final failure is an error that names the way
   * out. Returns whether the token was rewritten.
   */
  async #store(
    tenantId: string,
    source: UserLoginSource,
    due: DueSecret,
    grant: UserGrant,
    redact: Redactor,
  ): Promise<boolean> {
    const { db, vault, log } = this.#o
    const delays = this.#o.writeRetryMs ?? WRITE_RETRY_MS
    for (let attempt = 0; ; attempt++) {
      try {
        return await withTenant(db, tenantId, async (trx) => {
          const managed = { managedBy: source.id, memberId: due.memberId }
          // Both writes check the version read: a pair changed since (a new login) wins, and this grant is dropped
          // knowingly, the login's own refresh token being live. A token changed alone (set by hand, so no longer
          // kept) is left as set, while the rotated refresh token is still kept, being the only live one.
          const written = await storeManagedSecret(trx, vault, tenantId, {
            ...managed,
            name: source.token,
            value: grant.token,
            expiresAt: grant.expiresAt,
            expectVersion: due.version,
          })
          if (grant.refreshToken !== null) {
            await storeManagedSecret(trx, vault, tenantId, {
              ...managed,
              name: source.refresh,
              value: grant.refreshToken,
              expiresAt: grant.refreshExpiresAt,
              grantProvider: true,
              expectVersion: due.refreshVersion,
            })
          }
          return written !== null
        })
      } catch (err) {
        if (attempt < delays.length) {
          await new Promise((resolve) => setTimeout(resolve, delays[attempt]))
          continue
        }
        const code = err instanceof DevRoundsError ? err.code : 'DR501'
        const data = err instanceof DevRoundsError ? JSON.parse(redact(JSON.stringify(err.data))) : {}
        log.error(
          { tenant: tenantId, provider: source.id, code, data },
          'user token refresh could not store the rotated refresh token; a human member runs devrounds vcs login again',
        )
        return false
      }
    }
  }
}
