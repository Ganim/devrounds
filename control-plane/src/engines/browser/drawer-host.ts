import { hostname } from 'node:os'
import { Value } from '@sinclair/typebox/value'
import { ERROR_CODES, type ErrorCode } from '../../errors/codes.ts'
import { DevRoundsError } from '../../errors/error.ts'
import { type Redactor, type Resolved, redactor } from '../../secrets/redact.ts'
import { BrowserLogin, originOf } from './contract.ts'
import {
  type ControlMessage,
  type DrawerViewport,
  drawerUrlProblem,
  encodeFrame,
  type HubMessage,
  sessionBytes,
  type ViewerMessage,
} from './drawer-protocol.ts'
import { withExact } from './engine.ts'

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
// Pictures (cx-env browser-screencast.ts, v2 framing): the page's screencast frames go out through a FramePump, at
// most PUMP_WINDOW unacknowledged; a newer frame replaces one still waiting, so a slow link shows the latest picture
// late instead of every picture later. The adaptive quality ladder, the lossless still and DevTools of cx-env are not
// carried over (P5-T22 report).

export const MAX_DRAWERS = 2
export const DRAWER_IDLE_MS = 10 * 60_000
const SWEEP_MS = 60_000
const PUMP_WINDOW = 2
// An unacknowledged frame older than this is taken as lost, so a dropped ack never stalls the picture.
const ACK_TIMEOUT_MS = 3_000
const MAX_REASON = 300
const MIN_REDACTED = 8

export type DrawerFrame = { image: Buffer; width: number; height: number }
export type MouseInput = Extract<ViewerMessage, { t: 'mouse' }>
export type KeyInput = Extract<ViewerMessage, { t: 'key' }>

/** One drawer browser with its one page, as a provider drives it (providers/playwright/drawer-driver.ts). */
export interface DrawerPage {
  goto(url: string): Promise<void>
  back(): Promise<void>
  forward(): Promise<void>
  reload(): Promise<void>
  url(): string
  title(): Promise<string>
  setViewport(viewport: DrawerViewport): Promise<void>
  startScreencast(onFrame: (frame: DrawerFrame) => void): Promise<void>
  stopScreencast(): Promise<void>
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

type Pending = { frame: DrawerFrame }

/** Paces pictures to what the viewer paints: PUMP_WINDOW in flight, the newest waiting one replacing an older one. */
export class FramePump {
  readonly #send: (seq: number, frame: DrawerFrame) => void
  readonly #now: () => number
  #seq = 0
  #inFlight: { seq: number; at: number }[] = []
  #pending: Pending | null = null

  constructor(send: (seq: number, frame: DrawerFrame) => void, now: () => number = Date.now) {
    this.#send = send
    this.#now = now
  }

  push(frame: DrawerFrame): void {
    const now = this.#now()
    this.#inFlight = this.#inFlight.filter((sent) => now - sent.at < ACK_TIMEOUT_MS)
    if (this.#inFlight.length < PUMP_WINDOW) this.#transmit(frame)
    else this.#pending = { frame }
  }

  /** The viewer painted `seq`, and so every frame before it. */
  ack(seq: number): void {
    this.#inFlight = this.#inFlight.filter((sent) => sent.seq > seq)
    const pending = this.#pending
    if (pending && this.#inFlight.length < PUMP_WINDOW) {
      this.#pending = null
      this.#transmit(pending.frame)
    }
  }

  #transmit(frame: DrawerFrame): void {
    this.#seq += 1
    this.#inFlight.push({ seq: this.#seq, at: this.#now() })
    this.#send(this.#seq, frame)
  }
}

type Drawer = {
  member: string
  page: Promise<DrawerPage>
  // The viewer's session, null while nobody watches.
  session: string | null
  pump: FramePump | null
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
}

export class DrawerHost {
  readonly #opts: Required<Omit<DrawerHostOptions, 'clock'>> & { clock: () => number }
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
    // Straight from the reader, never queued behind a slow navigation: an ack frees the next picture.
    if (message.t === 'ack') {
      drawer.pump?.ack(message.seq)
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
    message: Exclude<ControlMessage, { t: 'open' | 'close' | 'ack' }>,
  ): Promise<void> {
    switch (message.t) {
      case 'visibility':
        return message.visible ? this.#startPictures(drawer, page) : page.stopScreencast()
      case 'navigate':
        return page.goto(message.url)
      case 'back':
        return page.back()
      case 'forward':
        return page.forward()
      case 'reload':
        return page.reload()
      case 'viewport':
        return page.setViewport(message.viewport)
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
      pump: null,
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
    const prefix = sessionBytes(session)
    const pump = new FramePump((seq, frame) => {
      this.#send?.(Buffer.concat([prefix, encodeFrame(seq, frame.width, frame.height, frame.image)]))
    }, this.#opts.clock)
    drawer.pump = pump
    await page.startScreencast((frame) => {
      // A frame of a session that ended, or of an older pump, is dropped.
      if (drawer.session === session && drawer.pump === pump) pump.push(frame)
    })
  }

  #leave(drawer: Drawer): void {
    if (drawer.session === null) return
    drawer.session = null
    drawer.pump = null
    drawer.lastUse = this.#opts.clock()
    void drawer.page.then((page) => page.stopScreencast()).catch(() => undefined)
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
    drawer.pump = null
    const page = await drawer.page.catch(() => null)
    await page?.close().catch(() => undefined)
  }
}
