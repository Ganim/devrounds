import { Type } from '@sinclair/typebox'
import type { HttpAnswer, HubIo } from '../../engines/hub/contract.ts'
import {
  type CalendarEvent,
  MAIL_CALENDAR_CONTRACT,
  MAIL_CALENDAR_ENGINE,
  type MailBox,
  type MailCalendarProvider,
  type MailChange,
  type MailIo,
  type MailMessage,
  type MailThreadRow,
  type OAuthGrant,
  type ReplyBase,
} from '../../engines/mail-calendar/contract.ts'
import { fail } from '../../errors/error.ts'
import { statusReason } from '../http-errors.ts'

// Gmail and Google Calendar as the mail-calendar engine's provider, ported from cx-env (src/hub/integrations/google.ts).
//
// The OAuth client is the person's own "Desktop app" client of a Google Cloud project, with the Gmail and Calendar
// APIs enabled: setting `client_id` (public) and vault secret `google-client-secret` (Google calls a Desktop client's
// secret non-confidential; it is kept like any credential anyway). The redirect is the control plane's own loopback
// route, which a Desktop client accepts on any port and path without registering it. The consent screen must be "In
// production": in "Testing" Google ends the refresh token after 7 days.
//
// Scopes: gmail.modify (read, labels, send; nothing here deletes or trashes), calendar.readonly and
// meetings.space.readonly (Meet records, asked now so a later reader of past calls needs no second consent). Every
// write is a person's click (service.ts): read/unread, archive, star, reply.
//
// The addresses are settings only so tests can point them at a local fake; the defaults are Google's.

const CLIENT_SECRET = 'google-client-secret'
const REFRESH_SECRET = 'google-refresh'
const SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/meetings.space.readonly',
]
export const DEFAULT_REDIRECT_URI = 'http://127.0.0.1:4992/api/mail-calendar/consent/callback'
const DEFAULTS = {
  redirect_uri: DEFAULT_REDIRECT_URI,
  auth_url: 'https://accounts.google.com/o/oauth2/v2/auth',
  oauth_url: 'https://oauth2.googleapis.com',
  gmail_url: 'https://gmail.googleapis.com/gmail/v1/users/me',
  calendar_url: 'https://www.googleapis.com/calendar/v3',
}
// The dock's inbox: the Primary tab, unread (Promotions and Updates would keep the bubble up forever).
const UNREAD_QUERY = 'in:inbox is:unread category:primary'
// The fixed folders, as Gmail search (the person's own search is ANDed to it). A user label is listed by its id.
const SYSTEM_BOXES: Record<string, { name: string; query: string }> = {
  inbox: { name: 'Inbox', query: 'in:inbox' },
  unread: { name: 'Unread', query: 'in:inbox is:unread' },
  starred: { name: 'Starred', query: 'is:starred' },
  // Gmail's Primary tab (the V2 screen's "Principal"): empty on accounts with the tabs off.
  primary: { name: 'Primary', query: 'in:inbox category:primary' },
  sent: { name: 'Sent', query: 'in:sent' },
  all: { name: 'All mail', query: '' },
}
const CHANGES: Record<MailChange, { addLabelIds?: string[]; removeLabelIds?: string[] }> = {
  read: { removeLabelIds: ['UNREAD'] },
  unread: { addLabelIds: ['UNREAD'] },
  archive: { removeLabelIds: ['INBOX'] },
  inbox: { addLabelIds: ['INBOX'] },
  star: { addLabelIds: ['STARRED'] },
  unstar: { removeLabelIds: ['STARRED'] },
}
const MAX_SEARCH = 300
const MAX_TEXT = 100_000
const MAX_DESCRIPTION = 1500

type Json = Record<string, unknown>

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const setting = (config: Record<string, unknown>, key: keyof typeof DEFAULTS) =>
  String(config[key] ?? DEFAULTS[key]).replace(/\/+$/, '')

