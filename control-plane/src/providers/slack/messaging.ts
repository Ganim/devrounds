import { Type } from '@sinclair/typebox'
import type { HubIo } from '../../engines/hub/contract.ts'
import { baseUrlProblem } from '../../engines/hub/http.ts'
import {
  type ChatConversation,
  type ChatMention,
  type ChatMessage,
  type ChatPerson,
  MESSAGING_CONTRACT,
  MESSAGING_ENGINE,
  type MessagingProvider,
} from '../../engines/messaging/contract.ts'
import { fail } from '../../errors/error.ts'
import { statusReason } from '../http-errors.ts'

// Slack's Web API as the messaging engine's provider, ported from cx-env (src/hub/integrations/slack-client.ts and
// slack.ts). The credential is vault secret `slack-token`, a USER token (`xoxp-`), as in cx-env: messages go out as
// the person, not as a bot, and the conversations listed are theirs (DMs included, which a bot never sees). It is
// sent as Bearer, never in a URL. Scopes the screen uses:
//   read:  channels:read groups:read im:read mpim:read, channels:history groups:history im:history mpim:history,
//          users:read, search:read (the mention feed)
//   write: chat:write (send, edit, delete, forward), files:write (attachments), reactions:write,
//          channels:write groups:write im:write mpim:write (conversations.mark, the read state)
// A token without one of them reads fine everywhere else; the call that needs it fails with DR506 naming the scope
// (Slack's `needed`), never silently.
//
// Reads are GET with the arguments in the query (Slack accepts it, and the audit keeps URLs without their query);
// writes are POST with a JSON body, which those methods accept. `url` is a setting only so tests can point it at a
// local fake; the default is Slack's.

const SECRET = 'slack-token'
// An upload's bytes may be up to the screen's 20 MB: more than the hub's default wait (cx-env waits 120 s too).
const UPLOAD_TIMEOUT_MS = 120_000
const DEFAULT_URL = 'https://slack.com/api'
// Slack's page size for its list methods and how many pages one listing reads: 1000 people or conversations. A cursor
// that never ends (a Slack bug, a huge workspace) stops here instead of spending the call's request budget.
const PAGE_LIMIT = 200
export const MAX_PAGES = 5

// Errors that mean the token itself is no good, whatever the call.
const TOKEN_ERRORS = new Set([
  'invalid_auth',
  'not_authed',
  'token_revoked',
  'token_expired',
  'account_inactive',
  'no_permission',
])
// A raw broadcast ping (<!channel>, <!here>, <!everyone>): the screen never notifies a whole conversation.
const BROADCAST = /<!(channel|here|everyone)\b[^>]*>/i
const TS = /^\d{1,12}\.\d{1,9}$/
// Where a message's call link may point for the dock's "join call": a Slack huddle, or the meeting services people
// paste. Any other link stays a plain link.
const CALL_HOSTS = ['slack.com', 'meet.google.com', 'zoom.us', 'teams.microsoft.com', 'whereby.com']

type Json = Record<string, unknown>
type Params = Record<string, string | number | boolean | undefined>

/** Slack's `needed` scope list, kept only when it reads as scope names (it goes into an error the screen shows). */
function scopesOf(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.replace(/\s+/g, '') : ''
  return /^[a-z][a-z0-9:._,-]{0,119}$/.test(s) ? s : 'a scope Slack did not name'
}

/**
 * One Web API call. Slack answers 200 with `ok: false` for most errors; those that concern one conversation or
 * message become DR201 (the screen shows "not found", not a provider failure), a rate limit DR323 with Slack's wait,
 * the rest DR506 with Slack's error code, which names what was wrong and nothing of the request.
 */
