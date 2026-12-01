import type { DockItemJson, DockSourceJson } from '../../data/contract.ts'
import type { IconName } from '../../ui/index.ts'

// The dock's sources as the web shows them (control-plane notifications/dock.ts owns what each one holds).

export const SOURCES: { id: DockSourceJson['id']; label: string; icon: IconName; hint: string }[] = [
  { id: 'messages', label: 'Messages', icon: 'message-square', hint: 'Direct messages and mentions on chat.' },
  { id: 'flow-runs', label: 'Flow runs waiting', icon: 'play', hint: 'A flow run parked for a person.' },
  { id: 'questions', label: 'Agent questions', icon: 'message-circle', hint: 'An agent session waiting on an answer.' },
]

// Sources shown in the dock only, never pushed to a device (control-plane notifications/push.ts PUSH_SOURCES), so the
// Notifications page offers no switch for them.
const DOCK_ONLY: { id: DockSourceJson['id']; icon: IconName }[] = [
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
 * Where an item opens: a chat message in the Messages screen at its conversation (the item id is
 * `<conversation>:<message>`), a local item at its own hash.
 */
export function itemHref(source: string, item: DockItemJson): string {
  if (source !== 'messages') return item.url.startsWith('#') ? item.url : '#/'
  const conversation = item.id.split(':')[0]
  return `#/messages?${new URLSearchParams({ c: conversation })}`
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
