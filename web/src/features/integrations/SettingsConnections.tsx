import type { SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { IntegrationsPage } from './IntegrationsPage.tsx'
import { ProviderPanel } from './ProviderPanel.tsx'
import { SecretPanel } from './SecretPanel.tsx'
import { V2Integrations } from './V2Integrations.tsx'
import { VaultPage } from './VaultPage.tsx'

// Configurações › Conexões (P5 IA spec §4): Integrações (the V2 cards as they are), Provedores do hub and Segredos. A
// provider or a secret opens in place (`#configuracoes/provedores/<id>`). Until P5-T69 redraws the last two, they show
// the old list and panel.

export function IntegrationsSection(_: SettingsSectionProps) {
  return <V2Integrations />
}

export function IntegrationsBadge() {
  return null
}

export function ProvidersSection({ item }: SettingsSectionProps) {
  return item ? <ProviderPanel providerId={item} /> : <IntegrationsPage />
}

export function ProvidersBadge() {
  return null
}

export function SecretsSection({ item }: SettingsSectionProps) {
  return item ? <SecretPanel secretId={item} /> : <VaultPage />
}

export function SecretsBadge() {
  return null
}