async function call(io: HubIo, method: string, params: Params, write: boolean | 'form' = false): Promise<Json> {
  const token = await io.secret(SECRET)
  const base = String(io.config.url ?? DEFAULT_URL).replace(/\/+$/, '')
  const defined = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined))
  const query = new URLSearchParams(Object.entries(defined).map(([k, v]) => [k, String(v)]))
  const headers = { authorization: `Bearer ${token}` }
  const answer = await io.http(
    write === 'form'
      ? { method: 'POST', url: `${base}/${method}`, headers, form: Object.fromEntries(query) }
      : write
        ? { method: 'POST', url: `${base}/${method}`, headers, body: defined }
        : { method: 'GET', url: `${base}/${method}?${query}`, headers },
  )
  const body = (answer.body ?? {}) as Json
  if (answer.status === 429 || body.error === 'ratelimited') {
    fail('DR323', { provider: 'slack', seconds: answer.retryAfterS ?? 30 })
  }
  if (answer.status >= 400) return io.failure(statusReason(answer.status, answer.body))
  if (body.ok === true) return body
  const error = typeof body.error === 'string' ? body.error.slice(0, 80) : 'no error code'
  if (TOKEN_ERRORS.has(error)) {
    return io.failure(`Slack refused the token (${error}); set a new value of vault secret ${SECRET}`)
  }
  if (error === 'missing_scope') return io.failure(`the token lacks scope ${scopesOf(body.needed)}`)
  if (error === 'channel_not_found') fail('DR201', { kind: 'conversation', key: String(params.channel ?? '') })
  if (error === 'message_not_found' || error === 'thread_not_found') {
    fail('DR201', { kind: 'message', key: String(params.ts ?? params.timestamp ?? '') })
  }
  if (error === 'cant_update_message' || error === 'edit_window_closed' || error === 'cant_delete_message') {
    fail('DR457', { message: String(params.ts ?? ''), conversation: String(params.channel ?? '') })
  }
  return io.failure(`${method} answered ${error}`)
}

