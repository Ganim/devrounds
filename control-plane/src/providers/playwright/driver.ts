import type { Browser, BrowserContext, Page } from 'playwright-core'
import type {
  ActAction,
  BrowserDriver,
  BrowserLauncher,
  ContextDriver,
  PageDriver,
  StorageState,
} from '../../engines/browser/contract.ts'
import { originOf } from '../../engines/browser/contract.ts'
import { collectNodes, FILLED_ATTRIBUTE, REF_ATTRIBUTE, type SnapshotNode } from '../../engines/browser/snapshot.ts'
import { fail } from '../../errors/error.ts'
import { browsersDir, verifiedBinary } from './install.ts'

// The browser engine's driver on playwright-core (ported from cx-env's playwright-driver.ts, behaviour not code). The
// pinned headless shell is launched by its executable path after install.ts verified it, headless, with Playwright's
// default switch set untouched (the spike measured a browser spawned without them starting its updater and
// downloading components into the profile). playwright-core is imported on the first launch, so a hub that never
// opens a page never loads it (the hub's idle footprint).
//
// Contexts never ignore certificate errors and never accept downloads: a context may hold a granted login of a real
// site, and a download would land a file of the site's choosing on the machine.

export const VIEWPORT = { width: 1280, height: 800 } as const
const ACTION_TIMEOUT_MS = 15_000
const NAVIGATION_TIMEOUT_MS = 30_000

function locatorOf(page: Page, ref: string) {
  if (!/^e\d{1,5}$/.test(ref)) fail('DR101', { path: '/args/ref', reason: 'must be a ref (e12) from browser_snapshot' })
  return page.locator(`[${REF_ATTRIBUTE}="${ref}"]`)
}

export class PlaywrightPage implements PageDriver {
  readonly page: Page

  constructor(page: Page) {
    this.page = page
    page.setDefaultTimeout(ACTION_TIMEOUT_MS)
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS)
  }

  async goto(url: string): Promise<void> {
    await this.page.goto(url, { waitUntil: 'domcontentloaded' })
  }

  url(): string {
    return this.page.url()
  }

  title(): Promise<string> {
    return this.page.title().catch(() => '')
  }

  collect(): Promise<SnapshotNode[]> {
    return this.page.evaluate(collectNodes)
  }

  async act(ref: string, action: ActAction, value: string | undefined): Promise<void> {
    const target = locatorOf(this.page, ref)
    if ((await target.count()) === 0) {
      fail('DR101', { path: '/args/ref', reason: `${ref} is not on the page; take a new browser_snapshot` })
    }
    const element = target.first()
    switch (action) {
      case 'click':
        return element.click()
      case 'fill':
        return element.fill(value ?? '')
      case 'press':
        return element.press(value ?? 'Enter')
      case 'select':
        await element.selectOption(value ?? '')
        return
      case 'check':
        return element.check()
      case 'uncheck':
        return element.uncheck()
      case 'hover':
        return element.hover()
    }
  }

  // The top frame only, and its origin compared with the login's before each write, so a navigation between the
  // open and the fill cannot put a password into another site.
  async fillLogin(origin: string, login: { username: string; password: string }): Promise<string[]> {
    const frame = this.page.mainFrame()
    const onOrigin = (): void => {
      if (originOf(frame.url()) !== origin) {
        fail('DR458', {
          name: 'login',
          reason: `the page left ${origin} before the form was filled; nothing was typed`,
        })
      }
    }
    onOrigin()
    const filled: string[] = []
    const password = frame.locator('input[type="password"]:visible').first()
    const hasPassword = (await password.count()) > 0
    const root = hasPassword ? password : frame.locator('html')
    const user = (await root.evaluateHandle(findUsernameField, hasPassword)).asElement()
    if (user !== null && login.username !== '') {
      onOrigin()
      await user.evaluate((e, attribute) => e.setAttribute(attribute, ''), FILLED_ATTRIBUTE)
      await user.fill(login.username)
      filled.push('username')
    }
    if (hasPassword) {
      onOrigin()
      await password.evaluate((e, attribute) => e.setAttribute(attribute, ''), FILLED_ATTRIBUTE)
      await password.fill(login.password)
      filled.push('password')
    }
    return filled
  }

  screenshot(full: boolean): Promise<Buffer> {
    return this.page.screenshot({ fullPage: full, type: 'png' })
  }

  bringToFront(): Promise<void> {
    return this.page.bringToFront()
  }

  close(): Promise<void> {
    return this.page.close()
  }
}

