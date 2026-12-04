// Which picture of the drawer goes on the wire and when (P5-T39), from cx-env 44fc265 hub/integrations/frame-pump.ts.
// The browser produces pictures, the viewer paints them and acks; this sits in between and owns two guarantees:
//
// - Never a growing queue: at most `window` pictures are unacked on the wire and at most one waits to be sent. A picture
//   that arrives while another waits replaces it, so what goes out is always the newest, and memory is bounded by
//   `window + 1` pictures whatever the link does.
// - The browser is throttled by the sends: it stops producing after a couple of pictures it was not acked for, so a
//   picture is released (acked to the browser) only once it is transmitted or the stream resets. A dropped picture's
//   release waits for the next transmit, so a stalled link pauses the browser instead of encoding pictures for nothing.
//
// A window slot frees on the viewer's ack (cumulative: acking N frees every seq <= N). Clock and timers are injected.

export type PumpFrame = {
  // Wire size, for the bandwidth statistics.
  size: number
  // False for a one-off still (the lossless picture of a page at rest): it counts in neither the byte nor the frame
  // statistics and its ack is not a round-trip sample (a 300 KB image over 4G would look like a queue).
  sample?: boolean
  // Tells the browser it may produce the next picture. Called exactly once.
  release(): void
}

export type PumpOptions<F extends PumpFrame> = {
  transmit(frame: F, seq: number): void
  now(): number
  // One-shot timer; answers its canceller.
  setTimer(ms: number, fn: () => void): () => void
  window: number
  // Minimum gap between two transmits (the fps ceiling); 0 = as fast as pictures come.
  minIntervalMs: number
}

/** A sent picture with no ack for this long is written off, so a lost ack cannot stall the stream for good. */
export const STALE_ACK_MS = 2000

export type PumpStats = {
  // Pictures handed in by the browser since the last takeStats.
  received: number
  sent: number
  dropped: number
  bytes: number
  // Mean ack round trip of the period; null without an ack.
  rttMs: number | null
  // Lowest round trip of the period; null without an ack.
  minRttMs: number | null
}

const emptyStats = () => ({
  received: 0,
  sent: 0,
  dropped: 0,
  bytes: 0,
  rttSum: 0,
  rttCount: 0,
  minRtt: Number.POSITIVE_INFINITY,
})

export class FramePump<F extends PumpFrame = PumpFrame> {
  readonly #options: PumpOptions<F>
  #window: number
  #minIntervalMs: number
  readonly #inFlight = new Map<number, number>()
  // Sent seqs whose ack is not a round-trip sample (PumpFrame.sample).
  readonly #unsampled = new Set<number>()
  #pending: F | null = null
  // Pictures dropped or already sent whose browser ack is owed; released on the next transmit.
  #deferred: F[] = []
  #seq = 0
  // When the next transmit is due; it advances one interval per send, so timer lateness does not eat into the rate.
  #nextSlot = Number.NEGATIVE_INFINITY
  #cancelTimer: (() => void) | null = null
  #disposed = false
  #stats = emptyStats()

  constructor(options: PumpOptions<F>) {
    this.#options = options
    this.#window = Math.max(1, options.window)
    this.#minIntervalMs = Math.max(0, options.minIntervalMs)
  }

  /** Pictures on the wire without an ack, plus the one waiting: the bound the "never a growing queue" rule promises. */
  get outstanding(): number {
    return this.#inFlight.size + (this.#pending === null ? 0 : 1)
  }

  configure(next: { window?: number; minIntervalMs?: number }): void {
    if (next.window !== undefined) this.#window = Math.max(1, next.window)
    if (next.minIntervalMs !== undefined) this.#minIntervalMs = Math.max(0, next.minIntervalMs)
    this.#pump()
  }

  /** A picture from the browser. The newest always wins the single waiting slot. */
  push(frame: F): void {
    if (this.#disposed) {
      frame.release()
      return
    }
    if (frame.sample !== false) this.#stats.received += 1
    if (this.#pending !== null) {
      if (this.#pending.sample !== false) this.#stats.dropped += 1
      this.#deferred.push(this.#pending)
    }
    this.#pending = frame
    this.#pump()
  }

  /** The viewer painted `seq`, and so every picture before it. */
  ack(seq: number): void {
    if (this.#disposed) return
    const now = this.#options.now()
    for (const [id, sentAt] of this.#inFlight) {
      if (id > seq) continue
      this.#inFlight.delete(id)
      const sampled = !this.#unsampled.delete(id)
      // Only the newest acked picture is a clean sample; older ones were acked late by the cumulative rule.
      if (id === seq && sampled) {
        const rtt = Math.max(0, now - sentAt)
        this.#stats.rttSum += rtt
        this.#stats.rttCount += 1
        this.#stats.minRtt = Math.min(this.#stats.minRtt, rtt)
      }
    }
    this.#pump()
  }

  /** Counters since the previous call (one per adaptation tick). */
  takeStats(): PumpStats {
    const s = this.#stats
    this.#stats = emptyStats()
    return {
      received: s.received,
      sent: s.sent,
      dropped: s.dropped,
      bytes: s.bytes,
      rttMs: s.rttCount === 0 ? null : s.rttSum / s.rttCount,
      minRttMs: s.rttCount === 0 ? null : s.minRtt,
    }
  }

  /** Forgets what is in flight and releases what the browser is owed (screencast stopped or restarted). */
  reset(): void {
    this.#cancelTimer?.()
    this.#cancelTimer = null
    this.#inFlight.clear()
    this.#unsampled.clear()
    if (this.#pending !== null) this.#deferred.push(this.#pending)
    this.#pending = null
    this.#releaseDeferred()
  }

  dispose(): void {
    this.reset()
    this.#disposed = true
  }

  #releaseDeferred(): void {
    const owed = this.#deferred
    this.#deferred = []
    for (const frame of owed) frame.release()
  }

  #pump(): void {
    if (this.#disposed || this.#pending === null) return
    const now = this.#options.now()
    for (const [id, sentAt] of this.#inFlight) {
      if (now - sentAt < STALE_ACK_MS) continue
      this.#inFlight.delete(id)
      this.#unsampled.delete(id)
    }
    if (this.#inFlight.size >= this.#window) {
      this.#wake(STALE_ACK_MS - (now - Math.min(...this.#inFlight.values())))
      return
    }
    const wait = this.#nextSlot - now
    if (wait > 0) this.#wake(wait)
    else this.#transmitPending(now)
  }

  // One timer at most; it only runs #pump again, which checks every condition anew.
  #wake(ms: number): void {
    if (this.#cancelTimer !== null) return
    this.#cancelTimer = this.#options.setTimer(Math.max(1, Math.ceil(ms)), () => {
      this.#cancelTimer = null
      this.#pump()
    })
  }

  #transmitPending(now: number): void {
    const frame = this.#pending
    if (frame === null) return
    this.#pending = null
    this.#seq += 1
    const seq = this.#seq
    // A slightly late timer is caught up (the average rate holds); after an idle spell no credit is banked.
    this.#nextSlot =
      now - this.#nextSlot > this.#minIntervalMs ? now + this.#minIntervalMs : this.#nextSlot + this.#minIntervalMs
    this.#inFlight.set(seq, now)
    if (frame.sample === false) this.#unsampled.add(seq)
    else {
      this.#stats.sent += 1
      this.#stats.bytes += frame.size
    }
    this.#options.transmit(frame, seq)
    frame.release()
    this.#releaseDeferred()
  }
}
