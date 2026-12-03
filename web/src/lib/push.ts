import { useCallback, useEffect, useState } from 'react'

// This browser's side of web push (P5-T23): the service worker web/build.ts writes to dist/sw.js, the permission, and
// the browser's subscription for the control plane's public key. The control plane stores the subscription per member
// and sends through it (control-plane notifications/push.ts).

export type BrowserPush = 'unsupported' | 'denied' | 'off' | 'on'

export type BrowserSubscription = { endpoint: string; p256dh: string; auth: string; label: string }

export const pushSupported = (): boolean =>
  typeof navigator !== 'undefined' &&
  'serviceWorker' in navigator &&
  typeof window !== 'undefined' &&
  'PushManager' in window &&
  'Notification' in window

const fromBase64Url = (text: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(binary, (c) => c.charCodeAt(0))
}

const sameKey = (key: ArrayBuffer | null, publicKey: string): boolean => {
  if (!key) return false
  const a = new Uint8Array(key)
  const b = fromBase64Url(publicKey)
  return a.length === b.length && a.every((byte, i) => byte === b[i])
}

const worker = () => navigator.serviceWorker.register('sw.js')

/** Whether this browser has notifications, has them blocked, or is subscribed for `publicKey`. */
export async function browserPush(publicKey: string | null): Promise<BrowserPush> {
  if (!pushSupported()) return 'unsupported'
  if (Notification.permission === 'denied') return 'denied'
  const registration = await navigator.serviceWorker.getRegistration()
  const subscription = await registration?.pushManager.getSubscription()
  return subscription && publicKey && sameKey(subscription.options.applicationServerKey, publicKey) ? 'on' : 'off'
}

/** "Chrome on Windows": what the devices list shows for this browser. */
export function deviceLabel(agent = navigator.userAgent): string {
  const browser = /Edg\//.test(agent)
    ? 'Edge'
    : /Firefox\//.test(agent)
      ? 'Firefox'
      : /Chrome\//.test(agent)
        ? 'Chrome'
        : /Safari\//.test(agent)
          ? 'Safari'
          : 'Browser'
  const system = /iPhone|iPad/.test(agent)
    ? 'iOS'
    : /Android/.test(agent)
      ? 'Android'
      : /Windows/.test(agent)
        ? 'Windows'
        : /Mac OS X/.test(agent)
          ? 'macOS'
          : /Linux/.test(agent)
            ? 'Linux'
            : ''
  return system ? `${browser} on ${system}` : browser
}

/**
 * Asks for the permission and subscribes this browser to `publicKey`. A subscription made for another key (the pair
 * was replaced) is dropped first: the push services refuse to deliver it with the new key.
 */
export async function subscribeBrowser(publicKey: string): Promise<BrowserSubscription> {
  if (!pushSupported()) throw new Error('This browser has no web push.')
  if ((await Notification.requestPermission()) !== 'granted') {
    throw new Error('Notifications are blocked for this site; allow them in the browser settings.')
  }
  const registration = await worker()
  await navigator.serviceWorker.ready
  const existing = await registration.pushManager.getSubscription()
  if (existing && !sameKey(existing.options.applicationServerKey, publicKey)) await existing.unsubscribe()
  const subscription =
    existing && sameKey(existing.options.applicationServerKey, publicKey)
      ? existing
      : await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: fromBase64Url(publicKey),
        })
  const json = subscription.toJSON()
  return {
    endpoint: subscription.endpoint,
    p256dh: json.keys?.p256dh ?? '',
    auth: json.keys?.auth ?? '',
    label: deviceLabel(),
  }
}

/** Drops this browser's subscription, if any. */
export async function unsubscribeBrowser(): Promise<void> {
  if (!pushSupported()) return
  const registration = await navigator.serviceWorker.getRegistration()
  await (await registration?.pushManager.getSubscription())?.unsubscribe()
}

/** This browser's push state for `publicKey`, read again by `check` (after a switch). */
export function useBrowserPush(publicKey: string | null) {
  const [browser, setBrowser] = useState<BrowserPush | null>(null)
  const check = useCallback(() => {
    browserPush(publicKey).then(setBrowser, () => setBrowser('off'))
  }, [publicKey])
  useEffect(check, [check])
  return { browser, check }
}
