import { createHash, randomBytes } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database, ToolRisk } from '../../db/schema.ts'
import { DevRoundsError, explain, fail } from '../../errors/error.ts'
import { type Ctx, run, type TenantCtx, type Trx } from '../../planning/resolve.ts'
import { type Resolved, redactor } from '../../secrets/redact.ts'
import {
  missingProviderSecrets,
  removeSecret,
  resolveProviderSecret,
  storeManagedSecret,
} from '../../secrets/service.ts'
import type { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { audit } from '../hub/calls.ts'
import type { HubIo, ProviderRequest } from '../hub/contract.ts'
import { argsDigest } from '../hub/digest.ts'
import { baseUrlProblem, httpFor } from '../hub/http.ts'
import { type ProviderSettings, providerSettings } from '../hub/settings.ts'
import { listMailCalendarProviders } from '../registry.ts'
import {
  type CalendarEvent,
  MAIL_CHANGES,
  type MailBox,
  type MailCalendarProvider,
  type MailChange,
  type MailIo,
  type MailPage,
  type MailThread,
  type MailThreadRow,
  type OAuthGrant,
} from './contract.ts'

// Mail and calendar from the web (contract.ts): one person's mailbox and calendar, connected once per tenant.
//
// The consent (cx-env did it with a loopback server of its own; here the control plane is that server): a
// human member starts it, the browser goes to the provider's consent page with PKCE S256 and a random `state`, and the
// provider sends it back to the control plane's own callback (`redirect_uri`). The state is the credential of that
// callback: it binds the tenant and the member, lives CONSENT_TTL_MS, works once. The code is traded for a grant whose
// refresh token is stored as a managed vault secret granted to the provider; a grant that lacks a scope, or comes
// without a refresh token, is refused and not stored.
//
// The access token lives only in this process, per tenant, until a minute before it ends: no run ever gets it, it
// lasts an hour, and keeping it in the vault would write a version and a secret use per hour. A restart costs one
// refresh. Refreshes are single flight per tenant; a token the service refuses (401) is dropped and the call refreshed
// and tried once more. A refresh refused for good (revoked, or a consent screen in "Testing" whose 7 days ran out)
// marks the tenant `rejected` until a new consent.
//
// Who: reads are any member's (the screens and the dock poll them); every write (read state, archive, star, reply)
// is a human member's click (DR453 before anything is asked), each a hub_calls row with argument digests. Nothing here
// deletes or trashes mail, and no agent tool reaches it.

const CONSENT_TTL_MS = 10 * 60_000
// Consents started and not finished, process-wide; past it the oldest is dropped (a page reloaded many times).
const MAX_PENDING = 256
// An access token is used until this long before its end.
const TOKEN_MARGIN_MS = 60_000
const ACCOUNT_TTL_MS = 30 * 60_000
export const MAIL_FEED_TTL_MS = 60_000
export const CALENDAR_FEED_TTL_MS = 5 * 60_000
// Conversations per list page: one list request and one per conversation, kept under the service's per-second quota.
export const PAGE_SIZE = 20
const FEED_ITEMS = 15
// Requests per engine call (engines/hub/http.ts), a refresh and a retry after a refused token included.
const LIST_MAX_REQUESTS = 2 * (PAGE_SIZE + 1) + 2
const READ_MAX_REQUESTS = 8
const FEED_MAX_REQUESTS = 2 * (FEED_ITEMS + 1) + 2
export const MAX_REPLY_CHARS = 20_000
export const MAX_RANGE_DAYS = 42
const MAX_EVENTS = 250
// The dock's calendar: events from now to the end of the tenant's day, at least the next CALENDAR_AHEAD_MS.
const CALENDAR_AHEAD_MS = 4 * 3600_000
const DAY_MS = 24 * 3600_000

// ---------------------------------------------------------------------------------------------------------- views

export type MailCalendarState = 'unconfigured' | 'disconnected' | 'connected' | 'rejected'

export type MailCalendarStatus = {
  provider: string
  state: MailCalendarState
  ready: boolean
  // What is missing or wrong, naming the command or the click that fixes it; null when connected.
  reason: string | null
  // The connected account's address, once a read in this process learned it.
  account: string | null
  // Why the last consent of the tenant did not connect; cleared by the next one.
  consentError: string | null
  // What the OAuth client must accept as its redirect, and what the consent asks for.
  redirectUri: string
  scopes: string[]
}

export type MailboxList = { account: string; boxes: MailBox[] }

export type CalendarRange = { events: CalendarEvent[]; timezone: string }

export type MailFeed = { count: number; threads: MailThreadRow[]; checkedAt: string }

export type CalendarFeed = { events: CalendarEvent[]; checkedAt: string }

// ---------------------------------------------------------------------------------------------- provider choice

type Pick = { provider: MailCalendarProvider; settings: ProviderSettings; reason: string | null }

/** The tenant's provider and what keeps it from starting a consent: settings, the redirect, the client secret. */
async function pick(trx: Trx): Promise<Pick> {
  let first: Pick | null = null
  for (const provider of listMailCalendarProviders()) {
    const id = provider.manifest.id
    const settings = await providerSettings(trx, provider)
    const redirect = String(settings.config.redirect_uri ?? '')
    const missing = await missingProviderSecrets(trx, id, [provider.clientSecret], null)
    const redirectProblem = baseUrlProblem(redirect)
    const reason = !settings.enabled
      ? `it is disabled: devrounds provider set ${provider.manifest.engine}/${id} --enable`
      : (provider.notReady(settings.config) ??
        (redirectProblem === null
          ? null
          : `the redirect_uri setting ${redirectProblem}: devrounds provider set ${provider.manifest.engine}/${id} --config redirect_uri=<url>`) ??
        (missing.length === 0
          ? null
          : `vault secret ${provider.clientSecret} is not set or not granted to provider ${id}: devrounds secret set ${provider.clientSecret} --from-stdin, then devrounds secret grant ${provider.clientSecret} --provider ${id}`))
    if (reason === null) return { provider, settings, reason }
    first ??= { provider, settings, reason }
  }
  return first as Pick
}

/** The refresh token's row, without its value: whether it is live and granted, and when it ends. */
async function refreshRow(trx: Trx, provider: MailCalendarProvider): Promise<{ expiresAt: Date | null } | null> {
  const missing = await missingProviderSecrets(trx, provider.manifest.id, [provider.refreshSecret], null)
  if (missing.length > 0) return null
  const row = await trx
    .selectFrom('secrets')
    .select('expires_at')
    .where('name', '=', provider.refreshSecret)
    .where('project_id', 'is', null)
    .where('environment', '=', 'default')
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  return { expiresAt: row?.expires_at ? new Date(row.expires_at) : null }
}

const RECONNECT = 'a human member connects the account again from the Mail screen'

/** Where the tenant stands, without asking the service or reading a value. Any member reads it. */
export function mailCalendarStatus(ctx: TenantCtx, now = Date.now()): Promise<MailCalendarStatus> {
  return run(ctx, async (trx) => {
    const { provider, settings, reason } = await pick(trx)
    const memory = memoryOf(ctx.tenantId, provider.manifest.id)
    const view = (state: MailCalendarState, why: string | null): MailCalendarStatus => ({
      provider: provider.manifest.id,
      state,
      ready: state === 'connected',
      reason: why,
      account: state === 'connected' || state === 'rejected' ? (memory.account?.value ?? null) : null,
      consentError: memory.consentError,
      redirectUri: String(settings.config.redirect_uri ?? ''),
      scopes: provider.scopes,
    })
    if (reason !== null) return view('unconfigured', reason)
    const refresh = await refreshRow(trx, provider)
    if (refresh === null)
      return view('disconnected', 'no account is connected: a human member connects one from the Mail screen')
    if (refresh.expiresAt !== null && refresh.expiresAt.getTime() <= now) {
      return view('rejected', `the login ended on ${refresh.expiresAt.toISOString().slice(0, 10)}: ${RECONNECT}`)
    }
    if (memory.rejected !== null)
      return view('rejected', `the service refused the login (${memory.rejected}): ${RECONNECT}`)
    return view('connected', null)
  })
}

// ----------------------------------------------------------------------------------------------- tenant memory

type Cached<T> = { at: number; value: T }

type Memory = {
  access: { token: string; until: number } | null
  refreshing: Promise<string> | null
  // Why the last refresh was refused for good; cleared by a consent.
  rejected: string | null
  consentError: string | null
  account: Cached<string> | null
  mailFeed: Cached<MailFeed> | null
  mailFeeding: Promise<MailFeed> | null
  calendarFeed: Cached<CalendarEvent[]> | null
  calendarFeeding: Promise<CalendarEvent[]> | null
}

const memories = new Map<string, Memory>()

function memoryOf(tenantId: string, provider: string): Memory {
  const key = `${tenantId}/${provider}`
  let memory = memories.get(key)
  if (!memory) {
    memory = {
      access: null,
      refreshing: null,
      rejected: null,
      consentError: null,
      account: null,
      mailFeed: null,
      mailFeeding: null,
      calendarFeed: null,
      calendarFeeding: null,
    }
    memories.set(key, memory)
  }
  return memory
}

const fresh = <T>(cached: Cached<T> | null, ttl: number, now = Date.now()): cached is Cached<T> =>
  cached !== null && now - cached.at < ttl

// ---------------------------------------------------------------------------------------------------- sessions

// A refused access token, thrown by MailIo.unauthorized and caught by withSession, which refreshes and retries once.
class Unauthorized extends Error {}

type Session = { provider: MailCalendarProvider; io: MailIo; memory: Memory }

/**
 * The provider's io for one engine call: settings, the vault (each value read once per call, each read a secret_uses
 * row naming the member and the verb), bounded HTTP into `requests`. `resolved` collects what an error is redacted of.
 */
function ioFor(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  picked: Pick,
  tool: string,
  maxRequests: number,
  requests: ProviderRequest[],
  resolved: Resolved[],
): HubIo {
  const { provider } = picked
  const id = provider.manifest.id
  const secrets = new Map<string, Promise<string>>()
  const failure = (reason: string): never => fail('DR506', { provider: id, tool, reason })
  return {
    config: picked.settings.config,
    secret: (name) => {
      if (!provider.manifest.secrets.some((secret) => secret.name === name)) {
        fail('DR501', { reason: `provider ${id} read secret ${name}, which its manifest does not name` })
      }
      let value = secrets.get(name)
      if (value === undefined) {
        value = withTenant(db, ctx.tenantId, (trx) =>
          resolveProviderSecret(trx, vault, ctx.tenantId, {
            name,
            provider: id,
            tool,
            runId: null,
            projectId: null,
            taskId: null,
            memberId: ctx.actor.id,
          }),
        ).then((secret) => {
          resolved.push(secret)
          return secret.value
        })
        secrets.set(name, value)
      }
      return value
    },
    http: httpFor(requests, failure, maxRequests),
    failure,
  }
}

function redacted(err: unknown, resolved: Resolved[]): unknown {
  if (!(err instanceof DevRoundsError) || resolved.length === 0) return err
  const redact = redactor(resolved)
  return new DevRoundsError(err.code, JSON.parse(redact(JSON.stringify(err.data) ?? 'null')))
}

/** A refresh refused for good, as the DR315 every call ends with until a new consent. */
const rejectedError = (provider: string, reason: string) =>
  new DevRoundsError('DR315', { provider, reason: `the service refused the login (${reason}): ${RECONNECT}` })

/** A live access token for the tenant: the one in memory, or one refresh shared by every call that needs it. */
function accessToken(db: Kysely<Database>, vault: Vault, ctx: Ctx, session: Pick, io: HubIo, memory: Memory) {
  const { provider } = session
  const id = provider.manifest.id
  if (memory.access !== null && memory.access.until > Date.now()) return Promise.resolve(memory.access.token)
  if (memory.rejected !== null) throw rejectedError(id, memory.rejected)
  memory.refreshing ??= (async () => {
    const outcome = await provider.refresh(io, await io.secret(provider.refreshSecret))
    if ('rejected' in outcome) {
      memory.rejected = outcome.rejected
      memory.access = null
      throw rejectedError(id, outcome.rejected)
    }
    memory.access = { token: outcome.grant.accessToken, until: outcome.grant.expiresAt - TOKEN_MARGIN_MS }
    // A service that rotates refresh tokens sends the next one with the access token.
    if (outcome.grant.refreshToken !== null) await storeRefresh(db, vault, ctx, provider, outcome.grant)
    return outcome.grant.accessToken
  })().finally(() => {
    memory.refreshing = null
  })
  return memory.refreshing
}

/**
 * Runs `body` with the tenant's provider and a live access token (DR315 naming what is missing otherwise). A token
 * the service refuses is dropped and the call runs once more on a refreshed one. No transaction is open while the
 * provider talks to its service; every value read from the vault, the access token too, is redacted from any error.
 */
async function withSession<T>(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  verb: string,
  maxRequests: number,
  body: (session: Session) => Promise<T>,
  requests: ProviderRequest[] = [],
): Promise<T> {
  const status = await mailCalendarStatus(ctx)
  if (!status.ready) fail('DR315', { provider: status.provider, reason: status.reason ?? status.state })
  const picked = await run(ctx, (trx) => pick(trx))
  const { provider } = picked
  const resolved: Resolved[] = []
  const io = ioFor(db, vault, ctx, picked, `${provider.manifest.id}_${verb}`, maxRequests, requests, resolved)
  const memory = memoryOf(ctx.tenantId, provider.manifest.id)
  try {
    for (let attempt = 0; ; attempt++) {
      const token = await accessToken(db, vault, ctx, picked, io, memory)
      resolved.push({ name: 'access token', value: token })
      const mailIo: MailIo = {
        ...io,
        token,
        unauthorized: () => {
          throw new Unauthorized()
        },
      }
      try {
        return await body({ provider, io: mailIo, memory })
      } catch (err) {
        if (!(err instanceof Unauthorized)) throw err
        if (memory.access?.token === token) memory.access = null
        if (attempt > 0) io.failure('the service refused a freshly refreshed access token')
      }
    }
  } catch (err) {
    throw redacted(err, resolved)
  }
}

const requireHuman = (ctx: Ctx, action: string) => {
  if (ctx.actor.kind !== 'human') fail('DR453', { action })
}

/**
 * One write: human only (DR453) before anything else, then `body` in a session, then one hub_calls row whatever the
 * outcome, with the digests of `args` (never a text).
 */
async function audited<T>(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  action: string,
  verb: string,
  risk: ToolRisk,
  args: Record<string, unknown>,
  body: (session: Session) => Promise<T>,
): Promise<T> {
  requireHuman(ctx, action)
  const started = performance.now()
  const requests: ProviderRequest[] = []
  let error: DevRoundsError | null = null
  try {
    return await withSession(db, vault, ctx, verb, READ_MAX_REQUESTS, body, requests)
  } catch (err) {
    error = err instanceof DevRoundsError ? err : new DevRoundsError('DR501')
    throw err
  } finally {
    const id = (await run(ctx, (trx) => pick(trx))).provider.manifest.id
    await audit(
      db,
      { tenantId: ctx.tenantId, runId: null, taskId: null, memberId: ctx.actor.id, machineId: null },
      {
        provider: id,
        tool: `${id}_${verb}`,
        risk,
        error,
        durationMs: Math.round(performance.now() - started),
        argsDigest: argsDigest(args),
        requests,
      },
    )
  }
}

async function storeRefresh(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  provider: MailCalendarProvider,
  grant: OAuthGrant,
): Promise<void> {
  if (grant.refreshToken === null) return
  const value = grant.refreshToken
  await withTenant(db, ctx.tenantId, (trx) =>
    storeManagedSecret(trx, vault, ctx.tenantId, {
      name: provider.refreshSecret,
      value,
      expiresAt: grant.refreshExpiresAt === null ? null : new Date(grant.refreshExpiresAt),
      managedBy: provider.manifest.id,
      memberId: ctx.actor.id,
      grantProvider: true,
    }),
  )
}

async function account(session: Session): Promise<string> {
  const { memory, provider, io } = session
  if (!fresh(memory.account, ACCOUNT_TTL_MS)) memory.account = { at: Date.now(), value: await provider.account(io) }
  return memory.account.value
}

function checkId(pattern: RegExp, path: string, value: string): string {
  if (!pattern.test(value)) fail('DR101', { path, reason: 'is not an id this provider uses' })
  return value
}

const providerFor = (ctx: TenantCtx) => run(ctx, async (trx) => (await pick(trx)).provider)

const errorText = (err: unknown) => (err instanceof DevRoundsError ? explain(err.code, err.data).text : 'it failed')

// ------------------------------------------------------------------------------------------------------ consent

type Pending = {
  tenantId: string
  memberId: string
  provider: string
  verifier: string
  redirectUri: string
  returnTo: string
  until: number
}

const pending = new Map<string, Pending>()

const base64url = (bytes: Buffer) => bytes.toString('base64url')

/**
 * Starts a consent for the tenant (human only, DR453; DR315 while the settings or the client secret are missing): the
 * provider's consent address to send the browser to. `returnTo` is the web view's origin the callback sends the browser
 * back to, '' for the control plane's own.
 */
export async function startConsent(ctx: Ctx, returnTo: string, now = Date.now()): Promise<{ url: string }> {
  requireHuman(ctx, 'connect a mail account')
  const picked = await run(ctx, (trx) => pick(trx))
  const { provider } = picked
  if (picked.reason !== null) fail('DR315', { provider: provider.manifest.id, reason: picked.reason })
  for (const [key, entry] of pending) if (entry.until <= now) pending.delete(key)
  while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value as string)
  const state = base64url(randomBytes(32))
  // RFC 7636 §4.1: 43 to 128 characters; 48 random bytes are 64.
  const verifier = base64url(randomBytes(48))
  const redirectUri = String(picked.settings.config.redirect_uri)
  pending.set(state, {
    tenantId: ctx.tenantId,
    memberId: ctx.actor.id,
    provider: provider.manifest.id,
    verifier,
    redirectUri,
    returnTo,
    until: now + CONSENT_TTL_MS,
  })
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  return { url: provider.consentUrl(picked.settings.config, { state, challenge, redirectUri }) }
}

