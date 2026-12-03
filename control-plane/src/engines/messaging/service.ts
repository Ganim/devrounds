import type { Kysely } from 'kysely'
import type { Database, ToolRisk } from '../../db/schema.ts'
import { DevRoundsError, fail } from '../../errors/error.ts'
import { type Ctx, run, type TenantCtx, type Trx } from '../../planning/resolve.ts'
import { type Resolved, redactor } from '../../secrets/redact.ts'
import { missingProviderSecrets, resolveProviderSecret } from '../../secrets/service.ts'
import type { Vault } from '../../secrets/vault.ts'
import { withTenant } from '../../tenancy/scope.ts'
import { audit } from '../hub/calls.ts'
import type { HubIo, ProviderRequest } from '../hub/contract.ts'
import { argsDigest } from '../hub/digest.ts'
import { httpFor } from '../hub/http.ts'
import { type ProviderSettings, providerSettings } from '../hub/settings.ts'
import { listMessagingProviders } from '../registry.ts'
import type {
  ChatConversation,
  ChatIdentity,
  ChatMessage,
  ChatPerson,
  ConversationKind,
  MessagingProvider,
} from './contract.ts'

// Messaging from the web (contract.ts): the conversations of the person whose credential the vault holds, one
// conversation or thread at a time, the unread/mention feed, and the writes (send, edit, react, forward, mark read).
//
// Who: reads are any member's, since the screen and the notification dock poll them; every write is a human member's
// (DR453), since it goes out under the credential owner's name and an agent posts only through a job type a human
// allowed to publish (policy/hub.ts).
//
// The credential: read through `io.secret` only when the service is actually asked, once per engine call, each read a
// secret_uses row naming the member and the verb. The value goes into the provider's requests and nowhere else; every
// error is redacted of it.
//
// Audit: each write leaves a hub_calls row (risk publish-external, or write-internal for the read state) with the
// argument digests, never a text. Reads leave only their secret_uses row: the screen polls them.
//
// Memory, per tenant and provider, in this process: the workspace directory (who the credential is, its people, its
// conversations) for minutes, because listing it pages through the whole workspace; and the last feed for
// FEED_TTL_MS, because one feed costs dozens of requests against a rate-limited API, so two tabs or the dock and the
// screen share it. A restart only makes the next read slower.

const IDENTITY_TTL_MS = 10 * 60_000
const CONVERSATIONS_TTL_MS = 10 * 60_000
const PEOPLE_TTL_MS = 30 * 60_000
export const FEED_TTL_MS = 30_000
// DMs listed on the screen, by the provider's own ranking of recent activity (cx-env SIDEBAR_DIRECTS).
const LISTED_DIRECTS = 40
// Messages per conversation page, and the most a thread shows (its newest).
export const PAGE_SIZE = 40
export const THREAD_LIMIT = 200
// The service caps a message near 40k characters; the screen refuses longer before anything is sent.
export const MAX_TEXT_CHARS = 40_000
// Requests one engine call may send (engines/hub/http.ts): a cold read lists people and conversations (up to
// MAX_PAGES each) before its own call; the feed checks up to FEED_MAX_CHECKS DMs (two requests each), searches
// mentions and reads FEED_MENTION_CONVERSATIONS read states. A page then names up to NAME_LOOKUPS strangers.
const READ_MAX_REQUESTS = 30
// People a page may look up one by one (authors and mentions the directory leaves out: deactivated, bots, another
// workspace's in a shared channel), remembered for PEOPLE_TTL_MS, misses included. More wait for the next page.
const NAME_LOOKUPS = 8
const FEED_MAX_REQUESTS = 60
// Per feed: the DMs ranked busiest, a rotating slice of the rest (so each is checked within a few feeds), and those
// unread last time (so reading elsewhere clears them at once), up to FEED_MAX_CHECKS (cx-env inbox()).
const FEED_HOT = 10
const FEED_ROTATING = 6
const FEED_MAX_CHECKS = 20
const FEED_DIRECT_MESSAGES = 10
const FEED_MENTIONS = 20
const FEED_MENTION_CONVERSATIONS = 5
const FEED_ITEMS = 30

// ---------------------------------------------------------------------------------------------------------- views

export type MessagingStatus = { provider: string; ready: boolean; reason: string | null }

export type MessagingMe = { id: string; name: string; workspace: string }

/** A sidebar row; `unread` counts the messages the last feed found unread there (0 until a feed ran). */
export type ConversationRow = {
  id: string
  kind: ConversationKind
  label: string
  image: string | null
  unread: number
}

export type ConversationList = { provider: string; me: MessagingMe; conversations: ConversationRow[] }

