// The service worker (P5-T23, ported from cx-env src/ui/sw.js): Web Push only. web/build.ts bundles it on its own to
// dist/sw.js (a classic script, no imports). It caches nothing and handles no fetch, so the page is always the one the
// control plane serves now: a rollback is never masked by a stale copy.

// The few service worker types used here (the web's tsconfig has the DOM lib, not WebWorker).
type PushEventLike = { data: { json(): unknown; text(): string } | null; waitUntil(p: Promise<unknown>): void }
type ClickEventLike = { notification: { close(): void; data: unknown }; waitUntil(p: Promise<unknown>): void }
type WindowClientLike = { url: string; focus(): Promise<unknown>; navigate?(url: string): Promise<unknown> }
type WorkerScope = {
  location: Location
  registration: { showNotification(title: string, options: object): Promise<void> }
  clients: {
    claim(): Promise<void>
    matchAll(o: object): Promise<WindowClientLike[]>
    openWindow(url: string): Promise<unknown>
  }
  skipWaiting(): Promise<void>
  addEventListener(type: 'install' | 'activate', fn: (e: { waitUntil(p: Promise<unknown>): void }) => void): void
  addEventListener(type: 'push', fn: (e: PushEventLike) => void): void
  addEventListener(type: 'notificationclick', fn: (e: ClickEventLike) => void): void
}

// A module for the type checker (its names stay its own); the bundle is a classic script all the same.
export {}

const scope = self as unknown as WorkerScope
const HOME = '#/'

// Only a hash of this app: a push never opens another site.
const hashOf = (url: unknown): string => (typeof url === 'string' && url.startsWith('#') ? url : HOME)

scope.addEventListener('install', () => void scope.skipWaiting())
scope.addEventListener('activate', (event) => event.waitUntil(scope.clients.claim()))

scope.addEventListener('push', (event) => {
  let message: { title?: unknown; body?: unknown; url?: unknown; tag?: unknown } = {}
  try {
    message = (event.data?.json() ?? {}) as typeof message
  } catch {
    message = { body: event.data?.text() ?? '' }
  }
  const tag = typeof message.tag === 'string' ? message.tag : undefined
  event.waitUntil(
    scope.registration.showNotification(String(message.title || 'DevRounds'), {
      body: String(message.body ?? ''),
      tag,
      // A newer notification with the same tag (the same conversation, run or session) replaces the older one.
      renotify: tag !== undefined,
      icon: 'icon.svg',
      data: { url: hashOf(message.url) },
    }),
  )
})

scope.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = new URL(
    `/${hashOf((event.notification.data as { url?: unknown } | null)?.url)}`,
    scope.location.origin,
  ).href
  event.waitUntil(
    (async () => {
      const windows = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true })
      const open = windows.find((w) => new URL(w.url).origin === scope.location.origin)
      if (!open) return scope.clients.openWindow(target)
      await open.focus()
      return open.navigate?.(target)
    })(),
  )
})
