import type { SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { HistoryPage } from './HistoryPage.tsx'

// Configurações › Registros › Eventos (P5 IA spec §4, P5-T72): the project's timeline, its filter in the hash's query.

export function EventsSection({ query }: SettingsSectionProps) {
  return <HistoryPage query={query} />
}

// A log has nothing waiting on anyone, so the list shows no counter beside it.
export function EventsBadge() {
  return null
}
