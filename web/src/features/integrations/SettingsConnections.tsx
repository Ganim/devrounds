import { useProviders, useSecrets } from '../../data/resources.ts'
import { SettingsBadge, type SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { IntegrationsPage } from './IntegrationsPage.tsx'
import { failingNow, providerState } from './integrations.ts'
import { ProviderPanel } from './ProviderPanel.tsx'
import { SecretPanel } from './SecretPanel.tsx'
import { V2Integrations } from './V2Integrations.tsx'
import { VaultPage } from './VaultPage.tsx'

// Configurações › Conexões (P5 IA spec §4): Integrações (the V2 cards as they are, two to a row in the modal's column),
// Provedores do hub and Segredos. A provider or a secret opens in place (`#configuracoes/provedores/<id>`), under the
// frame's "‹ <section>" link.

export function IntegrationsSection(_: SettingsSectionProps) {
  return (
    <div className="cxn-intg">
      <V2Integrations />
    </div>
  )
}

/** Red when a connected service failed in the last 24 h (F-0055: an older failure says nothing about today). */
export function IntegrationsBadge() {
  const providers = useProviders()
  const failing = (providers.data?.providers ?? []).filter((p) => p.enabled && failingNow(p)).length
  return failing > 0 ? <SettingsBadge tone="bad">{failing} com erro</SettingsBadge> : null
}

export function ProvidersSection({ item }: SettingsSectionProps) {
  return item ? <ProviderPanel providerId={item} /> : <IntegrationsPage />
}

/** Amber with how many enabled providers still lack a secret or a setting. */
export function ProvidersBadge() {
  const providers = useProviders()
  const list = providers.data?.providers ?? []
  const waiting = list.filter((p) => p.enabled && providerState(p).tone === 'warn').length
  return waiting > 0 ? (
    <SettingsBadge tone="warn">
      {waiting} pendente{waiting === 1 ? '' : 's'}
    </SettingsBadge>
  ) : null
}

export function SecretsSection({ item }: SettingsSectionProps) {
  return item ? <SecretPanel secretId={item} /> : <VaultPage />
}

/** How many secrets the vault holds, amber when one of them nobody may read. */
export function SecretsBadge() {
  const secrets = useSecrets()
  const list = secrets.data ?? []
  if (list.length === 0) return null
  const loose = list.filter((s) => s.grants.length === 0).length
  return loose > 0 ? (
    <SettingsBadge tone="warn">{loose} sem liberação</SettingsBadge>
  ) : (
    <SettingsBadge>{list.length}</SettingsBadge>
  )
}