export type MessageView = {
  id: string
  at: number
  mine: boolean
  author: string
  image: string | null
  // Plain text: people written `@Name`, links kept as text.
  text: string
  // The people the text mentions, by the name it writes them with; `me` is the credential's owner.
  mentions: { name: string; me: boolean }[]
  files: string[]
  // Replies in its thread; 0 inside a thread view.
  replies: number
  threadId: string | null
  reactions: { name: string; count: number; mine: boolean; who: string[] }[]
  edited: boolean
}

export type ConversationHead = { id: string; kind: ConversationKind; label: string; url: string }

/** A page of a conversation, oldest first. `unread`: the newest message is past the user's read state. */
export type ConversationPage = {
  conversation: ConversationHead
  messages: MessageView[]
  more: boolean
  unread: boolean
}

export type ThreadPage = { conversation: ConversationHead; threadId: string; messages: MessageView[] }

/** One unread message for the notification dock: a DM's, or a mention in a channel. Older ones of the same author and place fold into `more`. */
export type FeedItem = {
  conversation: string
  message: string
  threadId: string | null
  kind: 'direct' | 'mention'
  where: string
  author: string
  image: string | null
  text: string
  at: number
  url: string
  // The call room the message invites to (a huddle, a meeting link), for the dock's join button; null when none.
  callUrl: string | null
  more: number
}

export type MessagingFeed = { count: number; items: FeedItem[]; checkedAt: string }

// ---------------------------------------------------------------------------------------------- provider choice

type Pick = { provider: MessagingProvider; settings: ProviderSettings; reason: string | null }

async function pick(trx: Trx): Promise<Pick> {
  let first: Pick | null = null
  for (const provider of listMessagingProviders()) {
    const settings = await providerSettings(trx, provider)
    if (!settings.enabled) continue
    const required = provider.manifest.secrets.filter((s) => s.optional !== true).map((s) => s.name)
    const missing = await missingProviderSecrets(trx, provider.manifest.id, required, null)
    const reason =
      provider.notReady?.(settings.config) ??
      (missing.length === 0
        ? null
        : `vault secret ${missing.join(', ')} is not set or not granted to provider ${provider.manifest.id}`)
    if (reason === null) return { provider, settings, reason }
    first ??= { provider, settings, reason }
  }
  return (
    first ?? {
      provider: listMessagingProviders()[0],
      settings: { enabled: false, config: {} },
      reason: 'it is disabled',
    }
  )
}

/** Whether messaging is ready for the tenant, and what it lacks when not. Any member reads it; no value is read. */
export function messagingStatus(ctx: TenantCtx): Promise<MessagingStatus> {
  return run(ctx, async (trx) => {
    const { provider, reason } = await pick(trx)
    return { provider: provider.manifest.id, ready: reason === null, reason }
  })
}

// ----------------------------------------------------------------------------------------------- tenant memory

type Cached<T> = { at: number; value: T }

type Memory = {
  identity?: Cached<ChatIdentity>
  people?: Cached<ChatPerson[]>
  conversations?: Cached<ChatConversation[]>
  feed?: Cached<MessagingFeed>
  feeding?: Promise<MessagingFeed>
  // People looked up by id because the directory leaves them out; null when the service did not know the id.
  strangers: Map<string, Cached<ChatPerson | null>>
  // Unread messages per conversation, as the last feed found them.
  unread: Map<string, number>
  // Where the next feed's rotating slice of quieter DMs starts.
  rotation: number
}

const memories = new Map<string, Memory>()

function memoryOf(tenantId: string, provider: string): Memory {
  const key = `${tenantId}/${provider}`
  let memory = memories.get(key)
  if (!memory) {
    memory = { strangers: new Map(), unread: new Map(), rotation: 0 }
    memories.set(key, memory)
  }
  return memory
}

// ---------------------------------------------------------------------------------------------------- sessions

/** One engine call: the ready provider, its io (credential read once, on first use) and the tenant's memory. */
type Session = {
  provider: MessagingProvider
  io: HubIo
  memory: Memory
  requests: ProviderRequest[]
  identity(): Promise<ChatIdentity>
  people(): Promise<ChatPerson[]>
  conversations(): Promise<ChatConversation[]>
}

const fresh = <T>(cached: Cached<T> | undefined, ttl: number): cached is Cached<T> =>
  cached !== undefined && Date.now() - cached.at < ttl

