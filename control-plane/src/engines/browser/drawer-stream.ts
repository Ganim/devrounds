import type { DrawerViewport } from './drawer-protocol.ts'
import { FRAME_FORMAT_JPEG, FRAME_FORMAT_PNG } from './drawer-protocol.ts'
import { FramePump, type PumpFrame } from './frame-pump.ts'
import {
  adapt,
  initialTuning,
  MODES,
  type Step,
  type StreamMode,
  type TuningState,
  widthFor,
  windowFor,
} from './stream-tuning.ts'

// One drawer session's picture (P5-T39), from cx-env 44fc265 hub/integrations/browser-screencast.ts (ScreencastSession):
// the page's screencast pictures go out through a FramePump, and once a second the measured bytes and ack round trip
// move a quality/width/fps ladder (stream-tuning.ts); the screencast restarts only when the quality or width really
// changes. When the page stops changing for REFINE_IDLE_MS, one lossless still of it goes out, so a page read after a
// scroll or a load is as sharp as its window, whatever the moving picture was reduced to.

/** What the stream needs from the drawer page (drawer-host.ts DrawerPage). */
export type StreamPage = {
  startScreencast(onFrame: (frame: ScreencastFrame) => void, settings: ScreencastSettings): Promise<void>
  stopScreencast(): Promise<void>
  /** A picture of the whole window at its pixel ratio; null when the page could not take one. */
  still(format: 'png' | 'jpeg', quality?: number): Promise<Buffer | null>
}

export type ScreencastSettings = { quality: number; maxWidth: number }
/** A screencast picture; `release` lets the browser produce the next one. */
export type ScreencastFrame = { image: Buffer; width: number; height: number; release(): void }

/** Injected so the adaptive loop runs without real time in a test; production uses the defaults. */
export type StreamRuntime = {
  now(): number
  setTimer(ms: number, fn: () => void): () => void
  every(ms: number, fn: () => void): () => void
}

const realRuntime: StreamRuntime = {
  now: () => Date.now(),
  setTimer: (ms, fn) => {
    const t = setTimeout(fn, ms)
    t.unref()
    return () => clearTimeout(t)
  },
  every: (ms, fn) => {
    const t = setInterval(fn, ms)
    t.unref()
    return () => clearInterval(t)
  },
}

/** A page that stopped changing for this long gets its still: short enough to feel instant, long enough not to chase a scroll. */
export const REFINE_IDLE_MS = 250
/** Pictures the browser reports this soon after a still was taken are the capture's own repaint, not a change of the page. */
export const REFINE_ECHO_MS = 150
/** A still bigger than this (a photo-heavy page as PNG) goes as JPEG 92 instead. */
export const REFINE_PNG_MAX_BYTES = 700 * 1024
const TICK_MS = 1000

type WireFrame = PumpFrame & { image: Buffer; width: number; height: number; format: number }

/** What the viewer is told once a second (drawer-protocol.ts HubMessage `stats`, without the session). */
export type StreamStats = {
  t: 'stats'
  fps: number
  kbps: number
  rttMs: number | null
  dropped: number
  quality: number
  maxWidth: number
  fpsCap: number
  window: number
  mode: StreamMode
  vw: number
  vh: number
  dpr: number
  refined: boolean
}

export type StreamOptions = {
  page: StreamPage
  viewport: DrawerViewport
  mode?: StreamMode
  /** Puts one picture on the wire. */
  send(seq: number, width: number, height: number, image: Buffer, format: number): void
  stats(stats: StreamStats): void
  runtime?: Partial<StreamRuntime>
}

