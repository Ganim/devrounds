import { type Static, type TObject, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import type { ToolRisk } from '../../db/schema.ts'
import type { ProviderManifest } from '../manifest.ts'
import type { SnapshotNode } from './snapshot.ts'

// The browser engine's contract (P4 design §2.D 23-25). A run's agent drives one browser context of its own through
// the machine's hub: the tools below are machine tools (engines/hub/contract.ts MACHINE_FAMILIES `browser`), served
// by the hub process (hub/server.ts) after the control plane authorized the call (engines/hub/machine.ts), and audited
// there afterwards. The hub process holds the provider (engine.ts drives a BrowserDriver from providers/<id>/), so the
// browser runs on the machine; the control plane holds the policy, the vault and the artifacts.
//
// Site logins are vault secrets of kind `browser_login` (BrowserLogin below). The hub asks the control plane for one
// at `browser_open {login}`; the control plane hands it over only when a human granted it to the run's job type or
// member and it belongs to the origin being opened (logins.ts), and the hub applies it into the run's context in
// memory, never to a file. No tool answer, error or audit row carries a cookie or a password: the snapshot masks
// password fields and engine.ts redacts every applied value and every cookie of the context from what it answers.

export const BROWSER_ENGINE = 'browser'
export const BROWSER_CONTRACT = 1

/** A cookie as a browser context's storage state holds it. */
export const StorageCookie = Type.Object({
  name: Type.String({ maxLength: 4096 }),
  value: Type.String({ maxLength: 8192 }),
  domain: Type.String({ minLength: 1, maxLength: 253 }),
  path: Type.String({ maxLength: 1024 }),
  expires: Type.Number(),
  httpOnly: Type.Boolean(),
  secure: Type.Boolean(),
  sameSite: Type.Union([Type.Literal('Strict'), Type.Literal('Lax'), Type.Literal('None')]),
})
export type StorageCookie = Static<typeof StorageCookie>

/** Cookies and localStorage of a context, the portable form of a login (a profile directory is not portable). */
export const StorageState = Type.Object({
  cookies: Type.Array(StorageCookie, { maxItems: 500 }),
  origins: Type.Array(
    Type.Object({
      origin: Type.String({ maxLength: 300 }),
      localStorage: Type.Array(
        Type.Object({ name: Type.String({ maxLength: 4096 }), value: Type.String({ maxLength: 65536 }) }),
        { maxItems: 500 },
      ),
    }),
    { maxItems: 20 },
  ),
})
export type StorageState = Static<typeof StorageState>

/**
 * The value of a `browser_login` secret, as JSON: the storage state of one origin (what `browser_save_login` stores),
 * or a username and password a human set (`devrounds secret set <name> --kind browser_login`), which the hub types
 * into that origin's login form.
 */
export const BrowserLogin = Type.Union([
  Type.Object(
    { origin: Type.String({ minLength: 1, maxLength: 300 }), state: StorageState },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      origin: Type.String({ minLength: 1, maxLength: 300 }),
      username: Type.String({ maxLength: 500 }),
      password: Type.String({ minLength: 1, maxLength: 1000 }),
    },
    { additionalProperties: false },
  ),
])
export type BrowserLogin = Static<typeof BrowserLogin>

/** `http(s)://host[:port]` of `url` as URL.origin writes it, or null for anything else (file:, data:, a bad URL). */
export function originOf(url: string): string | null {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null
  } catch {
    return null
  }
}

/**
 * Why `text` is not a browser login value, or null. Never quotes the value: a reason names the field only, since
 * the text is a credential.
 */
export function browserLoginProblem(text: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return 'a browser login is JSON: {"origin","username","password"} or {"origin","state"}'
  }
  const wrong = Value.Errors(BrowserLogin, parsed).First()
  if (wrong)
    return `a browser login is {"origin","username","password"} or {"origin","state"}; ${wrong.path || '/'} is wrong`
  const origin = (parsed as BrowserLogin).origin
  if (originOf(origin) !== origin) return 'its origin must be http(s)://host[:port] with nothing after it'
  return null
}

// Whether a cookie set for `domain` is sent to `hostname` (RFC 6265 domain match, leading dot ignored).
function cookieApplies(domain: string, hostname: string): boolean {
  const bare = domain.replace(/^\./, '').toLowerCase()
  return hostname === bare || hostname.endsWith(`.${bare}`)
}

/** `state` cut to what `origin` uses: its cookies and its own localStorage, nothing of another site. */
export function stateForOrigin(state: StorageState, origin: string): StorageState {
  const hostname = new URL(origin).hostname.toLowerCase()
  return {
    cookies: state.cookies.filter((cookie) => cookieApplies(cookie.domain, hostname)),
    origins: state.origins.filter((entry) => entry.origin === origin),
  }
}

