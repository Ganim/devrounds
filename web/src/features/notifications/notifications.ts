import type { DockItemJson, DockSourceJson } from '../../data/contract.ts'
import type { IconName } from '../../ui/index.ts'

// The dock's sources as the web shows them (control-plane notifications/dock.ts owns what each one holds).

export const SOURCES: { id: DockSourceJson['id']; label: string; icon: IconName; hint: string }[] = [
  { id: 'messages', label: 'Mensagens', icon: 'message-square', hint: 'Mensagens diretas e menções no Slack.' },
  {
    id: 'flow-runs',
    label: 'Execuções esperando',
    icon: 'play',
    hint: 'Uma execução de fluxo parada esperando uma pessoa.',
  },
  {
    id: 'questions',
    label: 'Perguntas dos agentes',
    icon: 'message-circle',
    hint: 'Um terminal esperando uma resposta sua.',
  },
]

// Sources shown in the dock only, never pushed to a device (control-plane notifications/push.ts PUSH_SOURCES), so the
// Notificações section offers no switch for them.
const DOCK_ONLY: { id: DockSourceJson['id']; icon: IconName }[] = [
  { id: 'linear', icon: 'bell' },
  { id: 'mail', icon: 'mail' },
  { id: 'calendar', icon: 'calendar' },
]

export const iconOf = (source: string): IconName =>
  [...SOURCES, ...DOCK_ONLY].find((s) => s.id === source)?.icon ?? 'bell'

/** The member pref (per project) listing the sources pushed to their devices; unset means every source. */
export const PUSH_PREF = 'push.sources'

export function pushedSources(value: string[] | null): Set<string> {
  return new Set(value === null ? SOURCES.map((s) => s.id) : value)
}

/**
 * Where an item opens: a chat message in the Slack screen at its conversation (the item id is
 * `<conversation>:<message>`), a Linear notification at its Linear page (https only), a local item at its own hash.
 */
export function itemHref(source: string, item: DockItemJson): string {
  if (source === 'linear') return item.url.startsWith('https://') ? item.url : '#/'
  if (source !== 'messages') return item.url.startsWith('#') ? item.url : '#/'
  const conversation = item.id.split(':')[0]
  return `#slack/${conversation}`
}

/** A call link the dock offers to join: https only, so a crafted message never opens a script URL. */
export function callHref(item: DockItemJson): string | null {
  if (!item.callUrl) return null
  try {
    return new URL(item.callUrl).protocol === 'https:' ? item.callUrl : null
  } catch {
    return null
  }
}

/** The badge count of a bubble: "99+" past two digits, like cx-env's inbox. */
export const countLabel = (count: number): string => (count > 99 ? '99+' : String(count))