/**
 * The provider's redirect back: `state` names the consent (DR201 for one unknown, used or expired, so a forged or
 * replayed callback does nothing). Every other outcome (denied, a scope left out, no refresh token, the exchange
 * failing) is the tenant's `consentError`, which the Mail screen shows; the browser goes back to `returnTo` either way.
 */
export async function finishConsent(
  db: Kysely<Database>,
  vault: Vault,
  input: { state: string; code?: string; error?: string },
  now = Date.now(),
): Promise<{ returnTo: string; connected: boolean }> {
  const entry = pending.get(input.state)
  pending.delete(input.state)
  if (!entry || entry.until <= now) fail('DR201', { kind: 'consent', key: 'state' })
  const ctx: Ctx = { db, tenantId: entry.tenantId, actor: { id: entry.memberId, kind: 'human' } }
  const memory = memoryOf(entry.tenantId, entry.provider)
  const done = (consentError: string | null) => {
    memory.consentError = consentError
    return { returnTo: entry.returnTo, connected: consentError === null }
  }
  if (input.error !== undefined || input.code === undefined) {
    return done(`the consent was not given (${(input.error ?? 'no code').slice(0, 100)})`)
  }
  const code = input.code
  const picked = await run(ctx, (trx) => pick(trx))
  const { provider } = picked
  const id = provider.manifest.id
  if (picked.reason !== null || id !== entry.provider) return done(picked.reason ?? 'the provider changed')
  const started = performance.now()
  const requests: ProviderRequest[] = []
  const resolved: Resolved[] = []
  const io = ioFor(db, vault, ctx, picked, `${id}_connect`, READ_MAX_REQUESTS, requests, resolved)
  let error: DevRoundsError | null = null
  try {
    const grant = await provider.exchangeCode(io, { code, verifier: entry.verifier, redirectUri: entry.redirectUri })
    resolved.push({ name: 'access token', value: grant.accessToken })
    if (grant.refreshToken !== null) resolved.push({ name: 'refresh token', value: grant.refreshToken })
    const missing = provider.scopes.filter((scope) => !grant.scopes.includes(scope))
    if (missing.length > 0) {
      return done(`the consent left out ${missing.join(', ')}: connect again and tick every box on the consent page`)
    }
    if (grant.refreshToken === null) {
      return done(
        "the service sent no refresh token: remove DevRounds from the account's third-party access, then connect again",
      )
    }
    await storeRefresh(db, vault, ctx, provider, grant)
    memory.access = { token: grant.accessToken, until: grant.expiresAt - TOKEN_MARGIN_MS }
    memory.rejected = null
    memory.account = null
    memory.mailFeed = null
    memory.calendarFeed = null
    const mailIo: MailIo = {
      ...io,
      token: grant.accessToken,
      unauthorized: () => io.failure('the new token was refused'),
    }
    memory.account = { at: Date.now(), value: await provider.account(mailIo) }
    return done(null)
  } catch (err) {
    const clean = redacted(err, resolved)
    error = clean instanceof DevRoundsError ? clean : new DevRoundsError('DR501')
    return done(errorText(clean))
  } finally {
    await audit(
      db,
      { tenantId: ctx.tenantId, runId: null, taskId: null, memberId: ctx.actor.id, machineId: null },
      {
        provider: id,
        tool: `${id}_connect`,
        risk: 'write-internal',
        error,
        durationMs: Math.round(performance.now() - started),
        argsDigest: {},
        requests,
      },
    )
  }
}

