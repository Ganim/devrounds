import type { Kysely } from 'kysely'
import type { Database } from '../../db/schema.ts'
import { fail } from '../../errors/error.ts'
import { type Redactor, type Resolved, redactor } from '../../secrets/redact.ts'
import { resolveProviderSecret } from '../../secrets/service.ts'
import type { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import type { HubIo, ProviderRequest } from '../hub/contract.ts'
import { httpFor } from '../hub/http.ts'
import { providerSettings } from '../hub/settings.ts'
import type { ConfigurableProvider } from '../registry.ts'

// A provider's HubIo for work the control plane does on its own, for no run: pulling the relay, verifying a delivery,
// reconciling a repository. The same bounds as a hub call (engines/hub/http.ts), the same secret path (granted to the
// provider, a secret_uses row naming it and `purpose` as the tool, tenant-wide secrets only since no project is known
// yet), and every value it read is in `redact`, for whatever error text the caller keeps. A disabled or unready
// provider is DR315 before any secret is read.

// The loop pulls every few seconds: a value is read from the vault (a secret_uses row) at most every SECRET_TTL_MS per
// tenant, provider and name, so the uses table records the intake without a row per pull. A rotated secret is picked
// up within that time, and a revoked grant or a disabled provider stops the reads only when it runs out.
const SECRET_TTL_MS = 5 * 60 * 1000
const MAX_REMEMBERED = 1024
const remembered = new Map<string, { value: Resolved; until: number }>()

/**
 * Drops the remembered value of a secret, for a caller that must read its current version: the refresh of a user
 * login (engines/credentials/loop.ts) reads a refresh token that each refresh replaces, so a remembered one is dead.
 */
export function forgetProviderSecret(tenantId: string, provider: string, name: string): void {
  remembered.delete(`${tenantId}\0${provider}\0${name}`)
}

export type IntakeIo = {
  io: HubIo
  requests: ProviderRequest[]
  redact(): Redactor
  secret(name: string): Promise<string>
}

export async function intakeIo(
  db: Kysely<Database>,
  vault: Vault,
  tenantId: string,
  provider: ConfigurableProvider,
  purpose: string,
  maxRequests?: number,
): Promise<IntakeIo> {
  const id = provider.manifest.id
  const settings = await withTenant(db, tenantId, (trx) => providerSettings(trx, provider))
  if (!settings.enabled) fail('DR315', { provider: id, reason: 'it is disabled' })
  const notReady = provider.notReady?.(settings.config) ?? null
  if (notReady !== null) fail('DR315', { provider: id, reason: notReady })
  const resolved: Resolved[] = []
  const requests: ProviderRequest[] = []
  const failure = (reason: string): never => fail('DR506', { provider: id, tool: purpose, reason })
  const secret = async (name: string) => {
    if (!provider.manifest.secrets.some((s) => s.name === name)) {
      fail('DR501', { reason: `provider ${id} read secret ${name}, which its manifest does not name` })
    }
    const key = `${tenantId}\0${id}\0${name}`
    const cached = remembered.get(key)
    if (cached && cached.until > Date.now()) {
      resolved.push(cached.value)
      return cached.value.value
    }
    const value = await withTenant(db, tenantId, (trx) =>
      resolveProviderSecret(trx, vault, tenantId, {
        name,
        provider: id,
        tool: purpose,
        runId: null,
        projectId: null,
        taskId: null,
        memberId: null,
      }),
    )
    remembered.delete(key)
    remembered.set(key, { value, until: Date.now() + SECRET_TTL_MS })
    if (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value as string)
    resolved.push(value)
    return value.value
  }
  return {
    io: { config: settings.config, secret, http: httpFor(requests, failure, maxRequests), failure },
    requests,
    redact: () => redactor(resolved),
    secret,
  }
}
