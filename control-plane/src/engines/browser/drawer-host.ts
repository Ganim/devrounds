import { hostname } from 'node:os'
import { Value } from '@sinclair/typebox/value'
import { ERROR_CODES, type ErrorCode } from '../../errors/codes.ts'
import { DevRoundsError } from '../../errors/error.ts'
import { type Redactor, type Resolved, redactor } from '../../secrets/redact.ts'
import { BrowserLogin, originOf } from './contract.ts'
import { DevTools, MAX_NODES, type PageEvent, type PageNode } from './devtools.ts'
import {
  type ControlMessage,
  type DrawerViewport,
  drawerUrlProblem,
  encodeFrame,
  type HubMessage,
  sessionBytes,
  type ViewerMessage,
} from './drawer-protocol.ts'
import { DrawerStream, type ScreencastFrame, type StreamPage, type StreamRuntime } from './drawer-stream.ts'
import { withExact } from './engine.ts'
import type { StreamMode } from './stream-tuning.ts'

// The browser drawer inside the machine's hub (P5-T22; P4 design §2.D 25): a person's own browser, streamed to their
// web view through the control plane (drawer.ts) and driven from it.
//
// Apart from the agents' pool (engine.ts): one browser per member, launched for the drawer only, never handed to a
// run, never counted in the pool's contexts. It still runs as a child of the hub, so it lives in the hub run's Job and
// the pool's admission sees its memory in the Job's private bytes (pool.ts): a person browsing leaves less room for
// agents, never more. At most MAX_DRAWERS people at once.
//
// No profile on disk (P4 design §2.D 24, no plain-text storage state): the browser keeps its cookies in memory while
// the hub runs and for DRAWER_IDLE_MS after its viewer left, so closing and reopening the drawer finds the page as it
// was; a site login that should outlive that is a vault `browser_login` granted to the person, applied from the
// drawer (`login`). Its values reach the browser only: the viewer is told which fields were filled, and the page's
// address and title are redacted of them.
//
// Pictures (P5-T39, drawer-stream.ts, from cx-env browser-screencast.ts): the page's screencast goes out through a
// FramePump whose window follows the link's round trip; a newer picture replaces one still waiting, so a slow link
// shows the latest picture late instead of every picture later. Once a second the measured bytes and round trip move
// the quality ladder, inside the mode the viewer chose; a page at rest gets one lossless still.
//
// DevTools (P5-T39, devtools.ts): off until the viewer switches them on; then the page's console, its requests and, on
// request, its element tree reach the viewer, redacted of the logins applied here. Running an expression in the page is
// refused once a login was applied (DR366): the page holds that login's value, and the viewer must never read it.

export const MAX_DRAWERS = 2
export const DRAWER_IDLE_MS = 10 * 60_000
const SWEEP_MS = 60_000
const MAX_REASON = 300
const MIN_REDACTED = 8

export type DrawerFrame = ScreencastFrame
export type MouseInput = Extract<ViewerMessage, { t: 'mouse' }>
export type KeyInput = Extract<ViewerMessage, { t: 'key' }>

/** One drawer browser with its one page, as a provider drives it (providers/playwright/drawer-driver.ts). */
export interface DrawerPage extends StreamPage {
  goto(url: string): Promise<void>
  back(): Promise<void>
  forward(): Promise<void>
  reload(): Promise<void>
  url(): string
  title(): Promise<string>
  setViewport(viewport: DrawerViewport): Promise<void>
  /** Starts (a sink) or stops (null) reading the page's console and network; nothing is read while stopped. */
  devtools(sink: ((event: PageEvent) => void) | null): Promise<void>
  /** Runs one expression in the page: its result or its exception, as one line of text, not yet redacted. */
  evaluate(expression: string): Promise<{ ok: boolean; text: string }>
  /** The page's element tree, depth first, at most `max` nodes. */
  elements(max: number): Promise<PageNode[]>
  /** Outlines element `node` of the last tree in the picture; null clears the outline. */
  highlight(node: number | null): Promise<void>
  mouse(input: MouseInput): Promise<void>
  key(input: KeyInput): Promise<void>
  insertText(text: string): Promise<void>
  /** Fills a password login into the page shown, or seeds a session login and reloads; answers the filled fields. */
  applyLogin(login: BrowserLogin): Promise<string[]>
  /** The page started (`true`) or finished (`false`) loading a document. */
  onChange(listener: (loading: boolean) => void): void
  /** The browser went away on its own (a crash). */
  onClosed(listener: () => void): void
  close(): Promise<void>
}

export type DrawerLauncher = (viewport: DrawerViewport) => Promise<DrawerPage>