/** Forgets the connected account: its refresh token removed from the vault, this process's token dropped. Human only. */
export async function disconnect(ctx: Ctx): Promise<{ ok: true }> {
  requireHuman(ctx, 'disconnect the mail account')
  const provider = await providerFor(ctx)
  const memory = memoryOf(ctx.tenantId, provider.manifest.id)
  const row = await run(ctx, (trx) => refreshRow(trx, provider))
  if (row !== null) await removeSecret(ctx, provider.refreshSecret, { project: null, environment: 'default' })
  Object.assign(memory, {
    access: null,
    rejected: null,
    consentError: null,
    account: null,
    mailFeed: null,
    calendarFeed: null,
  })
  return { ok: true }
}

// -------------------------------------------------------------------------------------------------------- reads

export async function listMailboxes(db: Kysely<Database>, vault: Vault, ctx: Ctx): Promise<MailboxList> {
  return withSession(db, vault, ctx, 'mail_boxes', READ_MAX_REQUESTS, async (session) => ({
    account: await account(session),
    boxes: await session.provider.boxes(session.io),
  }))
}

export async function listThreads(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  input: { box: string; search?: string; page?: string },
): Promise<MailPage> {
  const checked = await providerFor(ctx)
  checkId(checked.boxId, '/box', input.box)
  return withSession(db, vault, ctx, 'mail_list', LIST_MAX_REQUESTS, ({ provider, io }) =>
    provider.threads(io, { box: input.box, search: input.search ?? '', page: input.page ?? null, limit: PAGE_SIZE }),
  )
}

