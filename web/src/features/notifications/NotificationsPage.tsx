import { NotificationsSection } from './SettingsNotifications.tsx'

// The old `#/notifications` page: the route redirects to Configurações › Notificações (app/routes.ts), and this stays
// only for the route table's page entry, drawing the same section.
export function NotificationsPage() {
  return <NotificationsSection item={null} query={new URLSearchParams()} project="" />
}
