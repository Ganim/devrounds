import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Value } from '@sinclair/typebox/value'
import { ERROR_CODES, type ErrorCode } from '../../errors/codes.ts'
import { DevRoundsError, fail } from '../../errors/error.ts'
import { type Redactor, type Resolved, redactor } from '../../secrets/redact.ts'
import {
  type ActAction,
  type BrowserDriver,
  type BrowserLauncher,
  type BrowserLogin,
  type ContextDriver,
  findBrowserTool,
  originOf,
  type PageDriver,
  type StorageState,
  stateForOrigin,
} from './contract.ts'
import { DEFAULT_MAX_CHARS, formatSnapshot } from './snapshot.ts'

// The browser engine inside the machine's hub (P4 design §2.D 23-25): one browser per hub, started on the first call,
// and one context per run, made on the run's first call. The hub authorizes every call with the control plane before
// it reaches `call` and audits it afterwards (hub/server.ts); this module only drives the browser and keeps secrets out
// of what it answers.
//
// What P4-T09 (the shared pool) replaces here, and only here: `browserFor` (one browser per hub becomes one per
// machine, tenant and binary class, admitted by RAM, its processes counted from the hub run's Job), and the context
// lifetime (closed at run end instead of after CONTEXT_IDLE_MS). The tools, the login path and the redaction stay.
//
// Redaction: every answer and every error message goes through a redactor built from the values of the logins applied
// to the run's context and the current value of every cookie the context holds, so neither a cookie nor a password
// reaches the agent, whatever the page shows (a page that prints document.cookie, a "show password" toggle). It runs on
// each full string before anything is cut to length (an error's first line, a snapshot's clip), since a cut secret no
// longer matches. A login's username and password are redacted whatever their length; cookie and stored values only
// from MIN_REDACTED characters.
//
// Traces and logins never meet: a trace records screenshots and DOM snapshots, so a login applied while one records
// (a typed password, a seeded session) would land in the artifact. A login is refused while a trace records, and a
// trace is refused in a context that holds a login. A screenshot is refused there for the same reason.

export const MAX_CONTEXTS = 4
export const CONTEXT_IDLE_MS = 10 * 60_000
export const BROWSER_IDLE_MS = 10 * 60_000
const IDLE_CHECK_MS = 30_000
// Cookie and storage values shorter than this are left alone: redacting short strings mangles ordinary text, and a
// session token is longer. A login's own username and password are always redacted (RunContext.exact).
const MIN_REDACTED = 8
const LOGIN_MARKER = '[secret:login]'
const MAX_REASON = 300

/** What a browser call reaches the control plane through: the hub's two tokens, never a stored credential. */
export type BrowserLink = {
  // The granted login `name` for `url` (logins.ts); DevRoundsError when refused.
  login(name: string, url: string): Promise<BrowserLogin>
  // Stores a new browser_login secret from `state` (already cut to `origin`).
  saveLogin(input: { origin: string; name?: string; state: StorageState }): Promise<Record<string, unknown>>
  // Uploads `bytes` as a private artifact of the run (artifacts.ts); answers the artifact.
  putArtifact(kind: 'screenshot' | 'trace', name: string, bytes: Buffer): Promise<unknown>
}

/** Who a call is for, as the control plane answered when it authorized it. */
export type BrowserCaller = { run: string; tenant: string; link: BrowserLink }

type RunContext = {
  tenant: string
  context: ContextDriver
  active: PageDriver | null
  // Values of the logins applied to this context, redacted from every answer with their encoded forms.
  applied: Resolved[]
  // The usernames and passwords of those logins, redacted as written whatever their length.
  exact: string[]
  // A login was applied to this context: no trace may record in it from then on.
  loggedIn: boolean
  tracing: boolean
  lastUse: number
}

export type BrowserEngineOptions = {
  launch: BrowserLauncher
  // Where a trace is written before its upload (the hub's own directory); the file is removed right after.
  workDir: string
  // The provider's id, named in DR506.
  provider: string
  maxContexts?: number
  contextIdleMs?: number
  browserIdleMs?: number
  clock?: () => number
}

const knownCode = (code: unknown): code is ErrorCode =>
  typeof code === 'string' && (ERROR_CODES as readonly string[]).includes(code)

