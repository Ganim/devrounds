import type { SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { HistoryPage } from './HistoryPage.tsx'

// Configurações › Registros › Eventos (P5 IA spec §4). Until P5-T72 redraws it, the section shows the old page.

export function EventsSection(_: SettingsSectionProps) {
  return <HistoryPage />
}

export function EventsBadge() {
  return null
}
