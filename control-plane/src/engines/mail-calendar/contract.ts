import type { TObject } from '@sinclair/typebox'
import type { HubIo } from '../hub/contract.ts'
import type { ProviderManifest } from '../manifest.ts'

// The mail-calendar engine's contract (P5-T25): one person's mailbox and calendar, read from the web and written only by
// a human member's click. One engine for both because one consent and one credential serve both (a mail and calendar
// suite grants them together), and the dock reads them side by side; the provider declares `mail` and `calendar`.
//
// The credential is an OAuth login of a person, made in the browser (an authorization code with PKCE whose redirect
// lands on the control plane, engines/mail-calendar/service.ts): the refresh token is kept in the vault, the access
// token only in this process. The OAuth client's id and redirect are settings (`devrounds provider set
// mail-calendar/<id> --config ...`), its secret a vault secret granted to the provider. Adding a provider is a module
// under providers/<id>/ listed in engines/registry.ts; the engine never names a vendor.

export const MAIL_CALENDAR_ENGINE = 'mail-calendar'
export const MAIL_CALENDAR_CONTRACT = 1

/** What a token answer gave: the access token and its end, and the refresh token when the service sent one. */
export type OAuthGrant = {
  accessToken: string
  // Epoch ms.
  expiresAt: number
  refreshToken: string | null
  refreshExpiresAt: number | null
  scopes: string[]
}

/** A refresh the service refused for good (revoked, expired): only a new consent helps. */
export type RefreshOutcome = { grant: OAuthGrant } | { rejected: string }

/** A folder of the mailbox: one of the provider's fixed ones, or a label the person made. */
export type MailBox = { id: string; name: string; kind: 'system' | 'label' }

/** One row of a mail list: a conversation, its people by display name (the last sender first). */
export type MailThreadRow = {
  id: string
  subject: string
  from: string
  snippet: string
  at: number
  unread: boolean
  starred: boolean
  inbox: boolean
  count: number
}

export type MailPage = { threads: MailThreadRow[]; next: string | null; estimate: number }

/** One message of an open conversation, as plain text (HTML is never shown, only its text). */
export type MailMessage = {
  id: string
  from: string
  fromEmail: string
  to: string
  cc: string
  at: number
  text: string
  // `id`: the attachment's place in the message, unique within it (two files may share a name).
  attachments: { id: string; name: string; size: number }[]
  unread: boolean
}

export type MailThread = {
  id: string
  subject: string
  // The conversation in the service's own app.
  url: string
  unread: boolean
  starred: boolean
  inbox: boolean
  messages: MailMessage[]
}

/** What a reply needs of the conversation: who to answer and the headers that thread it. */
export type ReplyBase = {
  to: string[]
  cc: string[]
  subject: string
  messageId: string | null
  references: string | null
}

export type CalendarEvent = {
  id: string
  title: string
  start: number
  end: number
  // An all-day entry: start and end at the calendar's midnight, end exclusive.
  allDay: boolean
  // The video room of the event, or a https link typed as its location; the dock's "join call".
  meetUrl: string | null
  htmlLink: string | null
  organizer: string | null
  attendees: number
  location: string | null
  // The person's own answer (accepted, tentative, needsAction), null when they organize it or are not listed.
  response: string | null
  description: string | null
}

export const MAIL_CHANGES = ['read', 'unread', 'archive', 'inbox', 'star', 'unstar'] as const
export type MailChange = (typeof MAIL_CHANGES)[number]

/**
 * Where a provider reaches its service: the hub's io (settings, vault, bounded HTTP) with the access token of this call,
 * and `unauthorized`, which a provider calls on a refused access token, so the engine refreshes it and asks once more.
 */
export type MailIo = HubIo & { token: string; unauthorized(): never }

export type MailCalendarProvider = {
  manifest: ProviderManifest
  // Settings (providers.config): the OAuth client id and redirect, the service addresses; never a secret.
  configSchema: TObject
  defaults: Record<string, unknown>
  // What the settings lack before a consent can start (DR315), naming the command that fixes it.
  notReady(config: Record<string, unknown>): string | null
  // Vault names: the OAuth client's secret (a human sets it) and the login's refresh token (the consent writes it).
  clientSecret: string
  refreshSecret: string
  // What the consent asks for; a grant missing one of them is refused.
  scopes: string[]
  // Checks of ids that reach the service from a request; DR101 for one that cannot be the provider's.
  threadId: RegExp
  boxId: RegExp
  eventId: RegExp

  /** The browser address of the consent page, with PKCE S256 and `state`. */
  consentUrl(config: Record<string, unknown>, input: { state: string; challenge: string; redirectUri: string }): string
  /** Trades the code the redirect brought for a grant. */
  exchangeCode(io: HubIo, input: { code: string; verifier: string; redirectUri: string }): Promise<OAuthGrant>
  /** A new access token for a refresh token, or why the service refused the login for good. */
  refresh(io: HubIo, refreshToken: string): Promise<RefreshOutcome>

  /** The address of the account the token belongs to. */
  account(io: MailIo): Promise<string>
  boxes(io: MailIo): Promise<MailBox[]>
  /** One page of conversations of a box, the person's search ANDed to it; `page` is the service's own cursor. */
  threads(io: MailIo, input: { box: string; search: string; page: string | null; limit: number }): Promise<MailPage>
  /** The unread conversations the dock counts (the main inbox only, never promotions). */
  unread(io: MailIo, limit: number): Promise<MailPage>
  thread(io: MailIo, id: string): Promise<MailThread>
  modify(io: MailIo, id: string, change: MailChange): Promise<void>
  replyBase(io: MailIo, id: string, me: string, all: boolean): Promise<ReplyBase>
  /** Sends a plain-text reply into the conversation; the service's id of the sent message. */
  send(io: MailIo, id: string, base: ReplyBase, text: string): Promise<string>
  /** Forwards the conversation's newest message to `to` as plain text, the note on top; the sent message's id. */
  forward(io: MailIo, id: string, to: string[], text: string): Promise<string>
  /** Events of the person's main calendar between two instants (epoch ms), cancelled and declined ones left out. */
  events(io: MailIo, from: number, to: number, limit: number): Promise<CalendarEvent[]>
}