/**
 * Runs `body` with the tenant's ready provider (DR315 naming what it lacks otherwise). No transaction is open while
 * the provider talks to its service; every value read from the vault is redacted from the error it may end with.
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
  const picked = await run(ctx, (trx) => pick(trx))
  const { provider } = picked
  const id = provider.manifest.id
  if (picked.reason !== null) fail('DR315', { provider: id, reason: picked.reason })
  const tool = `${id}_${verb}`
  const resolved: Resolved[] = []
  const secrets = new Map<string, Promise<string>>()
  const failure = (reason: string): never => fail('DR506', { provider: id, tool, reason })
  const io: HubIo = {
    config: picked.settings.config,
    secret: (name) => {
      if (!provider.manifest.secrets.some((secret) => secret.name === name)) {
        fail('DR501', { reason: `provider ${id} read secret ${name}, which its manifest does not name` })
      }
      // Once per engine call: a read that pages through people and conversations is one use, not ten.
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
  const memory = memoryOf(ctx.tenantId, id)
  const session: Session = {
    provider,
    io,
    memory,
    requests,
    identity: async () => {
      if (!fresh(memory.identity, IDENTITY_TTL_MS))
        memory.identity = { at: Date.now(), value: await provider.identity(io) }
      return memory.identity.value
    },
    people: async () => {
      if (!fresh(memory.people, PEOPLE_TTL_MS)) memory.people = { at: Date.now(), value: await provider.people(io) }
      return memory.people.value
    },
    conversations: async () => {
      if (!fresh(memory.conversations, CONVERSATIONS_TTL_MS)) {
        memory.conversations = { at: Date.now(), value: await provider.conversations(io) }
      }
      return memory.conversations.value
    },
  }
  try {
    return await body(session)
  } catch (err) {
    if (err instanceof DevRoundsError && resolved.length > 0) {
      const redact = redactor(resolved)
      throw new DevRoundsError(err.code, JSON.parse(redact(JSON.stringify(err.data) ?? 'null')))
    }
    throw err
  }
}

// -------------------------------------------------------------------------------------------------- shaping

function checkId(pattern: RegExp, path: string, value: string): string {
  if (!pattern.test(value)) fail('DR101', { path, reason: 'is not an id this provider uses' })
  return value
}

/** The provider before a session, for checking a request's ids without spending a database round trip on it. */
const providerFor = (ctx: TenantCtx) => run(ctx, async (trx) => (await pick(trx)).provider)

function directory(people: ChatPerson[]) {
  return {
    byId: new Map(people.map((p) => [p.id, p])),
    byHandle: new Map(people.map((p) => [p.handle, p])),
    names: new Map(people.map((p) => [p.id, p.name])),
  }
}

function labelOf(c: ChatConversation, me: ChatIdentity, people: ChatPerson[]): { label: string; image: string | null } {
  const { byId, byHandle } = directory(people)
  if (c.kind === 'dm') {
    const person = c.user === null ? undefined : byId.get(c.user)
    if (c.user === me.userId) return { label: `${person?.name ?? me.user} (you)`, image: person?.image ?? null }
    return { label: person?.name ?? c.user ?? 'Direct message', image: person?.image ?? null }
  }
  if (c.kind === 'group') {
    const others = c.members.filter((handle) => handle !== me.user)
    const names = others.map((handle) => byHandle.get(handle)?.name ?? handle)
    return { label: names.length > 0 ? names.join(', ') : (c.name ?? 'Group'), image: null }
  }
  return { label: c.kind === 'channel' ? `#${c.name ?? c.id}` : (c.name ?? c.id), image: null }
}

async function headOf(session: Session, id: string, fallbackName: string | null): Promise<ConversationHead> {
  const [me, people, conversations] = await Promise.all([session.identity(), session.people(), session.conversations()])
  const url = session.provider.openUrl(me, id)
  const known = conversations.find((c) => c.id === id)
  if (known) return { id, kind: known.kind, url, ...{ label: labelOf(known, me, people).label } }
  // A conversation the user is not listed in (a public channel opened by link): the service's name for it.
  return { id, kind: 'channel', label: fallbackName === null ? id : `#${fallbackName}`, url }
}

/**
 * `people` plus whoever `messages` were written by or mention that the directory leaves out, looked up one by one
 * (NAME_LOOKUPS per page) so the screen shows a name instead of an id. A failed lookup leaves that one an id: names
 * never fail a read.
 */
async function withStrangers(session: Session, people: ChatPerson[], messages: ChatMessage[]): Promise<ChatPerson[]> {
  const { provider, io, memory } = session
  const known = new Set(people.map((p) => p.id))
  const wanted = new Set<string>()
  for (const m of messages) {
    if (m.user !== null) wanted.add(m.user)
    for (const id of provider.render(m.text, new Map()).mentions) wanted.add(id)
  }
  const found: ChatPerson[] = []
  const ask: string[] = []
  for (const id of wanted) {
    if (known.has(id)) continue
    const cached = memory.strangers.get(id)
    if (fresh(cached, PEOPLE_TTL_MS)) {
      if (cached.value !== null) found.push(cached.value)
    } else if (provider.person && provider.personId.test(id) && ask.length < NAME_LOOKUPS) ask.push(id)
  }
  const looked = await Promise.all(
    ask.map(async (id) => {
      try {
        const person = (await provider.person?.(io, id)) ?? null
        memory.strangers.set(id, { at: Date.now(), value: person })
        return person
      } catch {
        return null
      }
    }),
  )
  return [...people, ...found, ...looked.filter((p): p is ChatPerson => p !== null)]
}

