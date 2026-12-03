import type { TObject } from '@sinclair/typebox'
import type { HubIo } from '../hub/contract.ts'
import type { ProviderManifest } from '../manifest.ts'

// The messaging engine's contract (P5-T05): a team chat workspace read and written by a human member from the web, as
// the person who owns the credential. The provider adapts one chat service; the engine (service.ts) picks the ready
// provider, caches the workspace's directory, computes the unread/mention feed and audits every write.
//
// The credential is a user token (one person's), not an app's: what the screen shows is that person's conversations
// and what it sends goes out under their name. Its settings live in the providers table (`devrounds provider set
// messaging/<id> --config ...`), its secret is granted to its id (`devrounds secret grant <name> --provider <id>`).
// Adding one is a module under providers/<id>/ listed in engines/registry.ts; the engine never names a vendor.

export const MESSAGING_ENGINE = 'messaging'
export const MESSAGING_CONTRACT = 1

/** Who the credential belongs to. */
export type ChatIdentity = { workspace: string; workspaceId: string; user: string; userId: string }

/** A person of the workspace; bots and deactivated accounts are left out by the provider. */
export type ChatPerson = { id: string; handle: string; name: string; image: string | null; realName?: string | null }

export type ConversationKind = 'channel' | 'private' | 'dm' | 'group'

/**
 * A conversation the credential's user is in. `user` is the other person of a 1:1 DM; `members` the handles a group
 * DM's name lists, when the service gives them; `priority` the service's own ranking of recent activity (higher first).
 */
export type ChatConversation = {
  id: string
  kind: ConversationKind
  name: string | null
  user: string | null
  members: string[]
  priority: number
}

export type ChatReaction = { name: string; count: number; users: string[] }

/**
 * One message as the service stores it. `id` orders messages in time inside a conversation (compareIds); `threadId` is
 * its thread's root id when it has or is in a thread; `text` is the service's own markup, made plain by `render`.
 */
export type ChatMessage = {
  id: string
  conversation: string
  at: number
  user: string | null
  botName: string | null
  text: string
  threadId: string | null
  replies: number
  files: string[]
  reactions: ChatReaction[]
  edited: boolean
}

/** A message that mentions the user, found by search, with its conversation's name and kind as the search gives them. */
export type ChatMention = ChatMessage & { conversationName: string | null; direct: boolean; permalink: string | null }

/** The user's read state of one conversation: the id of the last message read, and the service's unread count when it has one. */
export type ChatReadState = { lastRead: string | null; unread: number | null; name: string | null }

export type MessagingProvider = {
  manifest: ProviderManifest
  // Settings (providers.config): addresses and names, never a secret.
  configSchema: TObject
  defaults: Record<string, unknown>
  // What the tenant's settings still lack (DR315).
  notReady?(config: Record<string, unknown>): string | null
  // Checks of ids and names that reach the service from a request; DR101 for one that cannot be the provider's.
  conversationId: RegExp
  messageId: RegExp
  reactionName: RegExp
  /** Orders two message ids of one conversation: negative when `a` is older. */
  compareIds(a: string, b: string): number
  /** True when `text` would notify everyone in a conversation; the engine refuses to send it. */
  pingsEveryone(text: string): boolean
  /** `text` (the service's markup) as plain text, people written `@Name`, and the ids of the people it mentions. */
  render(text: string, names: ReadonlyMap<string, string>): { text: string; mentions: string[] }
  /** Where the conversation opens in the service's own app. */
  openUrl(identity: ChatIdentity, conversation: string): string
  // A person's id, checked before it is written into a message as a mention.
  personId: RegExp
  /** `text` with the service's markup characters escaped, so it reads as typed (a title with <, > or &). */
  escape(text: string): string
  /** The markup that mentions person `id` (notifies them). */
  mention(id: string): string
  /**
   * The call room a message invites to (a huddle or a meeting link in its text), or null: the notification dock's
   * "join call". `text` is the service's own markup.
   */
  callLink(text: string): string | null

  identity(io: HubIo): Promise<ChatIdentity>
  people(io: HubIo): Promise<ChatPerson[]>
  /**
   * One person by id, whoever they are: one `people` leaves out (deactivated, a bot, Slackbot, someone of another
   * workspace in a shared channel). Null when the service does not know the id. Only to name an author or a mention.
   */
  person?(io: HubIo, id: string): Promise<ChatPerson | null>
  conversations(io: HubIo): Promise<ChatConversation[]>
  readState(io: HubIo, conversation: string): Promise<ChatReadState>
  /** Newest first: the latest `limit` messages, or the ones before `before` (exclusive), or after `after` (exclusive). */
  history(
    io: HubIo,
    conversation: string,
    page: { before?: string; after?: string; limit: number },
  ): Promise<ChatMessage[]>
  /** A thread's messages, its root first. */
  thread(io: HubIo, conversation: string, threadId: string, limit: number): Promise<ChatMessage[]>
  /** One message (a thread reply too), or null when it is gone. */
  message(io: HubIo, conversation: string, id: string): Promise<ChatMessage | null>
  /** Messages that mention user `userId`, newest first. */
  mentions(io: HubIo, userId: string, limit: number): Promise<ChatMention[]>
  permalink(io: HubIo, conversation: string, id: string): Promise<string>

  /** The DM conversation with person `id`, opened when there is none yet (a review request sent to a person, P5-T112). */
  direct?(io: HubIo, person: string): Promise<string>
  post(io: HubIo, conversation: string, text: string, threadId: string | null): Promise<{ id: string }>
  edit(io: HubIo, conversation: string, id: string, text: string): Promise<void>
  /** Deletes message `id`; DR457 when the service refuses (someone else's). */
  remove(io: HubIo, conversation: string, id: string): Promise<void>
  /** Shares a file in the conversation (in thread `threadId` when given), `comment` as its message text. */
  upload(
    io: HubIo,
    conversation: string,
    file: { name: string; data: Uint8Array },
    options: { threadId: string | null; comment: string | null },
  ): Promise<void>
  react(io: HubIo, conversation: string, id: string, name: string, add: boolean): Promise<void>
  /** Moves the user's read state of the conversation to `id`. */
  mark(io: HubIo, conversation: string, id: string): Promise<void>
}
