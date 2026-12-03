import { usePatrolMonitor } from '../../data/resources.ts'
import { SettingsBadge, type SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { MonitorPanel } from './MonitorPanel.tsx'
import { MonitorsPage } from './MonitorsPage.tsx'

// Configurações › Patrulhas (P5 IA spec §4, P5-T70): the list with the request box, and a patrol open in place
// (`#configuracoes/patrulhas/<key>`).

export function PatrolsSection({ item, query }: SettingsSectionProps) {
  return item ? <MonitorPanel patrol={item} /> : <MonitorsPage filters={query} />
}

/** The list's right side: versions waiting for a person first, then how many run. */
export function PatrolsBadge() {
  const rows = usePatrolMonitor().data ?? []
  const waiting = rows.filter((p) => p.pending).length
  if (waiting > 0) return <SettingsBadge tone="warn">{waiting} para confirmar</SettingsBadge>
  const on = rows.filter((p) => p.armedVersion !== null).length
  return on > 0 ? <SettingsBadge>{on}</SettingsBadge> : null
}