export async function readThread(db: Kysely<Database>, vault: Vault, ctx: Ctx, id: string): Promise<MailThread> {
  const checked = await providerFor(ctx)
  checkId(checked.threadId, '/id', id)
  return withSession(db, vault, ctx, 'mail_thread', READ_MAX_REQUESTS, ({ provider, io }) => provider.thread(io, id))
}

const tenantTimezone = (ctx: TenantCtx) =>
  run(ctx, async (trx) => {
    const row = await trx.selectFrom('tenants').select('timezone').where('id', '=', ctx.tenantId).executeTakeFirst()
    return row?.timezone ?? 'UTC'
  })

/** The events between two instants (epoch ms, at most MAX_RANGE_DAYS apart), with the tenant's time zone to draw them. */
export async function listEvents(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  input: { from: number; to: number },
): Promise<CalendarRange> {
  if (!(input.to > input.from)) fail('DR101', { path: 'querystring/to', reason: 'is not after from' })
  if (input.to - input.from > MAX_RANGE_DAYS * DAY_MS) {
    fail('DR101', { path: 'querystring/to', reason: `is more than ${MAX_RANGE_DAYS} days after from` })
  }
  const timezone = await tenantTimezone(ctx)
  const events = await withSession(db, vault, ctx, 'calendar_events', READ_MAX_REQUESTS, ({ provider, io }) =>
    provider.events(io, input.from, input.to, MAX_EVENTS),
  )
  return { events, timezone }
}