// The tools. Names are `browser_<verb>`; the risk decides which job types may call each (policy/hub.ts). A click or a
// typed value acts on a site, possibly as the login a human granted, so it is write-internal; the human's grant of
// that login to the job type is the consent to act as it. Screenshots and traces become private artifacts (the
// storage engine), so they are write-internal too, and need the job type's `artifact` family as well.

const Ref = Type.String({ pattern: '^e[0-9]{1,5}$', description: 'An element ref (e12) from browser_snapshot.' })

export const ACT_ACTIONS = ['click', 'fill', 'press', 'select', 'check', 'uncheck', 'hover'] as const
export type ActAction = (typeof ACT_ACTIONS)[number]

export const TAB_ACTIONS = ['list', 'new', 'select', 'close'] as const

export type BrowserToolDefinition = { name: string; risk: ToolRisk; description: string; input: TObject }

export const BROWSER_TOOLS: readonly BrowserToolDefinition[] = [
  {
    name: 'browser_open',
    risk: 'read',
    description:
      "Opens an http(s) URL in this run's own headless browser context (made on first use) and returns the page's " +
      'URL and title. `login` names a browser login a human granted to this run (a vault secret of kind ' +
      'browser_login): its cookies, or its username and password typed into the login form, are applied for that ' +
      'site only, and you never see them. Without a granted login, a login page means you cannot sign in: say so.',
    input: Type.Object(
      {
        url: Type.String({ minLength: 1, maxLength: 4000, description: 'http or https URL.' }),
        login: Type.Optional(
          Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$', description: 'Name of a granted browser login.' }),
        ),
        profile: Type.Optional(
          Type.Literal('shell', { description: 'Browser binary class; the headless shell is the only one shipped.' }),
        ),
        new_tab: Type.Optional(Type.Boolean({ description: 'Open in a new tab instead of the current one.' })),
      },
      { additionalProperties: false },
    ),
  },
  {
    name: 'browser_snapshot',
    risk: 'read',
    description:
      'The current tab as an outline of its interactive elements (each with a ref for browser_act), headings and ' +
      'visible text, capped in size. Password fields show only whether they are filled.',
    input: Type.Object(
      { max_chars: Type.Optional(Type.Integer({ minimum: 500, maximum: 20000 })) },
      { additionalProperties: false },
    ),
  },
  {
    name: 'browser_act',
    risk: 'write-internal',
    description:
      'Acts on one element of the current tab by its ref from browser_snapshot: click, fill (value = text), press ' +
      '(value = key, e.g. Enter), select (value = option), check, uncheck, hover. Take a new snapshot afterwards.',
    input: Type.Object(
      {
        ref: Ref,
        action: Type.Union(ACT_ACTIONS.map((action) => Type.Literal(action))),
        value: Type.Optional(Type.String({ maxLength: 10000 })),
      },
      { additionalProperties: false },
    ),
  },
  {
    name: 'browser_screenshot',
    risk: 'write-internal',
    description:
      "Takes a PNG of the current tab (the viewport, or the whole page with full) into the run's private artifact " +
      'gallery and returns the artifact. Refused once the run opened a page with a login.',
    input: Type.Object(
      {
        full: Type.Optional(Type.Boolean()),
        name: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: 'Gallery name; .png is added.' })),
      },
      { additionalProperties: false },
    ),
  },
  {
    name: 'browser_tabs',
    risk: 'read',
    description: "Lists this run's tabs, or opens a new one, selects or closes one by index.",
    input: Type.Object(
      {
        action: Type.Optional(Type.Union(TAB_ACTIONS.map((action) => Type.Literal(action)))),
        index: Type.Optional(Type.Integer({ minimum: 0, maximum: 99 })),
      },
      { additionalProperties: false },
    ),
  },
  {
    name: 'browser_trace',
    risk: 'write-internal',
    description:
      'start records a trace of this context (actions, DOM snapshots, network); stop saves it to the private ' +
      'artifact gallery and returns the artifact. Traces carry cookies, so they are always private.',
    input: Type.Object(
      {
        action: Type.Union([Type.Literal('start'), Type.Literal('stop')]),
        name: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
      },
      { additionalProperties: false },
    ),
  },
  {
    name: 'browser_save_login',
    risk: 'write-internal',
    description:
      "Stores this context's session for one origin (its cookies and localStorage) as a new vault secret of kind " +
      'browser_login, scoped to the run project. Nobody can use it until a human grants it; the answer says how.',
    input: Type.Object(
      {
        origin: Type.String({ minLength: 1, maxLength: 300, description: 'http(s)://host[:port]' }),
        name: Type.Optional(
          Type.String({
            pattern: '^[a-z0-9][a-z0-9-]{0,63}$',
            description: 'Secret name; login-<host> by default. An existing name is refused.',
          }),
        ),
      },
      { additionalProperties: false },
    ),
  },
]