async function paged(io: HubIo, method: string, key: string, params: Params): Promise<Json[]> {
  const out: Json[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = await call(io, method, { ...params, limit: PAGE_LIMIT, cursor })
    out.push(...((Array.isArray(body[key]) ? body[key] : []) as Json[]))
    const next = (body.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor
    if (typeof next !== 'string' || next === '') break
    cursor = next
  }
  return out
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
const https = (v: unknown): string | null => (typeof v === 'string' && v.startsWith('https://') ? v : null)

function toMessage(m: Json, conversation: string): ChatMessage {
  const files = Array.isArray(m.files) ? (m.files as Json[]) : []
  const reactions = Array.isArray(m.reactions) ? (m.reactions as Json[]) : []
  const ts = String(m.ts ?? '')
  return {
    id: ts,
    conversation,
    at: Math.round(Number(ts) * 1000),
    user: str(m.user),
    // An app's or integration's post has no user: its own name instead.
    botName: str((m.bot_profile as Json | undefined)?.name) ?? str(m.username),
    text: typeof m.text === 'string' ? m.text : '',
    threadId: str(m.thread_ts),
    replies: typeof m.reply_count === 'number' ? m.reply_count : 0,
    files: files.map((f) => String(f.title ?? f.name ?? 'file')),
    reactions: reactions.flatMap((r) =>
      typeof r.name === 'string'
        ? [
            {
              name: r.name,
              count: typeof r.count === 'number' ? r.count : 0,
              users: Array.isArray(r.users) ? r.users.filter((u): u is string => typeof u === 'string') : [],
            },
          ]
        : [],
    ),
    edited: typeof m.edited === 'object' && m.edited !== null,
  }
}

const messagesOf = (body: Json, conversation: string) =>
  ((Array.isArray(body.messages) ? body.messages : []) as Json[]).map((m) => toMessage(m, conversation))

function toConversation(c: Json): ChatConversation | null {
  const id = str(c.id)
  if (id === null || c.is_user_deleted === true) return null
  const name = str(c.name)
  const kind = c.is_im === true ? 'dm' : c.is_mpim === true ? 'group' : c.is_private === true ? 'private' : 'channel'
  // `mpdm-ana--bia--eu-1` lists the handles of a group DM, the user's own included.
  const members =
    kind === 'group' && name?.startsWith('mpdm-')
      ? name
          .replace(/^mpdm-/, '')
          .replace(/-\d+$/, '')
          .split('--')
      : []
  return {
    id,
    kind,
    name,
    user: kind === 'dm' ? str(c.user) : null,
    members,
    priority: typeof c.priority === 'number' ? c.priority : 0,
  }
}

function toPerson(u: Json): ChatPerson | null {
  const id = str(u.id)
  // Active humans only: bots, app users, deactivated accounts and Slackbot left out (cx-env users()).
  if (id === null || u.deleted === true || u.is_bot === true || u.is_app_user === true || id === 'USLACKBOT') {
    return null
  }
  return anyPerson(id, u)
}

/** A person's name and picture, whatever kind of account it is: for naming an author `people` left out. */
function anyPerson(id: string, u: Json): ChatPerson {
  const profile = (u.profile ?? {}) as Json
  const handle = String(u.name ?? '')
  const name =
    str(String(profile.display_name ?? '').trim()) ?? str(String(profile.real_name ?? u.real_name ?? '').trim())
  const real = str(String(profile.real_name ?? u.real_name ?? '').trim())
  return { id, handle, name: name ?? handle, image: https(profile.image_72), realName: real }
}

const MENTION = /<@([UW][A-Z0-9]+)(?:\|([^>]+))?>/g

export const slackMessaging: MessagingProvider = {
  manifest: {
    id: 'slack',
    engine: MESSAGING_ENGINE,
    version: '1.0.0',
    contract: MESSAGING_CONTRACT,
    capabilities: ['conversations', 'post', 'react', 'edit', 'delete', 'upload', 'mentions'],
    secrets: [{ name: SECRET }],
    tools: [],
  },
  configSchema: Type.Object(
    { url: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })) },
    { additionalProperties: false },
  ),
  defaults: { url: DEFAULT_URL },
  conversationId: /^[CGD][A-Z0-9]{1,20}$/,
  messageId: TS,
  reactionName: /^[a-z0-9_+'-]{1,100}(::skin-tone-[2-6])?$/,
  compareIds(a, b) {
    // A ts is seconds.micro as text; Number() would lose the last digits of the fraction.
    const [as, af = ''] = a.split('.')
    const [bs, bf = ''] = b.split('.')
    const width = Math.max(af.length, bf.length)
    const left = BigInt(as || '0') * 10n ** BigInt(width) + BigInt(af.padEnd(width, '0') || '0')
    const right = BigInt(bs || '0') * 10n ** BigInt(width) + BigInt(bf.padEnd(width, '0') || '0')
    return left < right ? -1 : left > right ? 1 : 0
  },
  pingsEveryone: (text) => BROADCAST.test(text),
  render(text, names) {
    const mentions = [...new Set([...text.matchAll(MENTION)].map((m) => m[1]))]
    const plain = text
      .replace(MENTION, (_, id: string, label?: string) => `@${names.get(id) ?? label ?? id}`)
      .replace(/<#[CG][A-Z0-9]+\|([^>]*)>/g, '#$1')
      .replace(/<!(here|channel|everyone)[^>]*>/g, '@$1')
      .replace(/<!subteam\^[A-Z0-9]+\|?([^>]*)>/g, '$1')
      .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2 ($1)')
      .replace(/<(https?:[^>]+)>/g, '$1')
      .replace(/<mailto:[^|>]+\|([^>]+)>/g, '$1')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
    return { text: plain, mentions }
  },
  openUrl: (identity, conversation) =>
    `https://slack.com/app_redirect?${new URLSearchParams({ channel: conversation, team: identity.workspaceId })}`,
  personId: /^[UW][A-Z0-9]{2,20}$/,
  // Slack's three control characters (api.slack.com/reference/surfaces/formatting#escaping), cx-env prSlackEscape.
  escape: (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  mention: (id) => `<@${id}>`,
  callLink(text) {
    // A huddle shows as a link to its room; a meeting as a link typed or pasted into the message (cx-env call-tabs.ts).
    for (const match of text.matchAll(/<(https:[^|>\s]+)(?:\|[^>]*)?>|(https:\/\/[^\s<>|]+)/g)) {
      const url = URL.parse(match[1] ?? match[2])
      if (url && CALL_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
        if (url.hostname.endsWith('slack.com') && !url.pathname.includes('/huddle')) continue
        return url.toString()
      }
    }
    return null
  },

  async identity(io) {
    const b = await call(io, 'auth.test', {})
    return {
      workspace: String(b.team ?? ''),
      workspaceId: String(b.team_id ?? ''),
      user: String(b.user ?? ''),
      userId: String(b.user_id ?? ''),
    }
  },
  async people(io) {
    return (await paged(io, 'users.list', 'members', {})).flatMap((u) => toPerson(u) ?? [])
  },
  async person(io, id) {
    try {
      const b = await call(io, 'users.info', { user: id })
      return anyPerson(id, (b.user ?? {}) as Json)
    } catch (err) {
      // An id Slack does not know (a deleted guest of another workspace) stays unnamed; any other error is the call's.
      if (
        /answered (user_not_found|user_not_visible)$/.test(
          String((err as { data?: { reason?: unknown } }).data?.reason ?? ''),
        )
      ) {
        return null
      }
      throw err
    }
  },
  async conversations(io) {
    const all = await paged(io, 'users.conversations', 'channels', {
      types: 'public_channel,private_channel,mpim,im',
      exclude_archived: true,
    })
    return all.flatMap((c) => toConversation(c) ?? [])
  },
  async readState(io, conversation) {
    const b = await call(io, 'conversations.info', { channel: conversation })
    const c = (b.channel ?? {}) as Json
    const unread =
      typeof c.unread_count_display === 'number'
        ? c.unread_count_display
        : typeof c.unread_count === 'number'
          ? c.unread_count
          : null
    // A never-read conversation's `last_read` is "0000000000.000000".
    const lastRead =
      typeof c.last_read === 'string' && TS.test(c.last_read) && Number(c.last_read) > 0 ? c.last_read : null
    return { lastRead, unread, name: str(c.name) }
  },
  async history(io, conversation, { before, after, limit }) {
    // `latest` and `oldest` are exclusive unless `inclusive` is set, which is what a page boundary wants.
    const b = await call(io, 'conversations.history', { channel: conversation, latest: before, oldest: after, limit })
    return messagesOf(b, conversation)
  },
  async thread(io, conversation, threadId, limit) {
    return messagesOf(
      await call(io, 'conversations.replies', { channel: conversation, ts: threadId, limit }),
      conversation,
    )
  },
  async message(io, conversation, id) {
    // conversations.replies answers for any ts of a thread, and for a message with no thread too.
    const b = await call(io, 'conversations.replies', {
      channel: conversation,
      ts: id,
      latest: id,
      oldest: id,
      inclusive: true,
      limit: 1,
    })
    return messagesOf(b, conversation).find((m) => m.id === id) ?? null
  },
  async mentions(io, userId, limit) {
    const b = await call(io, 'search.messages', {
      query: `<@${userId}>`,
      count: limit,
      sort: 'timestamp',
      sort_dir: 'desc',
    })
    const matches = ((b.messages as Json | undefined)?.matches ?? []) as Json[]
    return matches.map((m): ChatMention => {
      const channel = (m.channel ?? {}) as Json
      return {
        ...toMessage(m, String(channel.id ?? '')),
        conversationName: str(channel.name),
        direct: channel.is_im === true || channel.is_mpim === true,
        permalink: https(m.permalink),
      }
    })
  },
  async permalink(io, conversation, id) {
    const b = await call(io, 'chat.getPermalink', { channel: conversation, message_ts: id })
    return https(b.permalink) ?? io.failure('chat.getPermalink gave no link')
  },

  async direct(io, person) {
    const b = await call(io, 'conversations.open', { users: person }, true)
    return str(((b.channel ?? {}) as Json).id) ?? io.failure('conversations.open gave no channel')
  },
  async post(io, conversation, text, threadId) {
    const b = await call(
      io,
      'chat.postMessage',
      { channel: conversation, text, thread_ts: threadId ?? undefined, unfurl_links: true },
      true,
    )
    return { id: str(b.ts) ?? io.failure('chat.postMessage gave no ts') }
  },
  async edit(io, conversation, id, text) {
    await call(io, 'chat.update', { channel: conversation, ts: id, text }, true)
  },
  async remove(io, conversation, id) {
    await call(io, 'chat.delete', { channel: conversation, ts: id }, true)
  },
  async upload(io, conversation, file, { threadId, comment }) {
    // Slack's external upload (cx-env SlackClient.upload): reserve a URL, send the bytes there, then share the file
    // into the conversation. The two API methods take a form, not JSON.
    const reserved = await call(
      io,
      'files.getUploadURLExternal',
      { filename: file.name, length: file.data.length },
      'form',
    )
    const url = reserved.upload_url
    const fileId = str(reserved.file_id)
    // The token never goes to the upload URL: Slack signs it, and it is another host.
    if (typeof url !== 'string' || baseUrlProblem(url) !== null || fileId === null) {
      return io.failure('files.getUploadURLExternal gave no usable upload URL')
    }
    const sent = await io.http({ method: 'POST', url, bytes: file.data, timeoutMs: UPLOAD_TIMEOUT_MS })
    if (sent.status >= 400) return io.failure(`the file upload answered ${statusReason(sent.status, sent.body)}`)
    await call(
      io,
      'files.completeUploadExternal',
      {
        files: JSON.stringify([{ id: fileId, title: file.name }]),
        channel_id: conversation,
        thread_ts: threadId ?? undefined,
        initial_comment: comment ?? undefined,
      },
      'form',
    )
  },
  async react(io, conversation, id, name, add) {
    try {
      await call(io, add ? 'reactions.add' : 'reactions.remove', { channel: conversation, timestamp: id, name }, true)
    } catch (err) {
      // Already there, or already gone: what the person asked for is the state now (a double click, two tabs).
      const reason = String((err as { data?: { reason?: unknown } }).data?.reason ?? '')
      if (!/answered (already_reacted|no_reaction)$/.test(reason)) throw err
    }
  },
  async mark(io, conversation, id) {
    await call(io, 'conversations.mark', { channel: conversation, ts: id }, true)
  },
}