/**
 * Runs in the page: the username field of a password field (the closest text-like input before it in its form or
 * container), or, on a username-only step, the first visible field that looks like an account name.
 */
function findUsernameField(root: Element, hasPassword: boolean): Element | null {
  const visible = (e: Element): boolean =>
    !!((e as HTMLElement).offsetWidth || (e as HTMLElement).offsetHeight || e.getClientRects().length)
  const textLike = (e: HTMLInputElement): boolean =>
    ['text', 'email', 'tel', ''].includes((e.type || '').toLowerCase()) && !e.disabled && !e.readOnly && visible(e)
  if (hasPassword) {
    const pw = root as HTMLInputElement
    let scope: ParentNode = pw.form ?? document
    if (pw.form === null) {
      let node: Element | null = pw
      for (let i = 0; node !== null && i < 6; i += 1, node = node.parentElement) {
        if (node.querySelectorAll('input').length > 1) {
          scope = node
          break
        }
      }
    }
    let user: Element | null = null
    for (const candidate of scope.querySelectorAll('input')) {
      if (candidate === pw || !textLike(candidate)) continue
      if (candidate.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING) user = candidate
    }
    return user
  }
  const selector =
    'input[autocomplete~=username],input[type=email],input[name*=user i],input[name*=email i],input[name*=login i],' +
    'input[id*=user i],input[id*=email i],input[id*=login i]'
  return [...document.querySelectorAll<HTMLInputElement>(selector)].find(textLike) ?? null
}

export class PlaywrightContext implements ContextDriver {
  readonly context: BrowserContext
  readonly #wrapped = new Map<Page, PlaywrightPage>()

  constructor(context: BrowserContext) {
    this.context = context
  }

  #wrap(page: Page): PlaywrightPage {
    let wrapped = this.#wrapped.get(page)
    if (wrapped === undefined) {
      wrapped = new PlaywrightPage(page)
      this.#wrapped.set(page, wrapped)
    }
    return wrapped
  }

  pages(): PageDriver[] {
    return this.context.pages().map((page) => this.#wrap(page))
  }

  async newPage(): Promise<PageDriver> {
    return this.#wrap(await this.context.newPage())
  }

  async storageState(): Promise<StorageState> {
    return (await this.context.storageState()) as StorageState
  }

  async cookieValues(): Promise<string[]> {
    return (await this.context.cookies()).map((cookie) => cookie.value)
  }

  async applyState(state: StorageState, origin: string): Promise<void> {
    if (state.cookies.length > 0) await this.context.addCookies(state.cookies)
    const items = state.origins.find((entry) => entry.origin === origin)?.localStorage ?? []
    if (items.length === 0) return
    // Seeds the origin's localStorage once per tab (the marker lives in sessionStorage), then the page owns it again.
    const marker = `__devrounds_seeded_${Date.now().toString(36)}`
    await this.context.addInitScript(
      ({ only, seed, key }) => {
        if (location.origin !== only) return
        try {
          if (sessionStorage.getItem(key) !== null) return
          for (const item of seed) localStorage.setItem(item.name, item.value)
          sessionStorage.setItem(key, '1')
        } catch {
          // Storage blocked on this page: the cookies still apply.
        }
      },
      { only: origin, seed: items, key: marker },
    )
  }

  async startTrace(): Promise<void> {
    await this.context.tracing.start({ screenshots: true, snapshots: true })
  }

  stopTrace(path: string): Promise<void> {
    return this.context.tracing.stop({ path })
  }

  close(): Promise<void> {
    return this.context.close()
  }
}

class PlaywrightBrowser implements BrowserDriver {
  readonly #browser: Browser

  constructor(browser: Browser) {
    this.#browser = browser
  }

  async newContext(): Promise<ContextDriver> {
    const context = await this.#browser.newContext({ viewport: VIEWPORT, acceptDownloads: false })
    return new PlaywrightContext(context)
  }

  close(): Promise<void> {
    return this.#browser.close()
  }

  onDisconnected(callback: () => void): void {
    this.#browser.on('disconnected', callback)
  }
}

/** Launches the pinned headless shell under `root`, verified first (DR560 for a missing or changed binary). */
export function launcherFor(root: string = browsersDir()): BrowserLauncher {
  return async () => {
    const executablePath = await verifiedBinary(root)
    const { chromium } = await import('playwright-core')
    const browser = await chromium.launch({ executablePath, headless: true })
    return new PlaywrightBrowser(browser)
  }
}
