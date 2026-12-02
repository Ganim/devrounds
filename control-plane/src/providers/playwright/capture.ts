import { randomBytes } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, isAbsolute, join, relative } from 'node:path'
import type { BrowserContext } from 'playwright-core'
import type { BinaryKind } from '../../engines/browser/contract.ts'
import { DevRoundsError } from '../../errors/error.ts'
import type { TargetSpec } from '../../visual/file.ts'
import { browsersDir, REVISION, verifiedBinary } from './install.ts'

// The visual check's camera (cli `visual check`, P4 design §2.D 26): the pinned headless shell, verified like every
// launch (install.ts), one fresh context per target with the target's viewport and colour scheme. Its revision and
// kind go with every picture, since baselines are keyed by them (the spike measured 8 % of pixels differing between
// the shell and full Chromium).
//
// A context here never holds a login: no storage state, no browser_login secret, and no cookie but what the page sets
// itself, so a picture never shows a signed-in session (the rule P4-T05 applies to browser_screenshot). The browser
// is the check run's own, inside the run's Job like any process of the run, not the hub's pool: the pool serves the
// hub's tool calls under hub tokens, while a gate check is a short batch run whose memory is its own run's need.
//
// A file target is a page of the repo, and a page decides what it loads. Opened as file:// it could pull in any file
// of the machine (an absolute file:// image, a ../ path, a frame) and the picture would show it. So the repo is served
// over loopback HTTP under a random prefix, the server answers only files whose real path is inside the repo, and the
// target's context aborts every request off that prefix; Chromium itself refuses file:// from an http page.

// A route or story target has its url; a file target is spec.ref under the repo.
export type CaptureJob = { key: string; spec: TargetSpec; url?: string }
export type Engine = { revision: string; binary: BinaryKind }
export type Capture = { engine: Engine; shots: Map<string, Buffer> }

const NAVIGATION_TIMEOUT_MS = 30_000

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
}

type RepoServer = { base: string; close: () => Promise<void> }

/** Serves the files of `repo` at `${base}<path>`; anything else, a link out of the repo included, is a 404. */
export async function serveRepo(repo: string): Promise<RepoServer> {
  const root = await realpath(repo)
  const prefix = `/${randomBytes(16).toString('hex')}/`
  const server: Server = createServer((req, res) => {
    const answer = async () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname
      if ((req.method !== 'GET' && req.method !== 'HEAD') || !path.startsWith(prefix)) return null
      const file = await realpath(join(root, decodeURIComponent(path.slice(prefix.length))))
      const rel = relative(root, file)
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || !(await stat(file)).isFile()) return null
      return { body: await readFile(file), type: CONTENT_TYPES[extname(file).toLowerCase()] }
    }
    answer()
      .catch(() => null)
      .then((found) => {
        if (!found) {
          res.writeHead(404).end()
          return
        }
        res.writeHead(200, {
          'content-type': found.type ?? 'application/octet-stream',
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        })
        res.end(req.method === 'HEAD' ? undefined : found.body)
      })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  return {
    base: `http://127.0.0.1:${port}${prefix}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

// Everything a file target's page asks for, its own navigations and redirects included, stays under `base`.
async function containTo(context: BrowserContext, base: string): Promise<void> {
  await context.route('**/*', (route) => (route.request().url().startsWith(base) ? route.continue() : route.abort()))
}

/**
 * Captures each job in order, file targets from `repo`; DR560 for a missing or changed browser, DR101 at the target
 * for a page that fails.
 */
export async function captureTargets(jobs: CaptureJob[], repo: string, root: string = browsersDir()): Promise<Capture> {
  const executablePath = await verifiedBinary(root)
  const { chromium } = await import('playwright-core')
  const served = jobs.some((j) => j.spec.kind === 'file') ? await serveRepo(repo) : null
  const shots = new Map<string, Buffer>()
  try {
    const browser = await chromium.launch({ executablePath, headless: true })
    try {
      for (const job of jobs) {
        const url =
          job.spec.kind === 'file'
            ? `${served?.base}${job.spec.ref.split('/').map(encodeURIComponent).join('/')}`
            : (job.url as string)
        const refused = (reason: string) =>
          new DevRoundsError('DR101', {
            path: `target ${job.key}`,
            reason: `could not be captured at ${url} (${reason})`,
          })
        const context = await browser.newContext({
          viewport: { width: job.spec.width, height: job.spec.height },
          deviceScaleFactor: 1,
          colorScheme: job.spec.theme,
          reducedMotion: 'reduce',
          acceptDownloads: false,
          // A worker would fetch outside the context's routes.
          serviceWorkers: 'block',
        })
        try {
          if (job.spec.kind === 'file' && served) await containTo(context, served.base)
          const page = await context.newPage()
          page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS)
          const response = await page.goto(url, { waitUntil: 'load' })
          // An error page would become a baseline a human might approve without looking.
          if (response && !response.ok()) throw refused(`it answered HTTP ${response.status()}`)
          // Web fonts swap in after load; a picture taken before shows the fallback font.
          await page.evaluate(() => document.fonts.ready.then(() => undefined))
          shots.set(
            job.key,
            await page.screenshot({ fullPage: job.spec.fullPage, animations: 'disabled', caret: 'hide', type: 'png' }),
          )
        } catch (err) {
          throw err instanceof DevRoundsError ? err : refused((err as Error).message.split('\n')[0])
        } finally {
          await context.close()
        }
      }
    } finally {
      await browser.close()
    }
  } finally {
    await served?.close()
  }
  return { engine: { revision: REVISION, binary: 'shell' }, shots }
}
