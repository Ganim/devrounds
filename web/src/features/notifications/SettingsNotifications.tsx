import type { SettingsSectionProps } from '../../ui/v2/settings.tsx'
import { NotificationsPage } from './NotificationsPage.tsx'

// Configurações › Notificações (P5 IA spec §4). Until P5-T68 redraws it, the section shows the old page.

export function NotificationsSection(_: SettingsSectionProps) {
  return <NotificationsPage />
}

export function NotificationsBadge() {
  return null
}
