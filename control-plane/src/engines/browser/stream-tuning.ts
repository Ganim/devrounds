// How the drawer's picture is produced (P5-T39), from cx-env 44fc265 hub/integrations/stream-tuning.ts: which JPEG
// quality, width and frame rate to ask the browser for, and how many pictures may be on the wire before the hub waits
// for the viewer. No I/O and no clock: the drawer stream (drawer-stream.ts) feeds one Sample per second and applies what
// comes back.
//
// Why a ladder instead of three independent knobs: when the link cannot carry the stream, "lower the quality a bit" and
// "lower the frame rate" are not interchangeable, and the right order is a product choice (keep 30 fps on a phone, give
// up 60 first, then quality, then width, and only at the bottom drop below 30). One ordered list of steps, moved by
// measurements, keeps that order in one place and makes oscillation easy to damp.

export const STREAM_MODES = ['auto', 'fluid', 'quality', 'max', 'economy'] as const
export type StreamMode = (typeof STREAM_MODES)[number]

export type Step = {
  // Frame rate ceiling the hub paces itself to (the browser emits only on change, so a still page costs nothing).
  fps: number
  // JPEG quality 1-100.
  quality: number
  // Fraction of the device width the picture is rendered at (1 = the width the viewer asked for).
  scale: number
}

/** Best first. Steps 0-2 are the 60 fps tier (only on a link with room to spare), 3-8 the 30 fps tier. */
export const LADDER: readonly Step[] = [
  { fps: 60, quality: 75, scale: 1 },
  { fps: 60, quality: 65, scale: 1 },
  { fps: 60, quality: 55, scale: 0.85 },
  { fps: 30, quality: 70, scale: 1 },
  { fps: 30, quality: 60, scale: 1 },
  { fps: 30, quality: 55, scale: 0.85 },
  { fps: 30, quality: 50, scale: 0.75 },
  { fps: 30, quality: 45, scale: 0.65 },
  { fps: 30, quality: 40, scale: 0.55 },
  { fps: 20, quality: 40, scale: 0.55 },
  { fps: 15, quality: 35, scale: 0.5 },
]

export type ModeConfig = {
  steps: readonly Step[]
  // Index inside `steps` where a fresh stream starts.
  start: number
  // Soft ceiling on what the stream may spend, KB/s; over it the ladder steps down even when the link keeps up.
  budgetKBps: number
  // Once the page stops changing, send one lossless still of it: the moving stream may be soft because the eye forgives
  // it; a page at rest is read, so it gets full quality.
  refine: boolean
}

/**
 * - auto: the whole ladder, starts at the 30 fps tier and climbs to 60 only while the link stays comfortable.
 * - fluid: 30 fps is the floor (quality and width give way instead of the frame rate), never above 30.
 * - quality: one fixed high-quality step, 30 fps.
 * - max: 30 fps and JPEG 90 at full width; only the quality gives way (to 70) when the link queues.
 * - economy: one fixed cheap step, 15 fps, for a metered connection; no still (it would cost more than the stream).
 */
export const MODES: Record<StreamMode, ModeConfig> = {
  auto: { steps: LADDER, start: 3, budgetKBps: 800, refine: true },
  fluid: { steps: LADDER.slice(3, 9), start: 1, budgetKBps: 900, refine: true },
  quality: { steps: [{ fps: 30, quality: 82, scale: 1 }], start: 0, budgetKBps: 1500, refine: true },
  max: {
    steps: [
      { fps: 30, quality: 90, scale: 1 },
      { fps: 30, quality: 80, scale: 1 },
      { fps: 30, quality: 70, scale: 1 },
    ],
    start: 0,
    budgetKBps: 1500,
    refine: true,
  },
  economy: { steps: [{ fps: 15, quality: 40, scale: 0.6 }], start: 0, budgetKBps: 200, refine: false },
}

/**
 * How many times the mode's budget a path may use, by its lowest round trip. The budgets are sized for a mobile link;
 * on loopback or Wi-Fi they made a dense page in motion drop to JPEG 40 at half width, and a ladder climbs only while
 * pictures keep coming, so a page that then went still stayed blurry. A short round trip is the evidence that the path
 * has room; at 80 ms and beyond (4G) the budget is the plain one.
 */
export function roomFactor(baseRttMs: number | null): number {
  if (baseRttMs === null) return 1
  if (baseRttMs <= 45) return 6
  if (baseRttMs < 80) return 3
  return 1
}

export const MIN_WIDTH = 320
/** Widest picture the stream produces: a 1440 px window at 2x fits. */
export const MAX_WIDTH = 2880

