import type { Browser, BrowserContext, CDPSession, Page } from 'playwright-core'
import type { BrowserLogin } from '../../engines/browser/contract.ts'
import type {
  DrawerFrame,
  DrawerLauncher,
  DrawerPage,
  KeyInput,
  MouseInput,
} from '../../engines/browser/drawer-host.ts'
import type { DrawerViewport } from '../../engines/browser/drawer-protocol.ts'
import { FILLED_ATTRIBUTE } from '../../engines/browser/snapshot.ts'
import { PlaywrightContext, PlaywrightPage } from './driver.ts'
import { browsersDir, verifiedBinary } from './install.ts'

// The drawer's browser on playwright-core (engines/browser/drawer-host.ts): the same verified headless shell as the
// pool, launched on its own for one person, with one context and one page. The picture is CDP's screencast of that
// page and the input goes in through CDP's Input domain, at the page's own CSS pixels (the viewer maps its pointer to
// them, web/src/features/browser/stage.ts). Like the pool's contexts, it never accepts downloads nor ignores
// certificate errors.

const QUALITY = 70
// CDP's `modifiers` bits for a key event, and the Windows virtual key codes keys without text need to act (Enter
// submits a form only with its code).
const VIRTUAL_KEYS: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Escape: 27,
  ' ': 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
  Meta: 91,
}
const CTRL_OR_META = 2 | 4

const MOUSE_TYPES = { down: 'mousePressed', up: 'mouseReleased', move: 'mouseMoved', wheel: 'mouseWheel' } as const

class PlaywrightDrawerPage implements DrawerPage {
  readonly #browser: Browser
  readonly #context: BrowserContext
  readonly #page: Page
  readonly #cdp: CDPSession
  #viewport: DrawerViewport = { width: 1280, height: 800, mobile: false }
  #onFrame: ((frame: DrawerFrame) => void) | null = null

