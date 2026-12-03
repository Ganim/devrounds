import type { SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { MonitorPanel } from './MonitorPanel.tsx'
import { MonitorsPage } from './MonitorsPage.tsx'

// Configurações › Patrulhas (P5 IA spec §4); a patrol opens in place (`#configuracoes/patrulhas/<key>`). Until P5-T70
// redraws it, the section shows the old list and panel.

export function PatrolsSection({ item, query }: SettingsSectionProps) {
  return item ? <MonitorPanel patrol={item} /> : <MonitorsPage filters={query} />
}

export function PatrolsBadge() {
  return null
}
