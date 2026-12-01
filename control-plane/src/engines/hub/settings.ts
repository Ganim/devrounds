import { Value } from '@sinclair/typebox/value'
import { sql } from 'kysely'
import { fail } from '../../errors/error.ts'
import { type Ctx, findProject, run, type TenantCtx, type Trx } from '../../planning/resolve.ts'
import { missingProviderSecrets } from '../../secrets/service.ts'
import {
  type ConfigurableProvider,
  findConfigurable,
  listBrowserProviders,
  listHubProviders,
  listMailCalendarProviders,
  listMessagingProviders,
  listSpeechProviders,
  listStorageProviders,
  listWebhookRelays,
} from '../registry.ts'
import type { HubProvider, ToolView } from './contract.ts'
import { checkBaseUrl } from './http.ts'

// A tenant's settings per hub, speech and messaging provider and webhook relay (providers table, migrations/0036_hub.ts): enabled, and a config of names and
// addresses checked against the provider's configSchema. No row is the provider enabled with its defaults. Only a
// human changes them (DR453): `url` decides where the provider sends the tenant's credential.

export type ProviderSettings = { enabled: boolean; config: Record<string, unknown> }

/** The tenant's settings for `provider`, defaults filled in. */
export async function providerSettings(
  trx: Trx,
  provider: Pick<ConfigurableProvider, 'manifest' | 'defaults'>,
): Promise<ProviderSettings> {
  const row = await trx
    .selectFrom('providers')
    .select(['enabled', 'config'])
    .where('provider', '=', provider.manifest.id)
    .executeTakeFirst()
  return {
    enabled: row?.enabled ?? true,
    config: { ...provider.defaults, ...((row?.config as Record<string, unknown> | undefined) ?? {}) },
  }
}

export type ProviderView = {
  engine: string
  provider: string
  version: string
  // Where its tools run: the control plane (HTTP-API providers) or the machine's hub (a browser).
  where: HubProvider['where'] | 'machine'
  capabilities: string[]
  enabled: boolean
  config: Record<string, unknown>
  // The settings a tenant may give (the configSchema's properties) and the values used when none is stored, so the
  // integrations page draws one field per setting and sends back only what differs from the default.
  configFields: string[]
  defaults: Record<string, unknown>
  // The vault secret names the manifest declares; a human sets each and grants it to the provider.
  secrets: string[]
  // What a call would still lack: the manifest secrets (optional ones aside) with no live value or no grant to the
  // provider, and the provider's own notReady reason.
  missingSecrets: string[]
  notReady: string | null
  tools: ToolView[]
  lastCall: { at: string; tool: string; outcome: string; errorCode: string | null } | null
  calls24h: number
  errors24h: number
}

/** Every hub provider with the tenant's settings and use, for `devrounds provider list` and the integrations page. */
export function listProviders(ctx: TenantCtx, opts: { project?: string } = {}): Promise<ProviderView[]> {
  return run(ctx, async (trx) => {
    const projectId = opts.project === undefined ? null : (await findProject(trx, opts.project)).id
    const views: ProviderView[] = []
    for (const provider of [
      ...listHubProviders(),
      ...listWebhookRelays(),
      ...listSpeechProviders(),
      ...listMessagingProviders(),
      ...listMailCalendarProviders(),
      ...listStorageProviders(),
      ...listBrowserProviders(),
    ]) {
      const { manifest } = provider
      const settings = await providerSettings(trx, provider)
      const secrets = manifest.secrets.map((secret) => secret.name)
      const last = await trx
        .selectFrom('hub_calls')
        .select(['at', 'tool', 'outcome', 'error_code'])
        .where('provider', '=', manifest.id)
        .orderBy('at', 'desc')
        .limit(1)
        .executeTakeFirst()
      const counts = await trx
        .selectFrom('hub_calls')
        .select([sql<string>`count(*)`.as('calls'), sql<string>`count(*) filter (where outcome <> 'ok')`.as('errors')])
        .where('provider', '=', manifest.id)
        .where('at', '>', sql<Date>`now() - interval '24 hours'`)
        .executeTakeFirstOrThrow()
      views.push({
        engine: manifest.engine,
        provider: manifest.id,
        version: manifest.version,
        where: provider.manifest.engine === 'browser' ? 'machine' : 'control-plane',
        capabilities: manifest.capabilities,
        enabled: settings.enabled,
        config: settings.config,
        configFields: Object.keys(provider.configSchema.properties),
        defaults: provider.defaults,
        secrets,
        missingSecrets: await missingProviderSecrets(
          trx,
          manifest.id,
          manifest.secrets.filter((secret) => secret.optional !== true).map((secret) => secret.name),
          projectId,
        ),
        notReady: provider.notReady?.(settings.config) ?? null,
        tools: ('tools' in provider ? provider.tools : []).map(({ name, risk, description }) => ({
          name,
          risk,
          description,
        })),
        lastCall: last
          ? { at: new Date(last.at).toISOString(), tool: last.tool, outcome: last.outcome, errorCode: last.error_code }
          : null,
        calls24h: Number(counts.calls),
        errors24h: Number(counts.errors),
      })
    }
    return views
  })
}

/**
 * Sets provider `id` of `engine` for the tenant: `enabled` as given, `config` replacing the stored one (checked
 * against the provider's configSchema, DR101 at `/config/...`; an address setting must be https, or http to 127.0.0.1). Human
 * only (DR453); an unknown provider is DR201.
 */
export function setProvider(
  ctx: Ctx,
  engine: string,
  id: string,
  input: { enabled?: boolean; config?: Record<string, unknown> },
): Promise<ProviderView> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: 'change a provider' })
  const provider = findConfigurable(engine, id)
  if (!provider) fail('DR201', { kind: 'provider', key: `${engine}/${id}` })
  if (input.config !== undefined) {
    const wrong = Value.Errors(provider.configSchema, input.config).First()
    if (wrong) fail('DR101', { path: `/config${wrong.path}`, reason: wrong.message })
    // Every address setting (`url`, or a name ending in `_url`/`_uri`: a login's OAuth endpoints, an API's base, a
    // consent's redirect) carries a credential or a code: the same rule for each.
    for (const [key, value] of Object.entries(input.config)) {
      if (key === 'url' || /_ur[il]$/.test(key)) checkBaseUrl(`/config/${key}`, value)
    }
  }
  return run(ctx, async (trx) => {
    const values = {
      ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
      ...(input.config === undefined ? {} : { config: JSON.stringify(input.config) }),
    }
    await trx
      .insertInto('providers')
      .values({ tenant_id: ctx.tenantId, engine, provider: id, updated_by: ctx.actor.id, ...values })
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'provider'])
          .doUpdateSet({ ...values, updated_by: ctx.actor.id, updated_at: sql`now()` }),
      )
      .execute()
    const views = await listProviders({ ...ctx, trx })
    return views.find((view) => view.provider === id) as ProviderView
  })
}