// ------------------------------------------------------------------------------------------------------- writes

/** Read/unread, archive or back to the inbox, star or unstar a conversation: a human's click, audited. */
export async function changeThread(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  input: { id: string; change: MailChange },
): Promise<{ id: string; change: MailChange }> {
  requireHuman(ctx, 'change a mail conversation')
  const checked = await providerFor(ctx)
  checkId(checked.threadId, '/id', input.id)
  if (!MAIL_CHANGES.includes(input.change)) fail('DR101', { path: '/change', reason: 'is not a change of a mail' })
  return audited(db, vault, ctx, 'change a mail conversation', 'mail_modify', 'write-internal', input, async (s) => {
    await s.provider.modify(s.io, input.id, input.change)
    // The dock's unread count changes with a read or an archive; the next dock read asks again.
    s.memory.mailFeed = null
    return input
  })
}

/** A plain-text reply into a conversation, to its sender or everyone on it: a human's click, audited. */
export async function replyToThread(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  input: { id: string; text: string; all: boolean },
): Promise<{ id: string; message: string }> {
  requireHuman(ctx, 'reply to a mail')
  const checked = await providerFor(ctx)
  checkId(checked.threadId, '/id', input.id)
  if (input.text.trim() === '') fail('DR101', { path: '/text', reason: 'is empty' })
  if (input.text.length > MAX_REPLY_CHARS) fail('DR101', { path: '/text', reason: `is longer than ${MAX_REPLY_CHARS}` })
  return audited(db, vault, ctx, 'reply to a mail', 'mail_reply', 'publish-external', input, async (session) => {
    const me = await account(session)
    const base = await session.provider.replyBase(session.io, input.id, me, input.all)
    if (base.to.length === 0) fail('DR101', { path: '/id', reason: 'has no one to reply to' })
    return { id: input.id, message: await session.provider.send(session.io, input.id, base, input.text) }
  })
}