type Drawer = {
  member: string
  page: Promise<DrawerPage>
  // The viewer's session, null while nobody watches.
  session: string | null
  stream: DrawerStream | null
  // The window and the quality mode the viewer asked for, kept for the next stream.
  viewport: DrawerViewport
  mode: StreamMode
  // The viewer's DevTools while switched on.
  devtools: DevTools | null
  visible: boolean
  // Values of the logins applied in this browser: kept out of every address and title sent to the viewer.
  applied: Resolved[]
  exact: string[]
  lastUse: number
  // One operation at a time per browser, in arrival order, so a login never interleaves with a navigation.
  queue: Promise<void>
}

const knownCode = (code: unknown): code is ErrorCode =>
  typeof code === 'string' && (ERROR_CODES as readonly string[]).includes(code)

export type DrawerHostOptions = {
  launch: DrawerLauncher
  // The provider's id, named in DR506.
  provider: string
  maxDrawers?: number
  idleMs?: number
  clock?: () => number
  // The streams' timers, for a test that drives the ladder by hand.
  streamRuntime?: Partial<StreamRuntime>
}

export class DrawerHost {
  readonly #opts: Required<Omit<DrawerHostOptions, 'clock' | 'streamRuntime'>> &
    Pick<DrawerHostOptions, 'streamRuntime'> & { clock: () => number }
  #send: ((data: string | Buffer) => void) | null = null
  readonly #members = new Map<string, Drawer>()
  readonly #sweeper: NodeJS.Timeout