/** The `maxWidth` to give the browser: the device width scaled by the step, on a multiple of 16 (the JPEG grid). */
export function widthFor(step: Step, deviceWidth: number): number {
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round((deviceWidth * step.scale) / 16) * 16))
}

export const MIN_WINDOW = 2
export const MAX_WINDOW = 8

const windowNeeded = (fps: number, baseRttMs: number | null) => Math.ceil((fps * ((baseRttMs ?? 0) + 25)) / 1000) + 1

/**
 * Pictures allowed on the wire without an ack. To sustain `fps` over a path with round trip `baseRttMs`, fps x RTT
 * pictures must be in flight; +1 absorbs jitter. More would only turn into queueing delay.
 */
export function windowFor(fps: number, baseRttMs: number | null): number {
  return Math.min(MAX_WINDOW, Math.max(MIN_WINDOW, windowNeeded(fps, baseRttMs)))
}

/** False when the round trip is so long that `fps` would need more pictures in flight than the window holds. */
export function canSustain(fps: number, baseRttMs: number | null): boolean {
  return windowNeeded(fps, baseRttMs) <= MAX_WINDOW
}

/** What one second of streaming looked like. */
export type Sample = {
  // Pictures the browser produced this tick (before the hub dropped any).
  received: number
  // KB/s written to the socket.
  kbps: number
  // Mean ack round trip (hub -> viewer -> hub, paint included); null before the first ack.
  rttMs: number | null
  // Lowest round trip seen recently: the path with no queue in it.
  baseRttMs: number | null
}

export type TuningState = {
  index: number
  // Consecutive comfortable ticks.
  calm: number
  // Ticks to wait before the next climb.
  holdOff: number
  // Recent step-downs; each one doubles the hold-off so the ladder does not oscillate around a link's limit.
  strikes: number
  // Ticks since the index last moved.
  stable: number
}

export const initialTuning = (mode: StreamMode): TuningState => ({
  index: MODES[mode].start,
  calm: 0,
  holdOff: 0,
  strikes: 0,
  stable: 0,
})

const MIN_FRAMES_FOR_SIGNAL = 4
const STRIKE_FORGET_TICKS = 60
const MAX_HOLD_OFF = 40

/** True when pictures sit in a queue between the hub and the viewer: the round trip grew past its floor. */
export function isQueueing(rttMs: number | null, baseRttMs: number | null): boolean {
  return rttMs !== null && baseRttMs !== null && rttMs > baseRttMs * 1.5 + 40
}

/**
 * Moves the ladder one tick. Down fast (one tick of evidence: a queue or an overspent budget; two steps when far over
 * it), up slowly (three comfortable ticks, after a hold-off that doubles with every recent step-down). A tick with almost
 * no pictures carries no signal (a still page) and changes nothing but the timers.
 */
export function adapt(state: TuningState, sample: Sample, mode: ModeConfig): TuningState {
  const last = mode.steps.length - 1
  const tick = { ...state, holdOff: Math.max(0, state.holdOff - 1), stable: state.stable + 1 }
  if (tick.stable >= STRIKE_FORGET_TICKS) tick.strikes = 0
  if (last === 0 || sample.received < MIN_FRAMES_FOR_SIGNAL) return tick

  // A 60 fps step on a path too long to keep that many pictures in flight only costs quality for nothing: leave it.
  if (mode.steps[state.index].fps > 30 && !canSustain(mode.steps[state.index].fps, sample.baseRttMs)) {
    return { ...tick, index: Math.min(last, state.index + 1), calm: 0, stable: 0 }
  }
  const budgetKBps = mode.budgetKBps * roomFactor(sample.baseRttMs)
  if (isQueueing(sample.rttMs, sample.baseRttMs) || sample.kbps > budgetKBps) {
    const jump = sample.kbps > budgetKBps * 1.6 ? 2 : 1
    const strikes = Math.min(state.strikes + 1, 4)
    return {
      index: Math.min(last, state.index + jump),
      calm: 0,
      holdOff: Math.min(MAX_HOLD_OFF, 5 * 2 ** strikes),
      strikes,
      stable: 0,
    }
  }

  const comfortable =
    sample.kbps < budgetKBps * 0.55 &&
    (sample.rttMs === null || sample.baseRttMs === null || sample.rttMs <= sample.baseRttMs * 1.25 + 25)
  if (!comfortable) return { ...tick, calm: 0 }
  const calm = state.calm + 1
  const better = state.index > 0 ? mode.steps[state.index - 1] : null
  if (better !== null && better.fps > 30 && !canSustain(better.fps, sample.baseRttMs)) return { ...tick, calm }
  if (calm >= 3 && tick.holdOff === 0 && state.index > 0) return { ...tick, index: state.index - 1, calm: 0, stable: 0 }
  return { ...tick, calm }
}
