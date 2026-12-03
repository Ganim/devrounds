import type { SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { ConventionsPage } from './ConventionsPage.tsx'

// Configurações › Convenções (P5 IA spec §4). Until P5-T72 redraws it as V2 cards, the section shows the old page.

export function ConventionsSection(_: SettingsSectionProps) {
  return <ConventionsPage />
}

export function ConventionsBadge() {
  return null
}