  constructor(browser: Browser, context: BrowserContext, page: Page, cdp: CDPSession) {
    this.#browser = browser
    this.#context = context
    this.#page = page
    this.#cdp = cdp
    cdp.on('Page.screencastFrame', (event) => {
      // Chrome sends the next frame only after this one is acknowledged; the hub's pump paces the viewer.
      void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined)
      const width = event.metadata.deviceWidth ?? this.#viewport.width
      const height = event.metadata.deviceHeight ?? this.#viewport.height
      this.#onFrame?.({ image: Buffer.from(event.data, 'base64'), width, height })
    })
    // A page that opens a window (target=_blank, window.open) shows it in the drawer's one page instead, as the viewer
    // can see only one; a popup that is not a web page is closed unseen.
    page.on('popup', (popup) => {
      void (async () => {
        await popup.waitForURL(/^https?:/, { timeout: 5000 }).catch(() => undefined)
        const url = popup.url()
        await popup.close().catch(() => undefined)
        if (/^https?:/.test(url)) await page.goto(url, { waitUntil: 'commit' }).catch(() => undefined)
      })()
    })
  }

  async goto(url: string): Promise<void> {
    await this.#page.goto(url, { waitUntil: 'commit' })
  }

  async back(): Promise<void> {
    await this.#page.goBack({ waitUntil: 'commit' })
  }

  async forward(): Promise<void> {
    await this.#page.goForward({ waitUntil: 'commit' })
  }

  async reload(): Promise<void> {
    await this.#page.reload({ waitUntil: 'commit' })
  }

  url(): string {
    return this.#page.url()
  }

  title(): Promise<string> {
    return this.#page.title()
  }

  async setViewport(viewport: DrawerViewport): Promise<void> {
    this.#viewport = viewport
    await this.#cdp.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      // One device pixel per CSS pixel: the picture is as wide as the page, which keeps it light on a phone's link.
      deviceScaleFactor: 1,
      mobile: viewport.mobile,
    })
    await this.#cdp.send('Emulation.setTouchEmulationEnabled', { enabled: viewport.mobile, maxTouchPoints: 5 })
    if (this.#onFrame) await this.#restart()
  }

  async startScreencast(onFrame: (frame: DrawerFrame) => void): Promise<void> {
    this.#onFrame = onFrame
    await this.#restart()
  }

  async stopScreencast(): Promise<void> {
    this.#onFrame = null
    await this.#cdp.send('Page.stopScreencast').catch(() => undefined)
  }

  async #restart(): Promise<void> {
    await this.#cdp.send('Page.stopScreencast').catch(() => undefined)
    await this.#cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: QUALITY,
      maxWidth: this.#viewport.width,
      maxHeight: this.#viewport.height,
      everyNthFrame: 1,
    })
  }

  async mouse(input: MouseInput): Promise<void> {
    const x = Math.min(Math.max(input.x, 0), this.#viewport.width - 1)
    const y = Math.min(Math.max(input.y, 0), this.#viewport.height - 1)
    await this.#cdp.send('Input.dispatchMouseEvent', {
      type: MOUSE_TYPES[input.kind],
      x,
      y,
      button: input.kind === 'move' || input.kind === 'wheel' ? 'none' : (input.button ?? 'left'),
      clickCount: input.clicks ?? (input.kind === 'down' || input.kind === 'up' ? 1 : 0),
      deltaX: input.dx ?? 0,
      deltaY: input.dy ?? 0,
      modifiers: input.modifiers ?? 0,
    })
  }

  async key(input: KeyInput): Promise<void> {
    const modifiers = input.modifiers ?? 0
    // A printable key types its character, unless Ctrl or Meta makes it a shortcut (Ctrl+A selects all).
    const text =
      input.kind === 'down' && (modifiers & CTRL_OR_META) === 0
        ? input.key.length === 1
          ? input.key
          : input.key === 'Enter'
            ? '\r'
            : undefined
        : undefined
    await this.#cdp.send('Input.dispatchKeyEvent', {
      type: input.kind === 'down' ? (text === undefined ? 'rawKeyDown' : 'keyDown') : 'keyUp',
      key: input.key,
      code: input.code,
      windowsVirtualKeyCode:
        VIRTUAL_KEYS[input.key] ?? (input.key.length === 1 ? input.key.toUpperCase().charCodeAt(0) : 0),
      modifiers,
      ...(text === undefined ? {} : { text, unmodifiedText: text }),
    })
  }

  async insertText(text: string): Promise<void> {
    await this.#cdp.send('Input.insertText', { text })
  }

  async applyLogin(login: BrowserLogin): Promise<string[]> {
    if ('state' in login) {
      await new PlaywrightContext(this.#context).applyState(login.state, login.origin)
      await this.#page.reload({ waitUntil: 'commit' })
      return ['session']
    }
    const filled = await new PlaywrightPage(this.#page).fillLogin(login.origin, login)
    // The fields stay masked whatever the page does with them (a "show password" button turns the input into text).
    // An inline style is not subject to the page's style-src, as a stylesheet would be.
    await this.#page
      .locator(`[${FILLED_ATTRIBUTE}]`)
      .evaluateAll((elements) => {
        for (const element of elements) {
          ;(element as HTMLElement).style.setProperty('-webkit-text-security', 'disc', 'important')
        }
      })
      .catch(() => undefined)
    return filled
  }

  onChange(listener: (loading: boolean) => void): void {
    this.#page.on('framenavigated', (frame) => {
      if (frame === this.#page.mainFrame()) listener(true)
    })
    this.#page.on('load', () => listener(false))
  }

  onClosed(listener: () => void): void {
    this.#browser.on('disconnected', listener)
  }

  async close(): Promise<void> {
    await this.#browser.close()
  }
}

/** Launches one drawer browser on the pinned headless shell under `root`, verified first (DR560 otherwise). */
export function drawerLauncherFor(root: string = browsersDir()): DrawerLauncher {
  return async (viewport) => {
    const executablePath = await verifiedBinary(root)
    const { chromium } = await import('playwright-core')
    const browser = await chromium.launch({ executablePath, headless: true })
    try {
      const context = await browser.newContext({ viewport: null, acceptDownloads: false })
      const page = await context.newPage()
      const cdp = await context.newCDPSession(page)
      await cdp.send('Page.enable')
      const drawer = new PlaywrightDrawerPage(browser, context, page, cdp)
      await drawer.setViewport(viewport)
      return drawer
    } catch (err) {
      await browser.close().catch(() => undefined)
      throw err
    }
  }
}