/** The browser tool `name`, or undefined. */
export const findBrowserTool = (name: string): BrowserToolDefinition | undefined =>
  BROWSER_TOOLS.find((tool) => tool.name === name)

// Tools whose answer is an artifact: the job type needs the `artifact` family too (the upload is artifact_put's).
export const ARTIFACT_BROWSER_TOOLS: readonly string[] = ['browser_screenshot', 'browser_trace']

/** A browser provider (providers/<id>/): what the registry and the integrations page know of it. */
export type BrowserProvider = {
  manifest: ProviderManifest
  // No tenant settings yet: the binary is pinned per release and lives on the machine.
  configSchema: TObject
  defaults: Record<string, unknown>
  notReady?(config: Record<string, unknown>): string | null
  // BROWSER_TOOLS: every browser provider serves the same set, run by the hub's engine.
  tools: readonly BrowserToolDefinition[]
}

// The driver interfaces the engine (engine.ts) drives and a provider implements; tests drive a fake. Everything
// vendor-specific stays behind them.

export interface PageDriver {
  goto(url: string): Promise<void>
  url(): string
  title(): Promise<string>
  /** Numbers the interactive elements (snapshot.ts REF_ATTRIBUTE) and returns the outline nodes. */
  collect(): Promise<SnapshotNode[]>
  act(ref: string, action: ActAction, value: string | undefined): Promise<void>
  /**
   * Types `login` into the top frame's login form, refusing (throwing) unless the frame is on `origin` before each
   * field. Returns the fields filled. The password goes only into the page's own input.
   */
  fillLogin(origin: string, login: { username: string; password: string }): Promise<string[]>
  screenshot(full: boolean): Promise<Buffer>
  bringToFront(): Promise<void>
  close(): Promise<void>
}

export interface ContextDriver {
  pages(): PageDriver[]
  newPage(): Promise<PageDriver>
  storageState(): Promise<StorageState>
  /** Values of every cookie the context holds, for redaction. */
  cookieValues(): Promise<string[]>
  /** Loads `state` (already cut to `origin`) into the live context: cookies, and localStorage for pages of `origin`. */
  applyState(state: StorageState, origin: string): Promise<void>
  startTrace(): Promise<void>
  /** Stops the trace and writes it to `path`. */
  stopTrace(path: string): Promise<void>
  close(): Promise<void>
}

export interface BrowserDriver {
  newContext(): Promise<ContextDriver>
  close(): Promise<void>
  /** The browser went away on its own (a crash, a killed process). */
  onDisconnected(callback: () => void): void
}

/** Starts a browser: the provider verifies the pinned binary first and refuses a changed one (DR560). */
export type BrowserLauncher = (kind: BinaryKind) => Promise<BrowserDriver>

/**
 * Browser binary classes a pool keeps apart (P4 design §2.D 25). Only the headless shell ships; full Chrome for
 * Testing of the same revision would be a second class with its own browser, never a second binary under one key.
 */
export type BinaryKind = 'shell'
export const BINARY_KINDS: readonly BinaryKind[] = ['shell']

const UUID = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
const RunId = Type.String({ pattern: UUID })
const Bytes = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })

/**
 * What the hub reports of its browser pool (engine.ts), every REPORT_MS while it has one and once after it empties:
 * one entry per browser, keyed by tenant and binary class, with the runs that hold a context in it. Bytes are the
 * pool's own estimate from the spike's starting costs; the measured figures come from the hub run's Job
 * (MachineReport.jobs), never from here.
 */
export const PoolReport = Type.Object(
  {
    browsers: Type.Array(
      Type.Object(
        {
          tenant: Type.String({ pattern: UUID }),
          kind: Type.Literal('shell'),
          startedAt: Type.String({ minLength: 1, maxLength: 40 }),
          contexts: Type.Array(
            Type.Object(
              { run: RunId, tabs: Type.Integer({ minimum: 0, maximum: 1000 }) },
              { additionalProperties: false },
            ),
            { maxItems: 64 },
          ),
        },
        { additionalProperties: false },
      ),
      { maxItems: 16 },
    ),
    estimatedBytes: Bytes,
  },
  { additionalProperties: false },
)
export type PoolReport = Static<typeof PoolReport>

/**
 * The control plane's answer to a pool report: runs whose context the hub closes now (ended, or not the hub's to
 * serve), the need the scheduler admitted the hub run with (its budget), and the hub run's Job at the executor's
 * latest report, null until the executor reported one.
 */
export type PoolAnswer = {
  ended: string[]
  needBytes: number | null
  job: { members: number; privateBytes: number; peakBytes: number } | null
}