function present(
  provider: MessagingProvider,
  messages: ChatMessage[],
  me: ChatIdentity,
  people: ChatPerson[],
  inThread: boolean,
): MessageView[] {
  const { byId, names } = directory(people)
  return messages.map((m) => {
    const author = m.user === null ? undefined : byId.get(m.user)
    const { text, mentions } = provider.render(m.text, names)
    return {
      id: m.id,
      at: m.at,
      mine: m.user !== null && m.user === me.userId,
      author: author?.name ?? m.botName ?? (m.user === null ? 'App' : (names.get(m.user) ?? m.user)),
      image: author?.image ?? null,
      // A system post with no text and no file (a call that started) would be an empty row.
      text: text !== '' || m.files.length > 0 ? text : '(no text)',
      mentions: mentions.map((id) => ({ name: names.get(id) ?? id, me: id === me.userId })),
      files: m.files,
      replies: inThread ? 0 : m.replies,
      threadId: m.threadId,
      reactions: m.reactions.map((r) => ({
        name: r.name,
        count: r.count,
        mine: r.users.includes(me.userId),
        who: r.users.map((u) => names.get(u) ?? u),
      })),
      edited: m.edited,
    }
  })
}

// ------------------------------------------------------------------------------------------------------ reads

/** The sidebar: the conversations the user is in, channels by name, then DMs and group DMs by recent activity. */
export function listConversations(db: Kysely<Database>, vault: Vault, ctx: Ctx): Promise<ConversationList> {
  return withSession(db, vault, ctx, 'conversations', READ_MAX_REQUESTS, async (session) => {
    const [me, people, conversations] = await Promise.all([
      session.identity(),
      session.people(),
      session.conversations(),
    ])
    const row = (c: ChatConversation): ConversationRow => ({
      id: c.id,
      kind: c.kind,
      ...labelOf(c, me, people),
      unread: session.memory.unread.get(c.id) ?? 0,
    })
    const channels = conversations
      .filter((c) => c.kind === 'channel' || c.kind === 'private')
      .sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id))
    const known = new Set(people.map((p) => p.id))
    const directs = conversations
      .filter((c) => c.kind === 'group' || c.kind === 'dm')
      // A DM with a deactivated account or a bot has nobody to show, except the user's own notes.
      .filter((c) => c.kind === 'group' || c.user === me.userId || (c.user !== null && known.has(c.user)))
      .sort((a, b) => b.priority - a.priority)
      .slice(0, LISTED_DIRECTS)
    const self = people.find((p) => p.id === me.userId)
    return {
      provider: session.provider.manifest.id,
      me: { id: me.userId, name: self?.name ?? me.user, workspace: me.workspace },
      conversations: [...channels, ...directs].map(row),
    }
  })
}

export type DirectoryPerson = { id: string; handle: string; name: string; realName: string | null }
export type DirectoryChannel = { id: string; name: string; private: boolean }
export type MessagingDirectory = { people: DirectoryPerson[]; channels: DirectoryChannel[] }

/**
 * The workspace's people and the channels the user is in, by name (P5-T111, P5-T112): the PRs composer's destination
 * picker and "@" list, and the names the PR settings turn into ids. Same cached lists as the sidebar.
 */
