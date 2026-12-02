import { Worker } from 'node:worker_threads'
import { DevRoundsError } from '../errors/error.ts'
import { MAX_PIXELS } from './file.ts'

export type Size = { width: number; height: number }
export type DiffJob = { current: Uint8Array; baseline: Uint8Array | null; maxPixels: number }
// diffPixels and diff are null without a baseline; diff is null too when nothing differs or the sizes differ.
export type DiffAnswer = { size: Size; baselineSize: Size | null; diffPixels: number | null; diff: Uint8Array | null }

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
    const worker = new Worker(new URL('./diff-worker.ts', import.meta.url), { workerData: job })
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
