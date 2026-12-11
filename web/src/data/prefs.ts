import { useSyncExternalStore } from 'react'

// Device prefs (P5 design §3 call 8): what stays in this browser's localStorage, such as the selected project, theme
// and aside width. Member prefs, which follow the member across devices, are `useMemberPref` in resources.ts. This
// file imports nothing from data/, so http.ts can read the project from it without an import cycle.

type DevicePrefs = {
  project: string
  // null is light, the V2 default.
  theme: 'dark' | 'light' | null
  asideWidth: number
  // This browser's push device id (P5-T23), so the settings page marks it and can remove it; null when not subscribed.
  pushDevice: string | null
}

type Spec<T> = { storageKey: string; fallback: T; parse: (raw: string) => T | undefined }

// The storage keys are read outside React too: the theme is applied by an inline script before first paint (design §3
// call 10), so `devrounds.theme` is renamed only together with that script.
const DEVICE: { [K in keyof DevicePrefs]: Spec<DevicePrefs[K]> } = {
  project: { storageKey: 'devrounds.project', fallback: 'devrounds', parse: (raw) => raw.trim() || undefined },
  theme: {
    storageKey: 'devrounds.theme',
    fallback: null,
    parse: (raw) => (raw === 'dark' || raw === 'light' ? raw : undefined),
  },
  asideWidth: {
    // The key P5-T09's shell already wrote, so a saved width survives the move here.
    storageKey: 'devrounds.aside',
    fallback: 411,
    parse: (raw) => {
      const width = Number(raw)
      return Number.isFinite(width) && width >= 320 ? width : undefined
    },
  },
  pushDevice: {
    storageKey: 'devrounds.push-device',
    fallback: null,
    parse: (raw) => (/^[0-9a-f-]{36}$/.test(raw) ? raw : undefined),
  },
}

/**
 * Inlined in index.html by web/build.ts so the theme lands on <html> before the first paint: dark when saved so, else
 * light, as the cx-env V2 panel boots (page-v2.html @7d69dd2). app/theme.ts keeps it in step afterwards.
 */
export const THEME_BOOT_SCRIPT = `try{document.documentElement.dataset.theme=localStorage.getItem('${DEVICE.theme.storageKey}')==='dark'?'dark':'light'}catch(e){document.documentElement.dataset.theme='light'}`

const listeners = new Set<() => void>()
const notify = () => {
  for (const listener of listeners) listener()
}
// Another tab changed a pref: this tab's components re-read it.
// Optional call: node tests import modules that import this file, and node has no window.
globalThis.addEventListener?.('storage', notify)

export function getDevicePref<K extends keyof DevicePrefs>(name: K): DevicePrefs[K] {
  const { storageKey, fallback, parse } = DEVICE[name]
  const raw = localStorage.getItem(storageKey)
  return (raw === null ? undefined : parse(raw)) ?? fallback
}

/** Stores `value` (null removes the key, back to the fallback) and re-renders every component reading it. */
export function setDevicePref<K extends keyof DevicePrefs>(name: K, value: DevicePrefs[K] | null): void {
  const { storageKey } = DEVICE[name]
  if (value === null) localStorage.removeItem(storageKey)
  else localStorage.setItem(storageKey, String(value))
  notify()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const useDevicePref = <K extends keyof DevicePrefs>(name: K): DevicePrefs[K] =>
  useSyncExternalStore(subscribe, () => getDevicePref(name))

/** Whether this browser stored `name`, as opposed to reading its fallback. */
export const hasDevicePref = (name: keyof DevicePrefs): boolean =>
  localStorage.getItem(DEVICE[name].storageKey) !== null

export const getProject = (): string => getDevicePref('project')
export const setProject = (key: string): void => setDevicePref('project', key.trim() || 'devrounds')
