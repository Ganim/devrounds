import type { Browser, BrowserContext, CDPSession, Page } from 'playwright-core'
import type { BrowserLogin } from '../../engines/browser/contract.ts'
import type { PageEvent, PageNode } from '../../engines/browser/devtools.ts'
import type {
  DrawerFrame,
  DrawerLauncher,
  DrawerPage,
  KeyInput,
  MouseInput,
} from '../../engines/browser/drawer-host.ts'
import type { DrawerViewport } from '../../engines/browser/drawer-protocol.ts'
import type { ScreencastSettings } from '../../engines/browser/drawer-stream.ts'
import { FILLED_ATTRIBUTE } from '../../engines/browser/snapshot.ts'
import { PlaywrightContext, PlaywrightPage } from './driver.ts'
import { browsersDir, verifiedBinary } from './install.ts'

// The drawer's browser on playwright-core (engines/browser/drawer-host.ts): the same verified headless shell as the
// pool, launched on its own for one person, with one context and one page. The picture is CDP's screencast of that
// page and the input goes in through CDP's Input domain, at the page's own CSS pixels (the viewer maps its pointer to
// them, web/src/features/integrations/browser/stage.ts). Like the pool's contexts, it never accepts downloads nor ignores
// certificate errors.

// The phone presets' user agents (cx-env 44fc265 remote-viewport.ts): the engine stays, only what a site sniffs changes.
const USER_AGENTS = {
  iphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  android:
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
} as const
// The widest still: a wide window at 3x would be a picture far bigger than any screen shows (cx-env MAX_WIDTH).
const MAX_STILL_WIDTH = 2880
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
  #identity = 'd:-'
  #onFrame: ((frame: DrawerFrame) => void) | null = null
  #devtools: { sink: (event: PageEvent) => void; cdp: CDPSession; overlay: boolean } | null = null

  constructor(browser: Browser, context: BrowserContext, page: Page, cdp: CDPSession) {
    this.#browser = browser
    this.#context = context
    this.#page = page
    this.#cdp = cdp
    cdp.on('Page.screencastFrame', (event) => {
      const width = event.metadata.deviceWidth ?? this.#viewport.width
      const height = event.metadata.deviceHeight ?? this.#viewport.height
      const ack = () => void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined)
      // Chrome sends the next frame only after this one is acknowledged: the hub's pump acks it when it goes out (or
      // is dropped), so a slow viewer slows Chrome down instead of making it encode frames for nothing.
      if (this.#onFrame === null) return ack()
      let released = false
      const release = () => {
        if (released) return
        released = true
        ack()
      }
      this.#onFrame({ image: Buffer.from(event.data, 'base64'), width, height, release })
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
      // The screencast stays in CSS px whatever the ratio (cx-env measured it); the ratio sharpens the still of a page
      // at rest, capped so a wide window at 3x does not become a picture no screen shows.
      deviceScaleFactor: Math.floor(Math.min(viewport.dpr ?? 1, Math.max(1, MAX_STILL_WIDTH / viewport.width)) * 4) / 4,
      mobile: viewport.mobile,
      screenWidth: viewport.width,
      screenHeight: viewport.height,
    })
    await this.#cdp.send('Emulation.setTouchEmulationEnabled', { enabled: viewport.mobile, maxTouchPoints: 5 })
    const userAgent = viewport.userAgent ?? null
    const identity = `${viewport.mobile ? 'm' : 'd'}:${userAgent ?? '-'}`
    if (identity === this.#identity) return
    this.#identity = identity
    // An empty user agent clears the override. Sites choose their layout at load, so a new identity reloads the page.
    await this.#cdp.send('Emulation.setUserAgentOverride', { userAgent: userAgent ? USER_AGENTS[userAgent] : '' })
    if (/^https?:/.test(this.#page.url())) await this.#page.reload({ waitUntil: 'commit' }).catch(() => undefined)
  }

  async startScreencast(onFrame: (frame: DrawerFrame) => void, settings: ScreencastSettings): Promise<void> {
    this.#onFrame = onFrame
    await this.#cdp.send('Page.stopScreencast').catch(() => undefined)
    await this.#cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: settings.quality,
      // maxHeight never binds for a window wider than tall; a tall phone window is bound by its width alone too.
      maxWidth: settings.maxWidth,
      maxHeight: Math.max(
        settings.maxWidth,
        Math.round((settings.maxWidth * this.#viewport.height) / this.#viewport.width),
      ),
      everyNthFrame: 1,
    })
  }

  async stopScreencast(): Promise<void> {
    this.#onFrame = null
    await this.#cdp.send('Page.stopScreencast').catch(() => undefined)
  }

  async still(format: 'png' | 'jpeg', quality?: number): Promise<Buffer | null> {
    const shot = await this.#cdp.send('Page.captureScreenshot', {
      format,
      ...(quality === undefined ? {} : { quality }),
      fromSurface: true,
      // scale 1: the emulated ratio already makes the capture that many times larger.
      clip: { x: 0, y: 0, width: this.#viewport.width, height: this.#viewport.height, scale: 1 },
    })
    return typeof shot.data === 'string' ? Buffer.from(shot.data, 'base64') : null
  }

  async devtools(sink: ((event: PageEvent) => void) | null): Promise<void> {
    if (sink === null) {
      const was = this.#devtools
      this.#devtools = null
      // Detaching drops the session's listeners and every domain it enabled, the page keeps running untouched.
      if (was) await was.cdp.detach().catch(() => undefined)
      return
    }
    if (this.#devtools) {
      this.#devtools.sink = sink
      return
    }
    // A session of its own, so DevTools going off leaves the screencast's session and its emulation as they were.
    const cdp = await this.#context.newCDPSession(this.#page)
    const state = { sink, cdp, overlay: false }
    this.#devtools = state
    const emit = (event: PageEvent) => {
      if (this.#devtools === state) state.sink(event)
    }
    const on = cdp.on.bind(cdp)
    // The page's console and network as DevTools read them, and what each event becomes (engines/browser/devtools.ts).
    on('Runtime.consoleAPICalled', (p) => emit({ k: 'console', level: p.type, args: p.args.slice(0, 8).map(describe) }))
    on('Runtime.exceptionThrown', (p) =>
      emit({
        k: 'exception',
        text: p.exceptionDetails.exception?.description ?? p.exceptionDetails.text,
        url: p.exceptionDetails.url ?? null,
        line: p.exceptionDetails.lineNumber,
      }),
    )
    on('Network.requestWillBeSent', (p) =>
      emit({
        k: 'request',
        id: p.requestId,
        method: p.request.method,
        url: p.request.url,
        type: p.type ?? 'Other',
        headers: p.request.headers,
      }),
    )
    on('Network.responseReceived', (p) =>
      emit({
        k: 'response',
        id: p.requestId,
        status: p.response.status,
        mime: p.response.mimeType,
        headers: p.response.headers,
      }),
    )
    on('Network.loadingFinished', (p) => emit({ k: 'finished', id: p.requestId, bytes: p.encodedDataLength }))
    on('Network.loadingFailed', (p) => emit({ k: 'failed', id: p.requestId, error: p.errorText }))
    // Bodies are never asked for; the tiny buffers keep Chrome from holding any for this session either. The *ExtraInfo
    // events, the only ones with the raw Cookie and Set-Cookie headers, are not listened to.
    await cdp.send('Network.enable', { maxTotalBufferSize: 100_000, maxResourceBufferSize: 50_000, maxPostDataSize: 0 })
    await cdp.send('Runtime.enable')
  }

  // DevTools' own session while it is on; the drawer's main one otherwise.
  get #dt(): CDPSession {
    return this.#devtools?.cdp ?? this.#cdp
  }

  async evaluate(expression: string): Promise<{ ok: boolean; text: string }> {
    try {
      const reply = await this.#dt.send('Runtime.evaluate', {
        expression,
        replMode: true,
        userGesture: true,
        awaitPromise: true,
        timeout: 5000,
      })
      if (reply.exceptionDetails) {
        const text = reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text
        return { ok: false, text: text.split('\n')[0] ?? text }
      }
      return { ok: true, text: describe(reply.result) }
    } catch (err) {
      return { ok: false, text: (err as Error)?.message ?? String(err) }
    }
  }

  async elements(max: number): Promise<PageNode[]> {
    const { root } = await this.#dt.send('DOM.getDocument', { depth: -1, pierce: false })
    const nodes: PageNode[] = []
    const walk = (node: DomNode, depth: number) => {
      if (nodes.length >= max) return
      const row = nodeRow(node, depth)
      if (row) nodes.push(row)
      for (const child of node.children ?? []) walk(child, row ? depth + 1 : depth)
    }
    walk(root, 0)
    return nodes
  }

  async highlight(node: number | null): Promise<void> {
    const state = this.#devtools
    if (state === null) return
    if (node === null) {
      if (state.overlay) await state.cdp.send('Overlay.hideHighlight').catch(() => undefined)
      return
    }
    if (!state.overlay) {
      await state.cdp.send('DOM.enable')
      await state.cdp.send('Overlay.enable')
      state.overlay = true
    }
    await state.cdp.send('Overlay.highlightNode', {
      backendNodeId: node,
      highlightConfig: {
        showInfo: true,
        contentColor: { r: 111, g: 168, b: 220, a: 0.66 },
        paddingColor: { r: 147, g: 196, b: 125, a: 0.55 },
        borderColor: { r: 255, g: 229, b: 153, a: 0.66 },
        marginColor: { r: 246, g: 178, b: 107, a: 0.66 },
      },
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

// The parts of CDP's Runtime.RemoteObject and DOM.Node read here (playwright-core does not export its Protocol types).
type RemoteObject = {
  type: string
  subtype?: string
  value?: unknown
  unserializableValue?: string
  description?: string
}
type DomNode = {
  nodeType: number
  nodeName: string
  localName: string
  nodeValue: string
  backendNodeId: number
  childNodeCount?: number
  children?: DomNode[]
  attributes?: string[]
}

/** One line for a value of the page: primitives as they are, objects by their description (no deep serialisation). */
function describe(object: RemoteObject): string {
  if (object.value !== undefined) {
    return typeof object.value === 'string' ? object.value : (JSON.stringify(object.value) ?? String(object.value))
  }
  return object.unserializableValue ?? object.description ?? object.subtype ?? object.type
}

// The DOM's node types the elements view shows; the document and fragments only hold them.
const ELEMENT = 1
const TEXT = 3
const COMMENT = 8
const DOCTYPE = 10

/** A row of the elements view for `node` (its backend id, which stays valid without the DOM domain), or none. */
function nodeRow(node: DomNode, depth: number): PageNode | null {
  const base = { id: node.backendNodeId, depth, attrs: [] as string[], text: null, children: node.childNodeCount ?? 0 }
  if (node.nodeType === ELEMENT) {
    return {
      ...base,
      kind: 'element',
      name: node.localName || node.nodeName.toLowerCase(),
      attrs: node.attributes ?? [],
    }
  }
  // Whitespace between tags is layout, not content.
  if (node.nodeType === TEXT)
    return node.nodeValue.trim() ? { ...base, kind: 'text', name: '', text: node.nodeValue } : null
  if (node.nodeType === COMMENT) return { ...base, kind: 'comment', name: '', text: node.nodeValue }
  if (node.nodeType === DOCTYPE) return { ...base, kind: 'doctype', name: node.nodeName }
  return null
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