// Every string inside `value`, redacted whole. Strings, not the JSON text: a short value replaced in JSON text could
// break its syntax, and a string's raw form is what the redactor knows.
function redactValue<T>(value: T, redact: Redactor): T {
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') return redact(item)
    if (Array.isArray(item)) return item.map(walk)
    if (typeof item === 'object' && item !== null && !Buffer.isBuffer(item)) {
      return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, walk(inner)]))
    }
    return item
  }
  return walk(value) as T
}

const HTML_ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

// The ways a page or an error commonly prints a value it got: as written, percent-encoded (a URL), form-encoded (a
// posted form, spaces as `+`), JSON-escaped and HTML-escaped (both apostrophe entities).
function exactForms(value: string): string[] {
  const uri = encodeURIComponent(value)
  const html = value.replace(/[&<>"']/g, (char) => HTML_ENTITIES[char])
  return [
    value,
    uri,
    uri.replaceAll('%20', '+'),
    JSON.stringify(value).slice(1, -1),
    html,
    html.replaceAll('&#39;', '&#x27;'),
  ]
}

// `base`, then every form of each of `exact` (longest first) replaced, whatever its length: a login's own username and
// password. Over-redaction (a short username inside an ordinary word) is the accepted cost.
function withExact(base: Redactor, exact: readonly string[]): Redactor {
  const values = [...new Set(exact.flatMap(exactForms))]
    .filter((value) => value !== '')
    .sort((a, b) => b.length - a.length)
  if (values.length === 0) return base
  return (text) => {
    let out = base(text)
    for (const value of values) if (out.includes(value)) out = out.split(value).join(LOGIN_MARKER)
    return out
  }
}

export class BrowserEngine {
  readonly #opts: Required<Omit<BrowserEngineOptions, 'clock'>> & { clock: () => number }
  #browser: Promise<BrowserDriver> | null = null
  #lastUse = 0
  readonly #runs = new Map<string, RunContext>()
  // The tail of each run's call queue (call).
  readonly #queues = new Map<string, Promise<void>>()
  #timer: NodeJS.Timeout | null = null

  constructor(opts: BrowserEngineOptions) {
    this.#opts = {
      maxContexts: MAX_CONTEXTS,
      contextIdleMs: CONTEXT_IDLE_MS,
      browserIdleMs: BROWSER_IDLE_MS,
      clock: Date.now,
      ...opts,
    }
  }

  /** Whether `name` is a tool this engine serves. */
  has(name: string): boolean {
    return findBrowserTool(name) !== undefined
  }

  /** Runs with a live context, for the hub's health and P4-T09's pool report. */
  contexts(): { run: string; tenant: string; tabs: number }[] {
    return [...this.#runs].map(([run, entry]) => ({ run, tenant: entry.tenant, tabs: entry.context.pages().length }))
  }

  /**
   * Calls browser tool `name` for `caller`. Answers the tool's result, redacted; throws a DevRoundsError whose data is
   * redacted the same way: DR101 for arguments, DR506 for a browser failure, the control plane's code for a refused
   * login or upload, DR560 when the browser binary fails its check.
   *
   * A run's calls run one at a time, in arrival order: each tool checks the context's state (a trace recording, a
   * login applied) and changes it across awaits, so two concurrent calls of one run could both pass a check the other
   * is about to falsify. Calls of different runs still run side by side.
   */
  call(name: string, args: Record<string, unknown>, caller: BrowserCaller): Promise<unknown> {
    const previous = this.#queues.get(caller.run) ?? Promise.resolve()
    const current = previous.then(() => this.#callNow(name, args, caller))
    const settled = current.then(
      () => undefined,
      () => undefined,
    )
    this.#queues.set(caller.run, settled)
    void settled.then(() => {
      if (this.#queues.get(caller.run) === settled) this.#queues.delete(caller.run)
    })
    return current
  }

  async #callNow(name: string, args: Record<string, unknown>, caller: BrowserCaller): Promise<unknown> {
    const tool = findBrowserTool(name) ?? fail('DR201', { kind: 'hub tool', key: name })
    const wrong = Value.Errors(tool.input, args).First()
    if (wrong) fail('DR101', { path: `/args${wrong.path}`, reason: wrong.message })
    this.#lastUse = this.#opts.clock()
    this.#arm()
    const entry = this.#runs.get(caller.run)
    if (entry) entry.lastUse = this.#lastUse
    try {
      const result = await this.#dispatch(name, args, caller)
      return redactValue(result, await this.#redactor(caller.run))
    } catch (err) {
      const redact = await this.#redactor(caller.run).catch(() =>
        withExact(redactor(entry?.applied ?? []), entry?.exact ?? []),
      )
      if (err instanceof DevRoundsError) throw new DevRoundsError(err.code, redactValue(err.data, redact))
      // Redacted whole, then cut: a secret cut first would leave a prefix the redactor no longer matches.
      const message = redact((err as Error)?.message ?? String(err))
        .split('\n')[0]
        .slice(0, MAX_REASON)
      throw new DevRoundsError('DR506', { provider: this.#opts.provider, tool: name, reason: message })
    }
  }

  async #dispatch(name: string, args: Record<string, unknown>, caller: BrowserCaller): Promise<unknown> {
    switch (name) {
      case 'browser_open':
        return this.#open(caller, args as { url: string; login?: string; new_tab?: boolean })
      case 'browser_snapshot': {
        const page = this.#page(caller.run)
        const nodes = await page.collect()
        const max = (args.max_chars as number | undefined) ?? DEFAULT_MAX_CHARS
        const { text, omitted } = formatSnapshot(nodes, max, await this.#redactor(caller.run))
        return { url: page.url(), title: await page.title(), snapshot: text, omitted }
      }
      case 'browser_act': {
        const page = this.#page(caller.run)
        const { ref, action, value } = args as { ref: string; action: ActAction; value?: string }
        if ((action === 'fill' || action === 'press' || action === 'select') && value === undefined) {
          fail('DR101', { path: '/args/value', reason: `is required for ${action}` })
        }
        await page.act(ref, action, value)
        return { url: page.url(), title: await page.title() }
      }
      case 'browser_screenshot': {
        const page = this.#page(caller.run)
        // Refused, not masked, in a context that holds a login: a PNG cannot be redacted. Masking the filled inputs
        // would still leave a password the page copies elsewhere, or a cookie it prints, readable in the image.
        if (this.#runs.get(caller.run)?.loggedIn) {
          fail('DR101', {
            path: '/args',
            reason: "this run's browser holds a login a screenshot could show; use browser_snapshot, which is redacted",
          })
        }
        const bytes = await page.screenshot(args.full === true)
        const base = ((args.name as string | undefined) ?? 'screenshot').replace(/\.png$/i, '')
        return caller.link.putArtifact('screenshot', `${base}.png`, bytes)
      }
      case 'browser_tabs':
        return this.#tabs(caller.run, args as { action?: string; index?: number })
      case 'browser_trace':
        return this.#trace(caller, args as { action: 'start' | 'stop'; name?: string })
      case 'browser_save_login':
        return this.#saveLogin(caller, args as { origin: string; name?: string })
      default:
        return fail('DR201', { kind: 'hub tool', key: name })
    }
  }

  async #open(caller: BrowserCaller, args: { url: string; login?: string; new_tab?: boolean }): Promise<unknown> {
    const origin = originOf(args.url)
    if (origin === null) fail('DR101', { path: '/args/url', reason: 'must be an http or https URL' })
    // Asked before any browser starts: a refused login costs nothing on the machine.
    const login = args.login === undefined ? null : await caller.link.login(args.login, args.url)
    if (login !== null && login.origin !== origin) {
      fail('DR458', { name: args.login, reason: `it is for ${login.origin}, not ${origin}` })
    }
    if (login !== null && this.#runs.get(caller.run)?.tracing) {
      fail('DR458', {
        name: args.login,
        reason: 'a trace is recording in this browser and would keep the login; stop it with browser_trace first',
      })
    }
    const entry = await this.#contextFor(caller)
    let filled: string[] = []
    if (login !== null) entry.loggedIn = true
    if (login !== null && 'state' in login) {
      const state = stateForOrigin(login.state, origin)
      this.#remember(entry, args.login as string, [
        ...state.cookies.map((cookie) => cookie.value),
        ...state.origins.flatMap((o) => o.localStorage.map((item) => item.value)),
      ])
      await entry.context.applyState(state, origin)
    }
    if (login !== null && 'password' in login) {
      // Every length: the encoded forms through `applied`, the written and common escaped forms through `exact`.
      for (const value of [login.username, login.password]) {
        if (value !== '') entry.applied.push({ name: `login:${args.login}`, value })
      }
      entry.exact.push(login.username, login.password)
    }
    if (args.new_tab === true || entry.active === null) entry.active = await entry.context.newPage()
    const page = entry.active
    await page.goto(args.url)
    if (login !== null && 'password' in login) {
      filled = await page.fillLogin(origin, { username: login.username, password: login.password })
    }
    return {
      url: page.url(),
      title: await page.title(),
      ...(args.login === undefined
        ? {}
        : { login: { name: args.login, applied: 'state' in (login as BrowserLogin) ? 'session' : 'form', filled } }),
    }
  }

  #tabs(run: string, args: { action?: string; index?: number }): Promise<unknown> | unknown {
    const entry = this.#runs.get(run)
    const list = async () => {
      const pages = entry?.context.pages() ?? []
      return {
        tabs: await Promise.all(
          pages.map(async (page, index) => ({
            index,
            url: page.url(),
            title: await page.title(),
            active: page === entry?.active,
          })),
        ),
      }
    }
    const action = args.action ?? 'list'
    if (action === 'list') return list()
    if (!entry) return fail('DR101', { path: '/args/action', reason: 'needs a tab: call browser_open first' })
    return (async () => {
      if (action === 'new') {
        entry.active = await entry.context.newPage()
        return list()
      }
      const pages = entry.context.pages()
      const index = args.index ?? fail('DR101', { path: '/args/index', reason: `is required for ${action}` })
      const page = pages[index] ?? fail('DR101', { path: '/args/index', reason: `no tab ${index}; see browser_tabs` })
      if (action === 'select') {
        entry.active = page
        await page.bringToFront()
      } else {
        await page.close()
        if (entry.active === page) entry.active = entry.context.pages().at(-1) ?? null
      }
      return list()
    })()
  }

  async #trace(caller: BrowserCaller, args: { action: 'start' | 'stop'; name?: string }): Promise<unknown> {
    if (args.action === 'start') {
      const entry = await this.#contextFor(caller)
      if (entry.tracing) fail('DR101', { path: '/args/action', reason: 'a trace is already recording' })
      if (entry.loggedIn) {
        fail('DR101', {
          path: '/args/action',
          reason: "this run's browser holds a login a trace would record; trace only in a run that applies no login",
        })
      }
      // Set before the await, so nothing sees a context that records without the flag.
      entry.tracing = true
      try {
        await entry.context.startTrace()
      } catch (err) {
        entry.tracing = false
        throw err
      }
      return { tracing: true }
    }
    const entry = this.#runs.get(caller.run)
    if (!entry?.tracing) return fail('DR101', { path: '/args/action', reason: 'no trace is recording; start one' })
    entry.tracing = false
    // A trace holds the context's cookies: it lives on disk only between these lines, in the hub's own directory.
    await mkdir(this.#opts.workDir, { recursive: true, mode: 0o700 })
    const file = join(this.#opts.workDir, `trace-${randomBytes(12).toString('hex')}.zip`)
    try {
      await entry.context.stopTrace(file)
      const bytes = await readFile(file)
      const base = (args.name ?? 'trace').replace(/\.zip$/i, '')
      return await caller.link.putArtifact('trace', `${base}.zip`, bytes)
    } finally {
      await rm(file, { force: true })
    }
  }

  async #saveLogin(caller: BrowserCaller, args: { origin: string; name?: string }): Promise<unknown> {
    const origin = originOf(args.origin)
    if (origin === null || origin !== args.origin) {
      fail('DR101', { path: '/args/origin', reason: 'must be http(s)://host[:port] with nothing after it' })
    }
    const entry = this.#runs.get(caller.run)
    if (!entry) return fail('DR101', { path: '/args/origin', reason: 'this run has no browser context yet' })
    const state = stateForOrigin(await entry.context.storageState(), origin)
    if (state.cookies.length === 0 && state.origins.length === 0) {
      fail('DR101', { path: '/args/origin', reason: `the context holds no cookie or storage of ${origin}` })
    }
    const saved = await caller.link.saveLogin({ origin, ...(args.name ? { name: args.name } : {}), state })
    return { ...saved, cookies: state.cookies.length, storage: state.origins.length }
  }

  #remember(entry: RunContext, name: string, values: string[]): void {
    for (const value of values) if (value.length >= MIN_REDACTED) entry.applied.push({ name: `login:${name}`, value })
  }

  async #redactor(run: string): Promise<Redactor> {
    const entry = this.#runs.get(run)
    if (!entry) return redactor([])
    const cookies = (await entry.context.cookieValues().catch(() => []))
      .filter((value) => value.length >= MIN_REDACTED)
      .map((value) => ({ name: 'cookie', value }))
    return withExact(redactor([...entry.applied, ...cookies]), entry.exact)
  }

  #page(run: string): PageDriver {
    const page = this.#runs.get(run)?.active
    return page ?? fail('DR101', { path: '/args', reason: 'this run has no open tab: call browser_open first' })
  }

  async #contextFor(caller: BrowserCaller): Promise<RunContext> {
    const known = this.#runs.get(caller.run)
    if (known) {
      known.lastUse = this.#opts.clock()
      return known
    }
    if (this.#runs.size >= this.#opts.maxContexts) {
      fail('DR506', {
        provider: this.#opts.provider,
        tool: 'browser_open',
        reason: `this machine's browser already serves ${this.#opts.maxContexts} runs; retry when one ends`,
      })
    }
    const browser = await this.#browserFor()
    const context = await browser.newContext()
    const entry: RunContext = {
      tenant: caller.tenant,
      context,
      active: null,
      applied: [],
      exact: [],
      loggedIn: false,
      tracing: false,
      lastUse: this.#opts.clock(),
    }
    this.#runs.set(caller.run, entry)
    return entry
  }

  // One browser per hub until P4-T09's pool: started on demand, dropped when it disconnects.
  #browserFor(): Promise<BrowserDriver> {
    if (this.#browser === null) {
      const started = this.#opts.launch().then((driver) => {
        driver.onDisconnected(() => {
          if (this.#browser === started) this.#browser = null
          this.#runs.clear()
        })
        return driver
      })
      // A failed start (a binary refused, DR560) is tried again by the next call.
      started.catch(() => {
        if (this.#browser === started) this.#browser = null
      })
      this.#browser = started
    }
    return this.#browser
  }

  #arm(): void {
    if (this.#timer !== null) return
    this.#timer = setInterval(() => void this.sweep(), IDLE_CHECK_MS)
    this.#timer.unref()
  }

  /** Closes contexts idle past CONTEXT_IDLE_MS, then the browser once it has none and is idle too. */
  async sweep(): Promise<void> {
    const now = this.#opts.clock()
    for (const [run, entry] of this.#runs) {
      if (now - entry.lastUse >= this.#opts.contextIdleMs) {
        this.#runs.delete(run)
        await entry.context.close().catch(() => undefined)
      }
    }
    if (this.#runs.size === 0 && this.#browser !== null && now - this.#lastUse >= this.#opts.browserIdleMs) {
      await this.close()
    }
  }

  /** Closes every context and the browser (the hub stopping). */
  async close(): Promise<void> {
    if (this.#timer !== null) clearInterval(this.#timer)
    this.#timer = null
    const browser = this.#browser
    this.#browser = null
    this.#runs.clear()
    if (browser) await (await browser.catch(() => null))?.close().catch(() => undefined)
  }
}

/** A control-plane failure as the error the engine throws: the code and data the control plane answered. */
export function failureError(failure: { code: string; data: Record<string, unknown> }): DevRoundsError {
  return knownCode(failure.code)
    ? new DevRoundsError(failure.code, failure.data)
    : new DevRoundsError('DR501', { reason: 'the control plane answered an unknown error code' })
}