/** At most this many addresses in one forward (cx-env's mail-forward). */
export const MAX_FORWARD_TO = 20
const ADDRESS = /^[^\s@<>,"]+@[^\s@<>,"]+\.[^\s@<>,"]+$/

/**
 * Forwards a conversation's newest message to the addresses in `to` (commas, semicolons or spaces between them), with
 * the person's note on top (P5-T50, the V2 Google screen's "Encaminhar"). A human's click, audited like a reply.
 */
export async function forwardThread(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  input: { id: string; to: string; text: string },
): Promise<{ id: string; message: string }> {
  requireHuman(ctx, 'forward a mail')
  const checked = await providerFor(ctx)
  checkId(checked.threadId, '/id', input.id)
  const to = input.to
    .split(/[,;\s]+/)
    .map((a) => a.trim())
    .filter(Boolean)
  if (to.length === 0 || to.length > MAX_FORWARD_TO || !to.every((a) => ADDRESS.test(a)))
    fail('DR101', { path: '/to', reason: `must list 1 to ${MAX_FORWARD_TO} e-mail addresses` })
  if (input.text.length > MAX_REPLY_CHARS) fail('DR101', { path: '/text', reason: `is longer than ${MAX_REPLY_CHARS}` })
  return audited(db, vault, ctx, 'forward a mail', 'mail_forward', 'publish-external', input, async (session) => ({
    id: input.id,
    message: await session.provider.forward(session.io, input.id, to, input.text),
  }))
}

// --------------------------------------------------------------------------------------------------------- dock

/** Whether the dock has a mail and calendar source for the tenant: only once an account is connected. */
export async function dockReady(ctx: TenantCtx): Promise<boolean> {
  const status = await mailCalendarStatus(ctx)
  return status.state !== 'unconfigured' && status.state !== 'disconnected'
}

/** The unread conversations of the main inbox, shared by every member and tab for MAIL_FEED_TTL_MS. */
export async function readMailFeed(db: Kysely<Database>, vault: Vault, ctx: Ctx): Promise<MailFeed> {
  const provider = await providerFor(ctx)
  const memory = memoryOf(ctx.tenantId, provider.manifest.id)
  if (fresh(memory.mailFeed, MAIL_FEED_TTL_MS)) return memory.mailFeed.value
  memory.mailFeeding ??= withSession(db, vault, ctx, 'mail_unread', FEED_MAX_REQUESTS, async (s) => {
    const page = await s.provider.unread(s.io, FEED_ITEMS)
    const feed = {
      count: Math.max(page.threads.length, page.estimate),
      threads: page.threads,
      checkedAt: new Date().toISOString(),
    }
    memory.mailFeed = { at: Date.now(), value: feed }
    return feed
  }).finally(() => {
    memory.mailFeeding = null
  })
  return memory.mailFeeding
}

/** The epoch ms of the next midnight in `timezone` after `now`. */
export function endOfDay(now: number, timezone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
      .formatToParts(new Date(now))
      .map((p) => [p.type, Number(p.value)]),
  ) as Record<string, number>
  // The wall clock read as if it were UTC, minus now: the zone's offset at this instant.
  const offset =
    Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) -
    Math.floor(now / 1000) * 1000
  return Date.UTC(parts.year, parts.month - 1, parts.day + 1) - offset
}

