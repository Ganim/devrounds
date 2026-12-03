import type { SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { SchedulesPage } from './SchedulesPage.tsx'

// Configurações › Agendamentos (P5 IA spec §4). Until P5-T71 redraws it as V2 cards, the section shows the old page.

export function SchedulesSection(_: SettingsSectionProps) {
  return <SchedulesPage />
}

export function SchedulesBadge() {
  return null
}
