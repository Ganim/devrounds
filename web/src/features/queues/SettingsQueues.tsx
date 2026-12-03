import type { SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { QueuesPage } from './QueuesPage.tsx'

// Configurações › Filas e capacidade (P5 IA spec §4). Until P5-T71 redraws it, the section shows the old page.

export function QueuesSection(_: SettingsSectionProps) {
  return <QueuesPage />
}

export function QueuesBadge() {
  return null
}
