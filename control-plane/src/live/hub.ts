import { type Listener, listen, type WakeLog } from '../scheduler/wake.ts'

export const LIVE_CHANNEL = 'devrounds_live'

/**
 * Something the web view shows changed (migrations/0035_live_notify.ts). Ids only: the client refetches through the
 * tenant-scoped routes, so RLS stays the only read path. `project` null reaches every project of the tenant (a
 * machine, or a row whose table has no project column); `key` names the row when the client narrows by it (a run).
 */
export type LiveEvent = { tenant: string; project: string | null; topic: string; key: string | null }

/** What a stream receives: an event of its tenant, or `reset` when events may have been lost. */
export type LiveMessage = { topic: string; key: string | null }

type Subscriber = { tenantId: string; projectId: string; send(message: LiveMessage): void }

// Machine rows move with every report and Hello (machines/service.ts), every few seconds per machine; the machines
// page needs no more than one refetch per machine per 5 s (P5 design call 5). Trailing, so the last change is never
// dropped. `hub` (hub calls and secret uses, 0039_hub_member_reads.ts) comes once per tool call of a busy agent run;
// the audit page needs no more than one refetch per 5 s either.
const THROTTLE_MS: Record<string, number> = { machine: 5000, hub: 5000 }

/**
 * Fans the `devrounds_live` NOTIFYs out to the SSE streams of this process (api/live-routes.ts). The channel is
 * database-wide and carries every tenant's events, so the tenant filter here is the isolation boundary: a stream gets
 * only the events of the tenant it was opened for (live.test.ts).
 */
export class LiveHub {
  readonly #log: WakeLog
  readonly #subscribers = new Map<string, Set<Subscriber>>()
  // Throttled events waiting for their window to end, by tenant/topic/key; a key present means a window is open.
  readonly #pending = new Map<string, LiveEvent | null>()
  readonly #timers = new Set<NodeJS.Timeout>()
  #listener: Listener | undefined
  #stopped = false

  constructor(log: WakeLog) {
    this.#log = log
  }

  /** LISTENs on `listenUrl` over one dedicated connection. One that cannot connect is logged and retried; clients poll
   * meanwhile (web/src/data/live.ts). */
  async start(listenUrl: string): Promise<void> {
    if (this.#stopped) return
    let first = true
    this.#listener = listen(
      listenUrl,
      LIVE_CHANNEL,
      (payload) => this.#onNotify(payload),
      this.#log,
      () => {
        // NOTIFYs sent while the connection was down are lost: every stream refetches what it shows.
        if (!first) this.#broadcast({ topic: 'reset', key: null })
        first = false
      },
    )
    await this.#listener.ready
  }

  async stop(): Promise<void> {
    this.#stopped = true
    for (const timer of this.#timers) clearTimeout(timer)
    this.#timers.clear()
    await this.#listener?.close()
  }

  subscribe(subscriber: Subscriber): () => void {
    let set = this.#subscribers.get(subscriber.tenantId)
    if (!set) {
      set = new Set()
      this.#subscribers.set(subscriber.tenantId, set)
    }
    set.add(subscriber)
    return () => {
      set.delete(subscriber)
      if (set.size === 0) this.#subscribers.delete(subscriber.tenantId)
    }
  }

  /** An event of state the database does not hold (an executor session ending), or one parsed from a NOTIFY. */
  publish(event: LiveEvent): void {
    if (this.#stopped) return
    const throttle = THROTTLE_MS[event.topic]
    if (throttle === undefined) {
      this.#deliver(event)
      return
    }
    const id = `${event.tenant}/${event.topic}/${event.key}`
    if (this.#pending.has(id)) {
      this.#pending.set(id, event)
      return
    }
    this.#deliver(event)
    this.#pending.set(id, null)
    const timer = setTimeout(() => {
      this.#timers.delete(timer)
      const last = this.#pending.get(id)
      this.#pending.delete(id)
      if (last) this.publish(last)
    }, throttle)
    this.#timers.add(timer)
  }

  #onNotify(payload: string): void {
    let event: LiveEvent
    try {
      event = JSON.parse(payload)
    } catch (err) {
      this.#log.warn({ err, payload }, 'live NOTIFY payload is not JSON')
      return
    }
    if (typeof event.tenant !== 'string' || typeof event.topic !== 'string') return
    this.publish(event)
  }

  #deliver(event: LiveEvent): void {
    const message = { topic: event.topic, key: event.key ?? null }
    for (const subscriber of this.#subscribers.get(event.tenant) ?? []) {
      if (event.project === null || event.project === undefined || event.project === subscriber.projectId) {
        subscriber.send(message)
      }
    }
  }

  #broadcast(message: LiveMessage): void {
    for (const set of this.#subscribers.values()) for (const subscriber of set) subscriber.send(message)
  }
}
