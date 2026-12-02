import { parentPort, workerData } from 'node:worker_threads'
import pixelmatch from 'pixelmatch'
import { PNG } from 'pngjs'
import type { DiffAnswer, DiffJob } from './diff.ts'

// Decodes and compares two screenshots off the control plane's event loop (diff.ts): decoding, comparing and encoding
// a 1280x800 pair takes ~150 ms of CPU, which on the main thread would stall every tenant's requests.
const { current, baseline, maxPixels } = workerData as DiffJob

function decode(bytes: Uint8Array, which: string): PNG {
  let png: PNG
  try {
    png = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  } catch (err) {
    throw new Error(`the ${which} image is not a PNG that decodes (${(err as Error).message})`)
  }
  if (png.width * png.height > maxPixels) throw new Error(`the ${which} image is over ${maxPixels} pixels`)
  return png
}

function answer(): DiffAnswer {
  const now = decode(current, 'current')
  const size = { width: now.width, height: now.height }
  if (baseline === null) return { size, baselineSize: null, diffPixels: null, diff: null }
  const before = decode(baseline, 'baseline')
  const baselineSize = { width: before.width, height: before.height }
  // pixelmatch compares equal sizes only; a page that changed size differs everywhere, and has no diff picture.
  if (before.width !== now.width || before.height !== now.height) {
    return { size, baselineSize, diffPixels: now.width * now.height, diff: null }
  }
  const out = new PNG({ width: now.width, height: now.height })
  // pixelmatch's defaults: a per-pixel colour distance of 0.1, anti-aliased pixels detected and not counted.
  const diffPixels = pixelmatch(before.data, now.data, out.data, now.width, now.height)
  return { size, baselineSize, diffPixels, diff: diffPixels > 0 ? new Uint8Array(PNG.sync.write(out)) : null }
}

try {
  parentPort?.postMessage(answer())
} catch (err) {
  parentPort?.postMessage({ error: (err as Error).message })
}
