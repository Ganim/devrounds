import { Worker } from 'node:worker_threads'
import { DevRoundsError } from '../errors/error.ts'
import { MAX_PIXELS } from './file.ts'

export type Size = { width: number; height: number }
export type DiffJob = { current: Uint8Array; baseline: Uint8Array | null; maxPixels: number }
// diffPixels and diff are null without a baseline; diff is null too when nothing differs or the sizes differ.
export type DiffAnswer = { size: Size; baselineSize: Size | null; diffPixels: number | null; diff: Uint8Array | null }

// The PNG signature, then the IHDR chunk: length 13, type, width and height big-endian, depth, colour type,
// compression, filter, interlace.
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MAX_SIDE = 16_384
// Greyscale, RGB, palette, grey with alpha, RGBA, all at 8 bits: what a browser writes, at most 4 bytes a pixel.
const COLOUR_TYPES = [0, 2, 3, 4, 6]

/**
 * Why `bytes` may not be decoded, read from its header alone, or null. A PNG is compressed, so a small upload can
 * declare a huge image (a decompression bomb): the size is bounded here, before anything inflates. pngjs bounds the
 * inflated data by the declared size only for a non-interlaced image, so an interlaced one is refused too.
 */
export function pngHeaderRefusal(bytes: Buffer, maxPixels: number): string | null {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(SIGNATURE)) return 'is not a PNG'
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') return 'is not a PNG'
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  if (width === 0 || height === 0 || width > MAX_SIDE || height > MAX_SIDE)
    return `is ${width}x${height}, over ${MAX_SIDE} pixels a side`
  if (width * height > maxPixels) return `is ${width}x${height}, over ${maxPixels} pixels`
  if (bytes[24] !== 8 || !COLOUR_TYPES.includes(bytes[25])) return 'is not an 8-bit PNG'
  if (bytes[28] !== 0) return 'is interlaced'
  // pngjs takes a later IHDR as the image's header, so a second one would declare a size never bounded above.
  for (let at = 33; at + 8 <= bytes.length; ) {
    const length = bytes.readUInt32BE(at)
    const type = bytes.toString('latin1', at + 4, at + 8)
    if (type === 'IHDR') return 'has more than one header'
    if (type === 'IEND') break
    at += 12 + length
  }
  return null
}

// A pair of 16-megapixel pages decodes and compares in a few seconds; past this the worker is stopped.
const DIFF_BUDGET_MS = 30_000
// Each worker holds two decoded images and a diff (up to ~200 MB) and a core: a burst of checks waits here.
const MAX_WORKERS = 2
let running = 0
const waiting: (() => void)[] = []

/**
 * Decodes `current` (DR101 when it is no PNG or is too large) and, with a `baseline`, counts the pixels that differ
 * and draws them, in a worker thread (diff-worker.ts) so the event loop stays free.
 */
export async function diffImages(current: Buffer, baseline: Buffer | null): Promise<DiffAnswer> {
  for (const [which, bytes] of [
    ['current', current],
    ['baseline', baseline],
  ] as const) {
    const refusal = bytes && pngHeaderRefusal(bytes, MAX_PIXELS)
    if (refusal) throw new DevRoundsError('DR101', { path: '/png', reason: `the ${which} image ${refusal}` })
  }
  while (running >= MAX_WORKERS) await new Promise<void>((resolve) => waiting.push(resolve))
  running++
  try {
    return await inWorker({ current, baseline, maxPixels: MAX_PIXELS })
  } finally {
    running--
    waiting.shift()?.()
  }
}

function inWorker(job: DiffJob): Promise<DiffAnswer> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./diff-worker.ts', import.meta.url), {
      workerData: job,
      // The pixels live in buffers outside this heap, bounded by the header check; the heap holds little else.
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32 },
    })
    let settled = false
    const finish = (settle: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      void worker.terminate()
      settle()
    }
    const refuse = (reason: string) => finish(() => reject(new DevRoundsError('DR101', { path: '/png', reason })))
    const timer = setTimeout(() => refuse(`took over ${DIFF_BUDGET_MS} ms to compare`), DIFF_BUDGET_MS)
    worker.on('message', (message: DiffAnswer | { error: string }) =>
      'error' in message ? refuse(message.error) : finish(() => resolve(message)),
    )
    // A worker that cannot start or dies (out of memory) is the control plane's failure, not the image's.
    worker.on('error', () => finish(() => reject(new DevRoundsError('DR501'))))
    worker.on('exit', () => finish(() => reject(new DevRoundsError('DR501'))))
  })
}