export class DrawerStream {
  readonly #page: StreamPage
  readonly #send: StreamOptions['send']
  readonly #stats: StreamOptions['stats']
  readonly #runtime: StreamRuntime
  readonly #pump: FramePump<WireFrame>
  #mode: StreamMode
  #tuning: TuningState
  #viewport: DrawerViewport
  // The page's window in CSS px as its last picture reported it.
  #size: { width: number; height: number }
  #running = false
  // What the browser produces now, so it restarts only on a real change.
  #applied: ScreencastSettings | null = null
  #restarting: Promise<void> | null = null
  #stopTick: (() => void) | null = null
  #wasReporting = false
  // Lowest ack round trip of each of the last ten ticks.
  readonly #recentMins: number[] = []
  #cancelRefine: (() => void) | null = null
  // Bumped by every picture: a still taken before the newest picture is stale and dropped.
  #generation = 0
  #refined = false
  #capturing = false
  #echoUntil = 0

  constructor(options: StreamOptions) {
    this.#page = options.page
    this.#send = options.send
    this.#stats = options.stats
    this.#runtime = { ...realRuntime, ...options.runtime }
    this.#mode = options.mode ?? 'auto'
    this.#tuning = initialTuning(this.#mode)
    this.#viewport = options.viewport
    this.#size = { width: options.viewport.width, height: options.viewport.height }
    this.#pump = new FramePump<WireFrame>({
      now: () => this.#runtime.now(),
      setTimer: (ms, fn) => this.#runtime.setTimer(ms, fn),
      window: windowFor(this.#step().fps, null),
      minIntervalMs: 1000 / this.#step().fps,
      transmit: (frame, seq) => this.#send(seq, frame.width, frame.height, frame.image, frame.format),
    })
  }

  /** The tuning in force (the stats message and the tests read it). */
  get tuning(): { quality: number; maxWidth: number; fps: number; mode: StreamMode } {
    const step = this.#step()
    return { quality: step.quality, maxWidth: widthFor(step, this.#viewport.width), fps: step.fps, mode: this.#mode }
  }

  async start(): Promise<void> {
    if (this.#running) return
    this.#running = true
    this.#stopTick ??= this.#runtime.every(TICK_MS, () => this.tick())
    await this.#page.startScreencast((frame) => this.#frame(frame), this.#settings())
  }

  async stop(): Promise<void> {
    if (!this.#running) return
    this.#running = false
    this.#stopTick?.()
    this.#stopTick = null
    this.#cancelRefine?.()
    this.#cancelRefine = null
    this.#pump.reset()
    this.#applied = null
    await this.#page.stopScreencast()
  }

  async dispose(): Promise<void> {
    await this.stop()
    this.#pump.dispose()
  }

  /** The viewer painted picture `seq`. Straight from the socket reader, never queued behind a slow command. */
  ack(seq: number): void {
    this.#pump.ack(seq)
  }

  setMode(mode: StreamMode): void {
    if (mode === this.#mode) return
    this.#mode = mode
    this.#tuning = initialTuning(mode)
    void this.#applyTuning()
    this.#armRefine()
  }

  /** The window changed: the screencast restarts when its width changes with it, and a new still follows. */
  setViewport(viewport: DrawerViewport): void {
    this.#viewport = viewport
    this.#size = { width: viewport.width, height: viewport.height }
    void this.#applyTuning()
    this.#armRefine()
  }

  /** Once a second: measure, adapt, apply, report. Public so a test drives it without waiting a second. */
  tick(): void {
    if (!this.#running) return
    const stats = this.#pump.takeStats()
    const seconds = TICK_MS / 1000
    const sample = {
      received: stats.received,
      kbps: stats.bytes / 1024 / seconds,
      rttMs: stats.rttMs,
      baseRttMs: this.#baseRtt(stats.minRttMs),
    }
    this.#tuning = adapt(this.#tuning, sample, MODES[this.#mode])
    const step = this.#step()
    const window = windowFor(step.fps, sample.baseRttMs)
    this.#pump.configure({ window })
    void this.#applyTuning()
    // A still page sends nothing, so it is not reported either, past the one tick that says it went quiet.
    const active = stats.received > 0
    if (active || this.#wasReporting) {
      this.#stats({
        t: 'stats',
        fps: Math.round(stats.sent / seconds),
        kbps: Math.round(sample.kbps),
        rttMs: sample.rttMs === null ? null : Math.round(sample.rttMs),
        dropped: stats.dropped,
        quality: step.quality,
        maxWidth: widthFor(step, this.#viewport.width),
        fpsCap: step.fps,
        window,
        mode: this.#mode,
        vw: this.#size.width,
        vh: this.#size.height,
        dpr: this.#viewport.dpr ?? 1,
        refined: this.#refined,
      })
    }
    this.#wasReporting = active
  }

  #step(): Step {
    const steps = MODES[this.#mode].steps
    return steps[Math.min(this.#tuning.index, steps.length - 1)]
  }

  #settings(): ScreencastSettings {
    const step = this.#step()
    this.#applied = { quality: step.quality, maxWidth: widthFor(step, this.#viewport.width) }
    return this.#applied
  }

  // Lowest round trip over about the last ten ticks: the path with no queue in it.
  #baseRtt(minThisTick: number | null): number | null {
    if (minThisTick !== null) {
      this.#recentMins.push(minThisTick)
      if (this.#recentMins.length > 10) this.#recentMins.shift()
    }
    return this.#recentMins.length === 0 ? null : Math.min(...this.#recentMins)
  }

  // Pushes the ladder step into the pump and, when quality or width changed, restarts the screencast with them.
  async #applyTuning(): Promise<void> {
    if (!this.#running) return
    const step = this.#step()
    this.#pump.configure({ minIntervalMs: 1000 / step.fps })
    while (this.#restarting !== null) await this.#restarting
    const want = { quality: step.quality, maxWidth: widthFor(step, this.#viewport.width) }
    const applied = this.#applied
    if (!this.#running || (applied && applied.quality === want.quality && applied.maxWidth === want.maxWidth)) return
    this.#restarting = (async () => {
      this.#pump.reset()
      if (this.#running) {
        await this.#page.startScreencast((frame) => this.#frame(frame), this.#settings()).catch(() => undefined)
      }
    })()
    try {
      await this.#restarting
    } finally {
      this.#restarting = null
    }
  }

  #frame(frame: ScreencastFrame): void {
    // Taking a still makes the browser paint once more, which the screencast reports as a new picture: that echo is not
    // a change of the page, and treating it as one would cancel the still it came from and start over, forever.
    if (!this.#running || this.#capturing || this.#runtime.now() < this.#echoUntil) {
      frame.release()
      return
    }
    this.#size = { width: frame.width, height: frame.height }
    this.#generation += 1
    this.#refined = false
    this.#armRefine()
    this.#pump.push({
      image: frame.image,
      width: frame.width,
      height: frame.height,
      format: FRAME_FORMAT_JPEG,
      size: frame.image.length,
      release: () => frame.release(),
    })
  }

  // Every picture cancels and re-arms the timer; a still taken before the newest picture is discarded.
  #armRefine(): void {
    this.#cancelRefine?.()
    this.#cancelRefine = null
    if (!this.#running || !MODES[this.#mode].refine) return
    const generation = this.#generation
    this.#cancelRefine = this.#runtime.setTimer(REFINE_IDLE_MS, () => {
      this.#cancelRefine = null
      void this.#refine(generation)
    })
  }

  async #refine(generation: number): Promise<void> {
    if (!this.#running || generation !== this.#generation) return
    this.#capturing = true
    try {
      let format = FRAME_FORMAT_PNG
      let image = await this.#page.still('png')
      if (image !== null && image.length > REFINE_PNG_MAX_BYTES) {
        image = await this.#page.still('jpeg', 92)
        format = FRAME_FORMAT_JPEG
      }
      if (image === null || !this.#running || generation !== this.#generation) return
      this.#refined = true
      const { width, height } = this.#size
      this.#pump.push({ image, width, height, format, size: image.length, sample: false, release: () => undefined })
    } catch {
      // The page navigated or closed mid-capture: its next picture arms the timer again.
    } finally {
      this.#capturing = false
      this.#echoUntil = this.#runtime.now() + REFINE_ECHO_MS
    }
  }
}