/**
 * The timed events going on or starting before the end of the tenant's day (at least the next CALENDAR_AHEAD_MS),
 * soonest first. The next day is read and kept CALENDAR_FEED_TTL_MS, and cut at each read.
 */
export async function readCalendarFeed(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  now = Date.now(),
): Promise<CalendarFeed> {
  const provider = await providerFor(ctx)
  const memory = memoryOf(ctx.tenantId, provider.manifest.id)
  if (!fresh(memory.calendarFeed, CALENDAR_FEED_TTL_MS, now)) {
    memory.calendarFeeding ??= withSession(db, vault, ctx, 'calendar_upcoming', READ_MAX_REQUESTS, async (s) => {
      const events = await s.provider.events(s.io, now, now + DAY_MS + CALENDAR_AHEAD_MS, MAX_EVENTS)
      memory.calendarFeed = { at: now, value: events }
      return events
    }).finally(() => {
      memory.calendarFeeding = null
    })
    await memory.calendarFeeding
  }
  const until = Math.max(now + CALENDAR_AHEAD_MS, endOfDay(now, await tenantTimezone(ctx)))
  const events = (memory.calendarFeed?.value ?? []).filter((e) => !e.allDay && e.end > now && e.start < until)
  return { events, checkedAt: new Date(memory.calendarFeed?.at ?? now).toISOString() }
}