export function messagingDirectory(db: Kysely<Database>, vault: Vault, ctx: Ctx): Promise<MessagingDirectory> {
  return withSession(db, vault, ctx, 'directory', READ_MAX_REQUESTS, async (session) => {
    const [people, conversations] = await Promise.all([session.people(), session.conversations()])
    return {
      people: people
        .map((p) => ({ id: p.id, handle: p.handle, name: p.name, realName: p.realName ?? null }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      channels: conversations
        .filter((c) => (c.kind === 'channel' || c.kind === 'private') && c.name !== null)
        .map((c) => ({ id: c.id, name: c.name as string, private: c.kind === 'private' }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }
  })
}

/** A conversation's latest page, or the page before message `before`, oldest first. A pure read: marking is `markRead`. */
export async function readConversation(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  conversation: string,
  before?: string,
): Promise<ConversationPage> {
  const checked = await providerFor(ctx)
  checkId(checked.conversationId, '/id', conversation)
  if (before !== undefined) checkId(checked.messageId, '/before', before)
  return withSession(db, vault, ctx, 'conversation', READ_MAX_REQUESTS, async (session) => {
    const { provider, io } = session
    const [me, people, state, page] = await Promise.all([
      session.identity(),
      session.people(),
      provider.readState(io, conversation),
      provider.history(io, conversation, { before, limit: PAGE_SIZE }),
    ])
    const messages = [...page].reverse()
    const newest = messages.at(-1)?.id
    const head = await headOf(session, conversation, state.name)
    return {
      conversation: head,
      messages: present(provider, messages, me, await withStrangers(session, people, messages), false),
      more: page.length >= PAGE_SIZE,
      unread:
        before === undefined &&
        newest !== undefined &&
        (state.lastRead === null || provider.compareIds(newest, state.lastRead) > 0),
    }
  })
}

/** One thread, its root first; a long one keeps its newest THREAD_LIMIT messages. */
export async function readThread(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  conversation: string,
  threadId: string,
): Promise<ThreadPage> {
  const checked = await providerFor(ctx)
  checkId(checked.conversationId, '/id', conversation)
  checkId(checked.messageId, '/thread', threadId)
  return withSession(db, vault, ctx, 'thread', READ_MAX_REQUESTS, async (session) => {
    const { provider, io } = session
    const [me, people, messages] = await Promise.all([
      session.identity(),
      session.people(),
      provider.thread(io, conversation, threadId, THREAD_LIMIT),
    ])
    const head = await headOf(session, conversation, null)
    return {
      conversation: head,
      threadId,
      messages: present(provider, messages, me, await withStrangers(session, people, messages), true),
    }
  })
}

// A conversation the credential cannot read (left, archived, a deactivated person's DM) is skipped by the feed instead
// of failing it; a token, scope or rate-limit error concerns every conversation and fails the feed.
async function skipGone<T>(call: Promise<T>): Promise<T | null> {
  try {
    return await call
  } catch (err) {
    if (err instanceof DevRoundsError && err.code === 'DR201') return null
    throw err
  }
}

async function computeFeed(session: Session): Promise<MessagingFeed> {
  const { provider, io, memory } = session
  const [me, people, conversations] = await Promise.all([session.identity(), session.people(), session.conversations()])
  // The strangers pages already named too: the feed spends its requests on unread state, not on names.
  const strangers = [...memory.strangers.values()].flatMap((c) => (c.value === null ? [] : [c.value]))
  const { byId, names } = directory([...people, ...strangers])
  const after = (id: string, lastRead: string | null) => lastRead === null || provider.compareIds(id, lastRead) > 0

  const directs = conversations.filter((c) => c.kind === 'dm' || c.kind === 'group')
  directs.sort((a, b) => b.priority - a.priority)
  const hot = directs.slice(0, FEED_HOT)
  const rest = directs.slice(FEED_HOT)
  const rotating =
    rest.length <= FEED_ROTATING
      ? rest
      : Array.from({ length: FEED_ROTATING }, (_, i) => rest[(memory.rotation + i) % rest.length])
  memory.rotation = rest.length === 0 ? 0 : (memory.rotation + FEED_ROTATING) % rest.length
  const check = new Map<string, ChatConversation>()
  for (const c of [...directs.filter((d) => (memory.unread.get(d.id) ?? 0) > 0), ...hot, ...rotating]) {
    if (check.size >= FEED_MAX_CHECKS) break
    check.set(c.id, c)
  }

  const unread = new Map<string, number>()
  // A DM rotated out of this feed keeps its count until it is checked again.
  for (const [id, count] of memory.unread) {
    if (!check.has(id) && directs.some((d) => d.id === id)) unread.set(id, count)
  }
  // One row per author per conversation: the newest message, the older ones counted in `more`.
  const rows = new Map<string, FeedItem>()
  const add = (m: ChatMessage, kind: FeedItem['kind'], where: string, url: string) => {
    const key = `${m.conversation}|${m.user ?? m.botName ?? ''}`
    const author = m.user === null ? (m.botName ?? 'App') : (names.get(m.user) ?? m.user)
    const item: FeedItem = {
      conversation: m.conversation,
      message: m.id,
      threadId: m.threadId,
      kind,
      where,
      author,
      image: m.user === null ? null : (byId.get(m.user)?.image ?? null),
      text: provider.render(m.text, names).text || '(attachment)',
      at: m.at,
      url,
      callUrl: provider.callLink(m.text),
      more: 0,
    }
    const prev = rows.get(key)
    if (prev === undefined) rows.set(key, item)
    else if (item.at > prev.at) rows.set(key, { ...item, more: prev.more + 1 })
    else prev.more += 1
  }

  for (const c of check.values()) {
    const state = await skipGone(provider.readState(io, c.id))
    // The service's count is only a cheap "nothing here": it lags and counts thread replies. What came after the
    // read state from someone else is what is unread (cx-env inbox()).
    if (state === null || state.unread === 0) continue
    const page = await skipGone(
      provider.history(io, c.id, { after: state.lastRead ?? undefined, limit: FEED_DIRECT_MESSAGES }),
    )
    const newer = (page ?? []).filter((m) => m.user !== me.userId && after(m.id, state.lastRead))
    if (newer.length === 0) continue
    unread.set(c.id, newer.length)
    const where = c.kind === 'group' ? 'Group message' : 'Direct message'
    for (const m of newer) add(m, 'direct', where, provider.openUrl(me, c.id))
  }

  const mentions = (await provider.mentions(io, me.userId, FEED_MENTIONS)).filter(
    (m) => !m.direct && m.user !== me.userId && m.conversation !== '',
  )
  const lastRead = new Map<string, string | null>()
  for (const m of mentions) {
    if (!lastRead.has(m.conversation)) {
      if (lastRead.size >= FEED_MENTION_CONVERSATIONS) continue
      lastRead.set(m.conversation, (await skipGone(provider.readState(io, m.conversation)))?.lastRead ?? null)
    }
    const seen = lastRead.get(m.conversation)
    // No read state (left, archived): nothing to call unread there.
    if (seen === null || seen === undefined || !after(m.id, seen)) continue
    unread.set(m.conversation, (unread.get(m.conversation) ?? 0) + 1)
    const where = `#${m.conversationName ?? m.conversation} · mentioned you`
    add(m, 'mention', where, m.permalink ?? provider.openUrl(me, m.conversation))
  }

  memory.unread = unread
  const items = [...rows.values()].sort((a, b) => b.at - a.at).slice(0, FEED_ITEMS)
  return {
    count: [...unread.values()].reduce((sum, n) => sum + n, 0),
    items,
    checkedAt: new Date().toISOString(),
  }
}

/**
 * Unread DMs and group DMs, and mentions in channels newer than the channel's read state: the notification dock's
 * source (P5-T23) and the sidebar's unread counts. The read state is the service's own, so reading in its app clears
 * it. Computed at most every FEED_TTL_MS per tenant; callers in between get the last one.
 */
export function readFeed(db: Kysely<Database>, vault: Vault, ctx: Ctx): Promise<MessagingFeed> {
  return withSession(db, vault, ctx, 'feed', FEED_MAX_REQUESTS, async (session) => {
    const { memory } = session
    if (fresh(memory.feed, FEED_TTL_MS)) return memory.feed.value
    memory.feeding ??= computeFeed(session)
      .then((feed) => {
        memory.feed = { at: Date.now(), value: feed }
        return feed
      })
      .finally(() => {
        memory.feeding = undefined
      })
    return memory.feeding
  })
}

// ----------------------------------------------------------------------------------------------------- writes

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
  verb: string,
  risk: ToolRisk,
  args: Record<string, unknown>,
  body: (session: Session) => Promise<T>,
): Promise<T> {
  const started = performance.now()
  const requests: ProviderRequest[] = []
  let provider: string | null = null
  let error: DevRoundsError | null = null
  try {
    return await withSession(
      db,
      vault,
      ctx,
      verb,
      READ_MAX_REQUESTS,
      (session) => {
        provider = session.provider.manifest.id
        return body(session)
      },
      requests,
    )
  } catch (err) {
    error = err instanceof DevRoundsError ? err : new DevRoundsError('DR501')
    throw err
  } finally {
    const id = provider ?? (await providerFor(ctx)).manifest.id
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

function checkText(provider: MessagingProvider, text: string): void {
  if (text.trim() === '') fail('DR101', { path: '/text', reason: 'is empty' })
  if (text.length > MAX_TEXT_CHARS) fail('DR101', { path: '/text', reason: `is longer than ${MAX_TEXT_CHARS}` })
  if (provider.pingsEveryone(text)) {
    fail('DR101', { path: '/text', reason: 'notifies everyone in the conversation, which the web view never sends' })
  }
}

/**
 * Posts `text` to a conversation, or into thread `threadId`, as the credential's owner. Also the call a later sender
 * makes (P5-T23: a pull request's review request), so the guards and the audit are the same for every message.
 */
export async function sendMessage(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  input: { conversation: string; text: string; threadId?: string },
): Promise<{ conversation: string; id: string }> {
  requireHuman(ctx, 'send a message')
  const checked = await providerFor(ctx)
  checkId(checked.conversationId, '/id', input.conversation)
  if (input.threadId !== undefined) checkId(checked.messageId, '/thread', input.threadId)
  checkText(checked, input.text)
  return audited(db, vault, ctx, 'send', 'publish-external', input, async ({ provider, io }) => ({
    conversation: input.conversation,
    id: (await provider.post(io, input.conversation, input.text, input.threadId ?? null)).id,
  }))
}

/** A piece of a composed message: text shown as typed (escaped for the service), or a person to mention by id. */
export type MessagePart = { text: string } | { mention: string }

/**
 * Posts a message the control plane composed (P5-T23: a pull request's review request) rather than one a person
 * typed: each line's parts are escaped or turned into mentions by the provider, so a title can never smuggle markup or
 * a broadcast in. Same guards and audit as sendMessage; the answer adds the message's link, null when the service
 * would not give one (the message is out either way).
 */
export async function publishMessage(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  input: { conversation: string; lines: MessagePart[][] } | { person: string; lines: MessagePart[][] },
): Promise<{ conversation: string; id: string; url: string | null }> {
  requireHuman(ctx, 'send a message')
  const checked = await providerFor(ctx)
  if ('person' in input) {
    checkId(checked.personId, '/person', input.person)
    if (checked.direct === undefined) fail('DR315', { provider: checked.manifest.id, reason: 'it cannot open a DM' })
  } else checkId(checked.conversationId, '/conversation', input.conversation)
  const text = input.lines
    .map((line) =>
      line
        .map((part) =>
          'mention' in part
            ? checked.mention(checkId(checked.personId, '/mentions', part.mention))
            : checked.escape(part.text),
        )
        .join(''),
    )
    .filter((line) => line.trim() !== '')
    .join('\n')
  checkText(checked, text)
  return audited(db, vault, ctx, 'send', 'publish-external', input, async ({ provider, io }) => {
    // A person: the DM with them, opened when there is none yet (provider checked above).
    const conversation =
      'person' in input
        ? await (provider.direct as NonNullable<typeof provider.direct>)(io, input.person)
        : input.conversation
    const { id } = await provider.post(io, conversation, text, null)
    let url: string | null = null
    try {
      url = await provider.permalink(io, conversation, id)
    } catch {
      // The link is only for the screen; a failure here must not read as a failed post.
    }
    return { conversation, id, url }
  })
}

/** Replaces the text of one of the user's own messages (DR457 for anyone else's, checked before the service is asked). */
export async function editMessage(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  input: { conversation: string; message: string; text: string },
): Promise<{ conversation: string; id: string }> {
  requireHuman(ctx, 'edit a message')
  const checked = await providerFor(ctx)
  checkId(checked.conversationId, '/id', input.conversation)
  checkId(checked.messageId, '/message', input.message)
  checkText(checked, input.text)
  return audited(db, vault, ctx, 'edit', 'publish-external', input, async (session) => {
    const { provider, io } = session
    // The service refuses someone else's message anyway, but a workspace admin's token may edit anyone's: this keeps
    // the screen from ever doing it (cx-env ownMessage).
    const [me, message] = await Promise.all([
      session.identity(),
      provider.message(io, input.conversation, input.message),
    ])
    if (message === null) fail('DR201', { kind: 'message', key: input.message })
    if (message.user !== me.userId) {
      fail('DR457', { message: input.message, conversation: input.conversation })
    }
    await provider.edit(io, input.conversation, input.message, input.text)
    return { conversation: input.conversation, id: input.message }
  })
}

/** Deletes one of the user's own messages (DR457 for anyone else's, checked before the service is asked). */
export async function deleteMessage(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  input: { conversation: string; message: string },
): Promise<{ ok: true }> {
  requireHuman(ctx, 'delete a message')
  const checked = await providerFor(ctx)
  checkId(checked.conversationId, '/id', input.conversation)
  checkId(checked.messageId, '/message', input.message)
  return audited(db, vault, ctx, 'delete', 'publish-external', input, async (session) => {
    const { provider, io } = session
    // As editMessage: an admin's token could delete anyone's message, the screen never does (cx-env ownMessage).
    const [me, message] = await Promise.all([
      session.identity(),
      provider.message(io, input.conversation, input.message),
    ])
    if (message === null) fail('DR201', { kind: 'message', key: input.message })
    if (message.user !== me.userId) fail('DR457', { message: input.message, conversation: input.conversation })
    await provider.remove(io, input.conversation, input.message)
    return { ok: true as const }
  })
}

/** A message's link in the service's own app, for the screen's "copy link". A read: no audit row. */
export async function messageLink(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  input: { conversation: string; message: string },
): Promise<{ url: string }> {
  const checked = await providerFor(ctx)
  checkId(checked.conversationId, '/id', input.conversation)
  checkId(checked.messageId, '/message', input.message)
  return withSession(db, vault, ctx, 'permalink', READ_MAX_REQUESTS, async ({ provider, io }) => ({
    url: await provider.permalink(io, input.conversation, input.message),
  }))
}

// The screen refuses a bigger file before reading it (cx-env SLK_UPLOAD_MAX); this is the same limit, server side.
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024

/**
 * Shares one file in a conversation, or in thread `threadId`, with `comment` as its message text. The screen sends a
 * message's files one by one, the text with the first.
 */
export async function uploadFile(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  input: { conversation: string; name: string; data: Uint8Array; threadId?: string; comment?: string },
): Promise<{ ok: true }> {
  requireHuman(ctx, 'upload a file')
  const checked = await providerFor(ctx)
  checkId(checked.conversationId, '/id', input.conversation)
  if (input.threadId !== undefined) checkId(checked.messageId, '/thread', input.threadId)
  if (input.data.length === 0) fail('DR101', { path: '/data', reason: 'is empty' })
  if (input.data.length > MAX_UPLOAD_BYTES) fail('DR101', { path: '/data', reason: 'is over 20 MB' })
  const comment = input.comment?.trim() ?? ''
  if (comment !== '') checkText(checked, comment)
  // The audit digests what was shared and where, never the bytes.
  const args = { conversation: input.conversation, threadId: input.threadId, name: input.name, size: input.data.length }
  return audited(db, vault, ctx, 'upload', 'publish-external', args, async ({ provider, io }) => {
    await provider.upload(
      io,
      input.conversation,
      { name: input.name, data: input.data },
      { threadId: input.threadId ?? null, comment: comment === '' ? null : comment },
    )
    return { ok: true as const }
  })
}

/** Adds or removes the user's reaction `name` on a message; asking for the state it already has is not an error. */
export async function reactToMessage(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  input: { conversation: string; message: string; name: string; add: boolean },
): Promise<{ ok: true }> {
  requireHuman(ctx, 'react to a message')
  const checked = await providerFor(ctx)
  checkId(checked.conversationId, '/id', input.conversation)
  checkId(checked.messageId, '/message', input.message)
  if (!checked.reactionName.test(input.name)) fail('DR101', { path: '/name', reason: 'is not a reaction name' })
  const verb = input.add ? 'react' : 'unreact'
  return audited(db, vault, ctx, verb, 'publish-external', input, async ({ provider, io }) => {
    await provider.react(io, input.conversation, input.message, input.name, input.add)
    return { ok: true as const }
  })
}

/**
 * Forwards a message to another conversation: its link, after the comment when there is one, which the service
 * shows as the quoted message (a user token has no share call, cx-env forward()).
 */
export async function forwardMessage(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  input: { conversation: string; message: string; target: string; comment?: string },
): Promise<{ conversation: string; id: string }> {
  requireHuman(ctx, 'forward a message')
  const checked = await providerFor(ctx)
  checkId(checked.conversationId, '/id', input.conversation)
  checkId(checked.messageId, '/message', input.message)
  checkId(checked.conversationId, '/target', input.target)
  const comment = input.comment?.trim() ?? ''
  if (comment !== '') checkText(checked, comment)
  return audited(db, vault, ctx, 'forward', 'publish-external', input, async ({ provider, io }) => {
    const link = await provider.permalink(io, input.conversation, input.message)
    const posted = await provider.post(io, input.target, comment === '' ? link : `${comment}\n${link}`, null)
    return { conversation: input.target, id: posted.id }
  })
}

/**
 * Moves the user's read state of a conversation to `message` (the screen showed it). Forward only: an older message
 * than the current read state would mark newer ones unread again, so it is left as is.
 */
export async function markRead(
  db: Kysely<Database>,
  vault: Vault,
  ctx: Ctx,
  input: { conversation: string; message: string },
): Promise<{ ok: true }> {
  requireHuman(ctx, 'mark a conversation read')
  const checked = await providerFor(ctx)
  checkId(checked.conversationId, '/id', input.conversation)
  checkId(checked.messageId, '/message', input.message)
  return audited(db, vault, ctx, 'mark', 'write-internal', input, async ({ provider, io, memory }) => {
    const state = await provider.readState(io, input.conversation)
    if (state.lastRead === null || provider.compareIds(input.message, state.lastRead) > 0) {
      await provider.mark(io, input.conversation, input.message)
    }
    // The feed stops counting what was just read, without waiting for its next run.
    memory.unread.delete(input.conversation)
    if (memory.feed) {
      const items = memory.feed.value.items.filter(
        (item) => item.conversation !== input.conversation || provider.compareIds(item.message, input.message) > 0,
      )
      const count = [...memory.unread.values()].reduce((sum, n) => sum + n, 0)
      memory.feed = { at: memory.feed.at, value: { ...memory.feed.value, items, count } }
    }
    return { ok: true as const }
  })
}