function header(headers: unknown, name: string): string {
  const list = Array.isArray(headers) ? (headers as Json[]) : []
  return str(list.find((h) => str(h.name).toLowerCase() === name.toLowerCase())?.value)
}

/** `Ana <a@b.com>` as `Ana`; a bare address stays as is. */
const senderName = (from: string) =>
  from
    .replace(/\s*<[^>]+>\s*$/, '')
    .replace(/^"|"$/g, '')
    .trim() || from
const emailOf = (from: string) => (/<([^>]+)>\s*$/.exec(from)?.[1] ?? from).trim()
const unescapeSnippet = (s: string) =>
  s
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
/** A header value outside ASCII as an RFC 2047 encoded word (a subject with accents). */
const mimeWord = (s: string) =>
  /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`
/** A header value with no line break: a crafted subject or address never adds a header of its own. */
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ')
const labelsOf = (m: Json): string[] => (Array.isArray(m.labelIds) ? m.labelIds.map(String) : [])

function mimeParts(payload: unknown): Json[] {
  const parts: Json[] = []
  const walk = (p: unknown) => {
    if (typeof p !== 'object' || p === null) return
    parts.push(p as Json)
    for (const child of Array.isArray((p as Json).parts) ? ((p as Json).parts as unknown[]) : []) walk(child)
  }
  walk(payload)
  return parts
}

const partData = (p: Json) => str((p.body as Json | undefined)?.data)
const decode = (p: Json) => Buffer.from(partData(p), 'base64url').toString('utf8')

/** A message's readable text: the first text/plain part, else the text/html one stripped of its tags. */
function messageText(payload: unknown): string {
  const parts = mimeParts(payload)
  const plain = parts.find((p) => p.mimeType === 'text/plain' && partData(p) !== '')
  if (plain) return decode(plain)
  const html = parts.find((p) => p.mimeType === 'text/html' && partData(p) !== '')
  if (!html) return ''
  return decode(html)
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * One request to a Google API. A refused access token goes back to the engine (it refreshes and asks once more); a
 * missing item is DR201; a rate limit DR323; an API not enabled in the client's project names the fix.
 */
async function api(io: MailIo, method: 'GET' | 'POST', url: string, body?: unknown): Promise<Json> {
  const answer: HttpAnswer = await io.http({
    method,
    url,
    headers: { authorization: `Bearer ${io.token}` },
    ...(body === undefined ? {} : { body }),
  })
  if (answer.status === 401) io.unauthorized()
  const error = (answer.body as { error?: Json } | null)?.error
  const message = typeof error === 'object' && error !== null ? str(error.message).replace(/\s+/g, ' ') : ''
  if (answer.status === 429) fail('DR323', { provider: 'google', seconds: answer.retryAfterS ?? 30 })
  if (answer.status === 403) {
    // "Gmail API has not been used in project 123 before or it is disabled": the Cloud project lacks the API.
    const disabled = /(\w+(?: \w+)?) API has not been used|(\w+(?: \w+)?) API .*is disabled/.exec(message)
    if (disabled) {
      return io.failure(
        `the ${disabled[1] ?? disabled[2]} API is not enabled in the OAuth client's Google Cloud project; enable it in the console's API library`,
      )
    }
    if (/insufficient|scope/i.test(message)) {
      return io.failure('the login lacks a scope this needs; a human member connects the account again')
    }
  }
  if (answer.status === 404) fail('DR201', { kind: 'mail item', key: new URL(url).pathname.split('/').at(-1) ?? '' })
  if (answer.status >= 400) {
    return io.failure(message === '' ? statusReason(answer.status, answer.body) : `HTTP ${answer.status}: ${message}`)
  }
  return (typeof answer.body === 'object' && answer.body !== null ? answer.body : {}) as Json
}

async function tokenCall(io: HubIo, form: Record<string, string>): Promise<{ status: number; body: Json }> {
  const answer = await io.http({ method: 'POST', url: `${setting(io.config, 'oauth_url')}/token`, form })
  const body = (typeof answer.body === 'object' && answer.body !== null ? answer.body : {}) as Json
  return { status: answer.status, body }
}

// An OAuth error's code and Google's own words for it, never a token.
const oauthError = (body: Json, status: number) =>
  typeof body.error === 'string'
    ? `${body.error}${typeof body.error_description === 'string' ? `: ${body.error_description.slice(0, 200)}` : ''}`
    : `HTTP ${status}`

function grantOf(io: HubIo, body: Json, now: number): OAuthGrant {
  const accessToken = str(body.access_token)
  if (accessToken === '') return io.failure('the token answer has no access_token')
  const seconds = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null)
  const refreshToken = str(body.refresh_token) || null
  const refreshIn = seconds(body.refresh_token_expires_in)
  return {
    accessToken,
    expiresAt: now + (seconds(body.expires_in) ?? 3600) * 1000,
    refreshToken,
    // Only for a consent screen in "Testing" or a time-limited grant.
    refreshExpiresAt: refreshToken === null || refreshIn === null ? null : now + refreshIn * 1000,
    scopes: str(body.scope).split(/\s+/).filter(Boolean),
  }
}

async function threadRow(io: MailIo, id: string): Promise<MailThreadRow> {
  const t = await api(
    io,
    'GET',
    `${setting(io.config, 'gmail_url')}/threads/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`,
  )
  const messages = (Array.isArray(t.messages) ? t.messages : []) as Json[]
  const last = messages.at(-1)
  const headersOf = (m: Json | undefined) => (m?.payload as Json | undefined)?.headers
  const people = [...new Set(messages.map((m) => senderName(header(headersOf(m), 'From'))).reverse())].filter(Boolean)
  const any = (label: string) => messages.some((m) => labelsOf(m).includes(label))
  return {
    id,
    subject: header(headersOf(messages[0]), 'Subject') || '(no subject)',
    from: people.slice(0, 3).join(', '),
    snippet: unescapeSnippet(str(last?.snippet)),
    at: Number(last?.internalDate) || 0,
    unread: any('UNREAD'),
    starred: any('STARRED'),
    inbox: any('INBOX'),
    count: messages.length,
  }
}

async function threadPage(
  io: MailIo,
  params: Record<string, string>,
): Promise<{ threads: MailThreadRow[]; next: string | null; estimate: number }> {
  const list = await api(io, 'GET', `${setting(io.config, 'gmail_url')}/threads?${new URLSearchParams(params)}`)
  const ids = ((Array.isArray(list.threads) ? list.threads : []) as Json[]).map((t) => str(t.id)).filter(Boolean)
  const threads = await Promise.all(ids.map((id) => threadRow(io, id)))
  return { threads, next: str(list.nextPageToken) || null, estimate: Number(list.resultSizeEstimate) || 0 }
}

/** Splits an address list on commas outside quotes (`"Souza, Ana" <a@b.com>, c@d.com`). */
const addresses = (v: string) =>
  v
    .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map((x) => x.trim())
    .filter(Boolean)

function eventOf(e: Json): CalendarEvent | null {
  if (e.status === 'cancelled') return null
  // Working location, focus time and out of office are the calendar's own bookkeeping, not meetings.
  if (['workingLocation', 'focusTime', 'outOfOffice'].includes(str(e.eventType))) return null
  const attendees = (Array.isArray(e.attendees) ? e.attendees : []) as Json[]
  const self = attendees.find((a) => a.self === true)
  if (self?.responseStatus === 'declined') return null
  const s = (e.start ?? {}) as Json
  const f = (e.end ?? {}) as Json
  // An all-day entry has `date` (YYYY-MM-DD, end exclusive): kept as that date's UTC midnight, drawn by its date.
  const allDay = str(s.dateTime) === '' && /^\d{4}-\d{2}-\d{2}$/.test(str(s.date))
  const start = allDay ? Date.parse(`${str(s.date)}T00:00:00Z`) : Date.parse(str(s.dateTime))
  const end = allDay ? Date.parse(`${str(f.date)}T00:00:00Z`) : Date.parse(str(f.dateTime))
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  const video = (((e.conferenceData as Json | undefined)?.entryPoints ?? []) as Json[]).find(
    (p) => p.entryPointType === 'video',
  )
  const location = str(e.location).trim()
  const organizer = (e.organizer ?? {}) as Json
  const https = (v: string) => (v.startsWith('https://') ? v : null)
  return {
    id: str(e.id),
    title: str(e.summary) || '(no title)',
    start,
    end,
    allDay,
    meetUrl:
      https(str(e.hangoutLink)) ?? https(str(video?.uri)) ?? (/^https:\/\/\S+$/.test(location) ? location : null),
    htmlLink: https(str(e.htmlLink)),
    organizer: organizer.self === true ? null : str(organizer.displayName) || str(organizer.email) || null,
    attendees: attendees.length,
    location: location || null,
    response: str(self?.responseStatus) || null,
    description:
      str(e.description)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .trim()
        .slice(0, MAX_DESCRIPTION) || null,
  }
}

export const googleMailCalendar: MailCalendarProvider = {
  manifest: {
    id: 'google',
    engine: MAIL_CALENDAR_ENGINE,
    version: '1.0.0',
    contract: MAIL_CALENDAR_CONTRACT,
    capabilities: ['mail', 'calendar'],
    // The refresh token is written by the consent, not by a human: optional, so a provider list never asks for it.
    secrets: [{ name: CLIENT_SECRET }, { name: REFRESH_SECRET, optional: true }],
    tools: [],
  },
  configSchema: Type.Object(
    {
      client_id: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9._-]{1,200}\\.apps\\.googleusercontent\\.com$' })),
      redirect_uri: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
      auth_url: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
      oauth_url: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
      gmail_url: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
      calendar_url: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    },
    { additionalProperties: false },
  ),
  defaults: DEFAULTS,
  notReady: (config) =>
    config.client_id === undefined
      ? 'no OAuth client id is set: devrounds provider set mail-calendar/google --config client_id=<id>.apps.googleusercontent.com'
      : null,
  clientSecret: CLIENT_SECRET,
  refreshSecret: REFRESH_SECRET,
  scopes: SCOPES,
  threadId: /^[A-Za-z0-9]{6,40}$/,
  boxId: /^(inbox|unread|starred|primary|sent|all|Label_[0-9]{1,30})$/,
  eventId: /^[A-Za-z0-9_-]{1,200}$/,

  consentUrl(config, { state, challenge, redirectUri }) {
    return `${setting(config, 'auth_url')}?${new URLSearchParams({
      client_id: String(config.client_id),
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPES.join(' '),
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      // A refresh token, and a new one on every consent (Google sends it only on the first one otherwise).
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
    })}`
  },
  async exchangeCode(io, { code, verifier, redirectUri }) {
    const now = Date.now()
    const { status, body } = await tokenCall(io, {
      client_id: String(io.config.client_id),
      client_secret: await io.secret(CLIENT_SECRET),
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    })
    if (status >= 400 || typeof body.error === 'string') return io.failure(oauthError(body, status))
    return grantOf(io, body, now)
  },
  async refresh(io, refreshToken) {
    const now = Date.now()
    const { status, body } = await tokenCall(io, {
      client_id: String(io.config.client_id),
      client_secret: await io.secret(CLIENT_SECRET),
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    })
    // invalid_grant: revoked at the account, the password changed, or a "Testing" consent screen's 7 days ran out.
    if (body.error === 'invalid_grant') return { rejected: oauthError(body, status) }
    if (status >= 400 || typeof body.error === 'string') return io.failure(oauthError(body, status))
    return { grant: grantOf(io, body, now) }
  },

  async account(io) {
    const profile = await api(io, 'GET', `${setting(io.config, 'gmail_url')}/profile`)
    return str(profile.emailAddress) || io.failure('the profile has no address')
  },
  async boxes(io) {
    const system: MailBox[] = Object.entries(SYSTEM_BOXES).map(([id, box]) => ({
      id,
      name: box.name,
      kind: 'system',
    }))
    const body = await api(io, 'GET', `${setting(io.config, 'gmail_url')}/labels`)
    const labels = ((Array.isArray(body.labels) ? body.labels : []) as Json[])
      .filter((l) => l.type === 'user' && /^Label_[0-9]{1,30}$/.test(str(l.id)))
      .map((l): MailBox => ({ id: str(l.id), name: str(l.name) || str(l.id), kind: 'label' }))
      .sort((a, b) => a.name.localeCompare(b.name))
    return [...system, ...labels]
  },
  threads(io, { box, search, page, limit }) {
    const system = SYSTEM_BOXES[box]
    const q = [system?.query ?? '', search.trim().slice(0, MAX_SEARCH)].filter(Boolean).join(' ')
    return threadPage(io, {
      maxResults: String(limit),
      ...(q === '' ? {} : { q }),
      ...(system === undefined ? { labelIds: box } : {}),
      ...(page !== null && /^[\w-]{1,200}$/.test(page) ? { pageToken: page } : {}),
    })
  },
  unread(io, limit) {
    return threadPage(io, { maxResults: String(limit), q: UNREAD_QUERY })
  },
  async thread(io, id) {
    const t = await api(io, 'GET', `${setting(io.config, 'gmail_url')}/threads/${id}?format=full`)
    const messages = (Array.isArray(t.messages) ? t.messages : []) as Json[]
    const any = (label: string) => messages.some((m) => labelsOf(m).includes(label))
    const headersOf = (m: Json | undefined) => (m?.payload as Json | undefined)?.headers
    return {
      id,
      subject: header(headersOf(messages[0]), 'Subject') || '(no subject)',
      url: `https://mail.google.com/mail/u/0/#all/${id}`,
      unread: any('UNREAD'),
      starred: any('STARRED'),
      inbox: any('INBOX'),
      messages: messages.map((m): MailMessage => {
        const h = headersOf(m)
        const from = header(h, 'From')
        return {
          id: str(m.id),
          from: senderName(from),
          fromEmail: emailOf(from),
          to: header(h, 'To'),
          cc: header(h, 'Cc'),
          at: Number(m.internalDate) || 0,
          text: messageText(m.payload).slice(0, MAX_TEXT),
          attachments: mimeParts(m.payload)
            .filter((p) => str(p.filename) !== '')
            .map((p, i) => ({
              id: str(p.partId) || String(i),
              name: str(p.filename),
              size: Number((p.body as Json | undefined)?.size) || 0,
            })),
          unread: labelsOf(m).includes('UNREAD'),
        }
      }),
    }
  },
  async modify(io, id, change) {
    await api(io, 'POST', `${setting(io.config, 'gmail_url')}/threads/${id}/modify`, CHANGES[change])
  },
  async replyBase(io, id, me, all) {
    const wanted = ['From', 'Reply-To', 'To', 'Cc', 'Subject', 'Message-ID', 'References']
    const t = await api(
      io,
      'GET',
      `${setting(io.config, 'gmail_url')}/threads/${id}?format=metadata&${wanted.map((h) => `metadataHeaders=${h}`).join('&')}`,
    )
    const messages = (Array.isArray(t.messages) ? t.messages : []) as Json[]
    const headersOf = (m: Json | undefined) => (m?.payload as Json | undefined)?.headers
    const mine = (a: string) => emailOf(a).toLowerCase() === me.toLowerCase()
    // The newest message someone else sent; a conversation of only the person's own mails answers its last one's To.
    const theirs = [...messages].reverse().find((m) => !mine(header(headersOf(m), 'From')))
    const base = theirs ?? messages.at(-1)
    if (base === undefined) fail('DR201', { kind: 'mail item', key: id })
    const h = headersOf(base)
    const to = theirs ? [header(h, 'Reply-To') || header(h, 'From')] : addresses(header(h, 'To'))
    const same = (a: string, b: string) => emailOf(a).toLowerCase() === emailOf(b).toLowerCase()
    const cc = all
      ? [...addresses(header(h, 'To')), ...addresses(header(h, 'Cc'))]
          .filter((a) => !mine(a))
          .filter((a, i, list) => !to.some((x) => same(x, a)) && list.findIndex((x) => same(x, a)) === i)
      : []
    return {
      to: to.filter(Boolean),
      cc,
      subject: header(headersOf(messages[0]), 'Subject'),
      messageId: header(h, 'Message-ID') || null,
      references: header(h, 'References') || null,
    }
  },
  async send(io, id, base: ReplyBase, text) {
    const subject = /^re:/i.test(base.subject) ? base.subject : `Re: ${base.subject}`
    const mime = [
      `To: ${oneLine(base.to.join(', '))}`,
      ...(base.cc.length > 0 ? [`Cc: ${oneLine(base.cc.join(', '))}`] : []),
      `Subject: ${mimeWord(oneLine(subject))}`,
      ...(base.messageId
        ? [
            `In-Reply-To: ${oneLine(base.messageId)}`,
            `References: ${oneLine([base.references, base.messageId].filter(Boolean).join(' '))}`,
          ]
        : []),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(text, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n'),
    ].join('\r\n')
    const sent = await api(io, 'POST', `${setting(io.config, 'gmail_url')}/messages/send`, {
      raw: Buffer.from(mime, 'utf8').toString('base64url'),
      threadId: id,
    })
    return str(sent.id) || io.failure('the send answer has no id')
  },
  // cx-env's mail-forward (hub google.ts `mailForward`): the newest message's headers and text under the note, sent in
  // the same conversation. Plain text only: the screen never shows a mail's HTML, so it never forwards it either.
  async forward(io, id, to, text) {
    const t = await api(io, 'GET', `${setting(io.config, 'gmail_url')}/threads/${id}?format=full`)
    const last = ((Array.isArray(t.messages) ? t.messages : []) as Json[]).at(-1)
    if (last === undefined) fail('DR201', { kind: 'mail item', key: id })
    const h = (last.payload as Json | undefined)?.headers
    const subject = header(h, 'Subject')
    const meta: [string, string][] = [
      ['De', header(h, 'From')],
      ['Data', header(h, 'Date')],
      ['Assunto', subject],
      ['Para', header(h, 'To')],
      ...(header(h, 'Cc') ? [['Cc', header(h, 'Cc')] as [string, string]] : []),
    ]
    const quoted = meta.map(([k, v]) => `${k}: ${v}`).join('\n')
    const plain = `${text}\n\n---------- Mensagem encaminhada ---------\n${quoted}\n\n${messageText(last.payload)}`
    const messageId = header(h, 'Message-ID')
    const mime = [
      `To: ${oneLine(to.join(', '))}`,
      `Subject: ${mimeWord(oneLine(/^(fwd?|enc):/i.test(subject) ? subject : `Fwd: ${subject}`))}`,
      ...(messageId
        ? [
            `In-Reply-To: ${oneLine(messageId)}`,
            `References: ${oneLine([header(h, 'References'), messageId].filter(Boolean).join(' '))}`,
          ]
        : []),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(plain, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n'),
    ].join('\r\n')
    const sent = await api(io, 'POST', `${setting(io.config, 'gmail_url')}/messages/send`, {
      raw: Buffer.from(mime, 'utf8').toString('base64url'),
      threadId: id,
    })
    return str(sent.id) || io.failure('the send answer has no id')
  },
  async events(io, from, to, limit) {
    const params = new URLSearchParams({
      timeMin: new Date(from).toISOString(),
      timeMax: new Date(to).toISOString(),
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: String(limit),
    })
    const body = await api(io, 'GET', `${setting(io.config, 'calendar_url')}/calendars/primary/events?${params}`)
    return ((Array.isArray(body.items) ? body.items : []) as Json[]).flatMap((e) => eventOf(e) ?? [])
  },
}
