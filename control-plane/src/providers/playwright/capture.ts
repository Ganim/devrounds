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

export type CaptureJob = { key: string; url: string; spec: TargetSpec }
// binary is a BinaryKind of the browser engine; a string here so a picture of another kind can be described.
export type Engine = { revision: string; binary: string }
export type Capture = { engine: Engine; shots: Map<string, Buffer> }

const NAVIGATION_TIMEOUT_MS = 30_000

/** Captures each job in order; DR560 for a missing or changed browser, DR101 at the target for a page that fails. */
export async function captureTargets(jobs: CaptureJob[], root: string = browsersDir()): Promise<Capture> {
  const executablePath = await verifiedBinary(root)
  const { chromium } = await import('playwright-core')
  const browser = await chromium.launch({ executablePath, headless: true })
  const shots = new Map<string, Buffer>()
  try {
    for (const job of jobs) {
      const refused = (reason: string) =>
        new DevRoundsError('DR101', {
          path: `target ${job.key}`,
          reason: `could not be captured at ${job.url} (${reason})`,
        })
      const context = await browser.newContext({
        viewport: { width: job.spec.width, height: job.spec.height },
        deviceScaleFactor: 1,
        colorScheme: job.spec.theme,
        reducedMotion: 'reduce',
        acceptDownloads: false,
      })
      try {
        const page = await context.newPage()
        page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS)
        const response = await page.goto(job.url, { waitUntil: 'load' })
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
  const binary: BinaryKind = 'shell'
  return { engine: { revision: REVISION, binary }, shots }
}