  constructor(opts: DrawerHostOptions) {
    this.#opts = {
      maxDrawers: MAX_DRAWERS,
      idleMs: DRAWER_IDLE_MS,
      clock: Date.now,
      ...opts,
    }
    this.#sweeper = setInterval(() => void this.sweep(), SWEEP_MS)
    this.#sweeper.unref()
  }

  /** The control plane's socket is open; everything the host says goes through `send`. */
  attach(send: (data: string | Buffer) => void): void {
    this.#send = send
  }

  /** The socket closed: every session ends there, so pictures stop; the browsers stay for their people's next visit. */
  detach(): void {
    this.#send = null
    for (const drawer of this.#members.values()) this.#leave(drawer)
  }

  /** A message from the control plane (drawer-protocol.ts ControlMessage). */
  message(data: Buffer, binary: boolean): void {
    if (binary) return
    let message: ControlMessage
    try {
      message = JSON.parse(data.toString('utf8')) as ControlMessage
    } catch {
      return
    }
    if (typeof message?.s !== 'string') return
    if (message.t === 'open') {
      this.#open(message)
      return
    }
    const drawer = this.#bySession(message.s)
    if (!drawer) return
    drawer.lastUse = this.#opts.clock()
    if (message.t === 'close') {
      this.#leave(drawer)
      return
    }
    // Straight from the reader, never queued behind a slow navigation: an ack frees the next picture, and a quality
    // choice applies to the pictures already on their way.
    if (message.t === 'ack') {
      drawer.stream?.ack(message.seq)
      return
    }
    if (message.t === 'tune') {
      drawer.mode = message.mode
      drawer.stream?.setMode(message.mode)
      return
    }
    if (message.t === 'navigate') {
      const problem = drawerUrlProblem(message.url)
      if (problem !== null) {
        this.#error(drawer, 'DR101', { path: '/url', reason: problem })
        return
      }
    }
    if (message.t === 'visibility') drawer.visible = message.visible
    this.#run(drawer, (page) => this.#apply(drawer, page, message))
  }

  #apply(
    drawer: Drawer,
    page: DrawerPage,
    message: Exclude<ControlMessage, { t: 'open' | 'close' | 'ack' | 'tune' }>,
  ): Promise<void> {
    switch (message.t) {
      case 'visibility':
        return message.visible ? this.#startPictures(drawer, page) : this.#stopPictures(drawer)
      case 'devtools':
        return this.#devtools(drawer, page, message.on)
      case 'dt_eval':
        return this.#evaluate(drawer, page, message.expression)
      case 'dt_elements':
        return this.#elements(drawer, page)
      case 'dt_highlight':
        return page.highlight(message.node)
      case 'navigate':
        return page.goto(message.url)
      case 'back':
        return page.back()
      case 'forward':
        return page.forward()
      case 'reload':
        return page.reload()
      case 'viewport':
        drawer.viewport = message.viewport
        return page.setViewport(message.viewport).then(() => drawer.stream?.setViewport(message.viewport))
      case 'mouse':
        return page.mouse(message)
      case 'key':
        return page.key(message)
      case 'text':
        return page.insertText(message.text)
      case 'login':
        return this.#login(drawer, page, message.name, message.login)
    }
  }

  /** Closes the browsers nobody watched for idleMs. */
  async sweep(): Promise<void> {
    const now = this.#opts.clock()
    for (const drawer of [...this.#members.values()]) {
      if (drawer.session === null && now - drawer.lastUse >= this.#opts.idleMs) await this.#dispose(drawer)
    }
  }

  /** The drawers as the hub holds them: who has a browser, and whether someone watches it. */
  drawers(): { member: string; watched: boolean }[] {
    return [...this.#members.values()].map((d) => ({ member: d.member, watched: d.session !== null }))
  }

  async close(): Promise<void> {
    clearInterval(this.#sweeper)
    await Promise.all([...this.#members.values()].map((drawer) => this.#dispose(drawer)))
  }

  #open(message: Extract<ControlMessage, { t: 'open' }>): void {
    let drawer = this.#members.get(message.member)
    if (drawer?.session) {
      // The same person in a second tab: the newer tab takes the browser over, the older one is told so.
      this.#say({ t: 'closed', s: drawer.session, code: null })
      this.#leave(drawer)
    }
    if (!drawer) {
      if (this.#members.size >= this.#opts.maxDrawers) {
        const reason = `${this.#members.size} people have a drawer browser open on this machine`
        // Not thrown: the refusal travels to the viewer as a message, then the session closes with its code.
        const refused = new DevRoundsError('DR359', { machine: hostname(), reason })
        this.#say({ t: 'error', s: message.s, code: refused.code, data: refused.data })
        this.#say({ t: 'closed', s: message.s, code: refused.code })
        return
      }
      drawer = this.#launch(message.member, message.viewport)
    }
    drawer.session = message.s
    drawer.viewport = message.viewport
    drawer.visible = true
    drawer.lastUse = this.#opts.clock()
    const url = message.url
    this.#run(drawer, async (page) => {
      await page.setViewport(message.viewport)
      if (url !== null && drawerUrlProblem(url) === null) await page.goto(url)
      await this.#startPictures(drawer, page)
      await this.#state(drawer, page, false)
    })
  }

  #launch(member: string, viewport: DrawerViewport): Drawer {
    const page = this.#opts.launch(viewport)
    const drawer: Drawer = {
      member,
      page,
      session: null,
      stream: null,
      viewport,
      mode: 'auto',
      devtools: null,
      visible: true,
      applied: [],
      exact: [],
      lastUse: this.#opts.clock(),
      queue: Promise.resolve(),
    }
    this.#members.set(member, drawer)
    page.then(
      (opened) => {
        opened.onChange((loading) => void this.#state(drawer, opened, loading))
        opened.onClosed(() => {
          if (this.#members.get(member) !== drawer) return
          this.#members.delete(member)
          if (drawer.session) this.#say({ t: 'closed', s: drawer.session, code: 'DR506' })
        })
      },
      // A launch that failed (DR560 for a changed binary) frees the slot; #run reports it to the viewer.
      () => {
        if (this.#members.get(member) === drawer) this.#members.delete(member)
      },
    )
    return drawer
  }

  #bySession(session: string): Drawer | undefined {
    for (const drawer of this.#members.values()) if (drawer.session === session) return drawer
    return undefined
  }

  async #startPictures(drawer: Drawer, page: DrawerPage): Promise<void> {
    const session = drawer.session
    if (session === null || !drawer.visible) return
    await this.#stopPictures(drawer)
    if (drawer.session !== session) return
    const prefix = sessionBytes(session)
    const stream: DrawerStream = new DrawerStream({
      page,
      viewport: drawer.viewport,
      mode: drawer.mode,
      // A picture of a session that ended, or of an older stream, is dropped.
      send: (seq, width, height, image, format) => {
        if (drawer.session === session && drawer.stream === stream) {
          this.#send?.(Buffer.concat([prefix, encodeFrame(seq, width, height, image, format)]))
        }
      },
      stats: (stats) => {
        if (drawer.session === session && drawer.stream === stream) this.#say({ ...stats, s: session })
      },
      runtime: this.#opts.streamRuntime,
    })
    drawer.stream = stream
    await stream.start()
  }

  async #stopPictures(drawer: Drawer): Promise<void> {
    const stream = drawer.stream
    drawer.stream = null
    await stream?.dispose()
  }

  #leave(drawer: Drawer): void {
    if (drawer.session === null) return
    drawer.session = null
    drawer.lastUse = this.#opts.clock()
    const stream = drawer.stream
    drawer.stream = null
    // Nobody watches: no pictures and nothing read from the page, until the next viewer asks again.
    const devtools = drawer.devtools !== null
    drawer.devtools = null
    void drawer.page
      .then(async (page) => {
        await stream?.dispose()
        if (devtools) await page.devtools(null)
      })
      .catch(() => undefined)
  }

  // DevTools on: the page's console and network reach the viewer, redacted; off: nothing is read from the page.
  async #devtools(drawer: Drawer, page: DrawerPage, on: boolean): Promise<void> {
    const session = drawer.session
    if (session === null) return
    if (on && drawer.devtools === null) {
      const devtools = new DevTools({
        send: (m) => {
          if (drawer.session === session && drawer.devtools === devtools) this.#say({ ...m, s: session })
        },
        // Read at each string: a login applied after DevTools went on is hidden too.
        redact: (text) => this.#redactor(drawer)(text),
      })
      drawer.devtools = devtools
      await page.devtools((event) => devtools.event(event))
    } else if (!on && drawer.devtools !== null) {
      drawer.devtools = null
      await page.devtools(null)
    }
    if (drawer.session === session) this.#say({ t: 'dt', s: session, k: 'state', on: drawer.devtools !== null })
  }

  async #evaluate(drawer: Drawer, page: DrawerPage, expression: string): Promise<void> {
    const devtools = drawer.devtools
    if (devtools === null) return
    if (drawer.applied.length > 0 || drawer.exact.length > 0) {
      return this.#error(drawer, 'DR366', {
        reason: 'a login was applied to this browser, and the page holds its value',
      })
    }
    const result = await page.evaluate(expression)
    if (drawer.session && drawer.devtools === devtools) {
      this.#say({ t: 'dt', s: drawer.session, k: 'eval', ok: result.ok, text: devtools.text(result.text) })
    }
  }

  async #elements(drawer: Drawer, page: DrawerPage): Promise<void> {
    const devtools = drawer.devtools
    if (devtools === null) return
    const nodes = await page.elements(MAX_NODES + 1)
    if (drawer.session && drawer.devtools === devtools) this.#say({ ...devtools.elements(nodes), s: drawer.session })
  }

  async #login(drawer: Drawer, page: DrawerPage, name: string, value: unknown): Promise<void> {
    if (!Value.Check(BrowserLogin, value)) return this.#error(drawer, 'DR458', { name, reason: 'its value is invalid' })
    const login = value
    // The control plane checked the page it last saw; the page may have moved on since.
    const origin = originOf(page.url())
    if (origin !== login.origin) {
      return this.#error(drawer, 'DR458', { name, reason: `it is for ${login.origin}, and the page left that site` })
    }
    if ('state' in login) {
      const values = [
        ...login.state.cookies.map((cookie) => cookie.value),
        ...login.state.origins.flatMap((entry) => entry.localStorage.map((item) => item.value)),
      ]
      drawer.applied.push(...values.filter((v) => v.length >= MIN_REDACTED).map((v) => ({ name: 'login', value: v })))
    } else {
      drawer.applied.push({ name: 'login', value: login.password })
      drawer.exact.push(login.username, login.password)
    }
    const filled = await page.applyLogin(login)
    if (drawer.session) this.#say({ t: 'login', s: drawer.session, name, filled })
    await this.#state(drawer, page, false)
  }

  #redactor(drawer: Drawer): Redactor {
    return withExact(redactor(drawer.applied), drawer.exact)
  }

  async #state(drawer: Drawer, page: DrawerPage, loading: boolean): Promise<void> {
    const session = drawer.session
    if (session === null) return
    const redact = this.#redactor(drawer)
    const title = await page.title().catch(() => '')
    if (drawer.session !== session) return
    this.#say({
      t: 'state',
      s: session,
      url: redact(page.url()).slice(0, 16_384),
      title: redact(title).slice(0, 300),
      loading,
    })
  }

  // Runs `fn` on the drawer's page after everything queued before it; a failure goes to the viewer, redacted.
  #run(drawer: Drawer, fn: (page: DrawerPage) => Promise<void>): void {
    drawer.queue = drawer.queue
      .then(() => drawer.page)
      .then(fn)
      .catch((err: unknown) => {
        const code = (err as { code?: unknown })?.code
        if (knownCode(code)) return this.#error(drawer, code, (err as { data?: Record<string, unknown> }).data ?? {})
        const reason = this.#redactor(drawer)((err as Error)?.message ?? String(err))
          .split('\n')[0]
          .slice(0, MAX_REASON)
        this.#error(drawer, 'DR506', { provider: this.#opts.provider, tool: 'browser_drawer', reason })
      })
  }

  #error(drawer: Drawer, code: ErrorCode, data: Record<string, unknown>): void {
    if (drawer.session) this.#say({ t: 'error', s: drawer.session, code, data })
  }

  #say(message: HubMessage): void {
    this.#send?.(JSON.stringify(message))
  }

  async #dispose(drawer: Drawer): Promise<void> {
    if (this.#members.get(drawer.member) === drawer) this.#members.delete(drawer.member)
    drawer.session = null
    drawer.devtools = null
    await this.#stopPictures(drawer).catch(() => undefined)
    const page = await drawer.page.catch(() => null)
    await page?.close().catch(() => undefined)
  }
}
