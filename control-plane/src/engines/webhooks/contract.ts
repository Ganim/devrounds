import type { TObject } from '@sinclair/typebox'
import type { PullRequestCi, PullRequestReview, PullRequestState } from '../../db/schema.ts'
import type { HubIo } from '../hub/contract.ts'
import type { ProviderManifest } from '../manifest.ts'

// The webhook engine's contracts (P4 design §2.G 35). Two kinds of provider take part, both under providers/:
//
// - A relay (`WebhookRelay`) is where the code host delivers. The control plane is never reachable from the internet,
//   so it pulls from the relay over outbound HTTPS with a relay token from the vault and acknowledges what it stored.
//   The relay is a dumb, untrusted queue: it may check signatures to drop noise, but nothing it says is believed.
// - A source (`WebhookSource`) is the code host: it verifies a delivery's signature on the raw body with the webhook
//   secret from the vault, and reads the delivery into a `SourceEvent`, the engine's one shape for every host. A
//   source with `reconcile` also reads the host's current state of a repository, so a delivery the relay lost is made
//   up for (engines/webhooks/reconcile.ts).
//
// The engine owns everything between: dedup by delivery id, the stored delivery, the pull request state and the
// routing of events to flows through triggers (intake.ts, triggers.ts). A source never writes to the database; it
// only describes. Adding a code host is a source under providers/<id>/, listed in engines/registry.ts; adding a relay
// product is a relay there too. Neither changes the engine.

export const WEBHOOKS_ENGINE = 'webhooks'
export const WEBHOOKS_CONTRACT = 1

/** One delivery as the relay kept it: the code host's headers and its raw body, byte for byte. */
export type RelayDelivery = {
  // The relay's id for it, given back in the ack.
  id: string
  // The source that sent it (a WebhookSource id).
  source: string
  receivedAt: string
  headers: Record<string, string>
  body: Buffer
}

export type WebhookRelay = {
  manifest: ProviderManifest
  // Settings (providers.config): the relay's address, never a secret.
  configSchema: TObject
  defaults: Record<string, unknown>
  notReady?(config: Record<string, unknown>): string | null
  // At most `limit` deliveries not yet acknowledged, oldest first. The same delivery may come again until acked.
  pull(io: HubIo, limit: number): Promise<RelayDelivery[]>
  // Forgets deliveries the control plane stored (or decided to drop).
  ack(io: HubIo, ids: string[]): Promise<void>
}

/**
 * What a webhook does not carry and the reconciliation reads from the host's review graph (P5-T78, the cx-env pull
 * request row): kody's verdict, unresolved threads by who opened them, the people behind the human review, the checks
 * failing on the head and when its last commit was made. `firstAt` (P5-T75) is when its first commit was written: the
 * card's start on the Métricas screen for a pull request no DevRounds task ran (details stored before it lack it).
 */
export type ReviewDetail = {
  kody: 'approved' | 'changes' | 'commented' | 'pending'
  threads: { kody: number; human: number }
  reviewers: { approved: string[]; changes: string[] }
  failing: string[]
  headAt: string | null
  firstAt?: string | null
}

/** What an event tells of one pull request; a field left out is not told by this event and stays as it was. */
export type PullUpdate = {
  number: number
  title?: string
  state?: PullRequestState
  draft?: boolean
  headRef?: string
  headSha?: string
  baseRef?: string
  mergeable?: boolean | null
  // The host requires the branch to take its base before merging; null when the host has not worked it out yet.
  behind?: boolean | null
  // Every label name the pull request has now (a replace, not a change).
  labels?: string[]
  // The pull request's https page on the host.
  url?: string
  review?: PullRequestReview
  // Check suites of `suitesSha`: each suite's result, or null to forget one (cancelled, superseded). `replace` means
  // the list is the whole set for that head (the reconciliation read it), not one suite's news.
  suites?: { sha: string; results: Record<string, PullRequestCi | null>; replace?: boolean }
  // The host's own last-change time of the pull request; an older one never overwrites a newer state.
  sourceUpdatedAt?: string
  // When it merged and its merge commit (40 hex), on a merged pull request: what the correction loop measures from
  // and reverts (flows/correction.ts).
  mergedAt?: string
  mergeCommitSha?: string
  // When the host created the pull request (ISO 8601): the start of PR → merge on the Métricas screen.
  openedAt?: string
  // Replaces the stored detail whole (only the reconciliation reads it).
  detail?: ReviewDetail
}

/** One inline review comment on a pull request, as the code host last told it. */
export type ReviewComment = {
  // The host's id of the comment, stable across edits.
  id: string
  number: number
  author: string
  body: string
  path: string | null
  // When the host says it was written, and last changed (ISO 8601); an edit older than the stored one is ignored.
  createdAt: string
  updatedAt: string
}

/** What an installation of the code host's app looks like after this event. */
export type InstallationUpdate = {
  installationId: number
  account?: string
  permissions?: Record<string, string>
  events?: string[]
  // `set` replaces the list, `add` and `remove` change it.
  repos?: { set?: string[]; add?: string[]; remove?: string[] }
  suspended?: boolean
  removed?: boolean
}

/** A delivery read by its source: what the engine stores, applies and routes. */
export type SourceEvent = {
  deliveryId: string
  event: string
  action: string | null
  // `owner/name`, when the event belongs to one repository.
  repo: string | null
  pulls: PullUpdate[]
  // Inline review comments the event created or edited (a patrol's review_comments source reads them, P4-T22).
  comments?: ReviewComment[]
  installation?: InstallationUpdate
  // Flat string fields a trigger filters on and a flow gets as input (with the pull request's own, intake.ts).
  fields: Record<string, string>
}

/** A pull request as the engine knows it, for a source's reconciliation to compare with the host. */
export type KnownPull = {
  number: number
  state: PullRequestState
  headSha: string | null
  sourceUpdatedAt: string | null
  ciSuites: Record<string, PullRequestCi>
  // Null while the host has not said whether it merges cleanly: the source asks again (F-0051).
  mergeable: boolean | null
  detail: ReviewDetail | null
}

export type WebhookSource = {
  // A provider id: its settings and secrets are that provider's (granted to it), e.g. the code host's hub provider.
  id: string
  // Vault name of the webhook secret, granted to provider `id`.
  secret: string
  // True when `signature` headers sign `body` with `secret`; constant time.
  verify(body: Buffer, headers: Record<string, string>, secret: string): boolean
  // The host's delivery id, or null when the headers carry none (such a delivery is dropped).
  deliveryId(headers: Record<string, string>): string | null
  // The event a verified delivery is. Never throws on an unknown event: it comes back with no pulls.
  parse(headers: Record<string, string>, body: unknown): SourceEvent
  // The events that bring `known` (the engine's open pull requests of `repo`) up to the host's state, each with a
  // delivery id derived from the state it describes. Omitted: the host is never reconciled.
  reconcile?(io: HubIo, repo: string, known: KnownPull[]): Promise<SourceEvent[]>
  // When each pull request's first commit was written (ISO), by number; a number the host does not answer is left out.
  // Read-only; the reconciliation backfills merged pull requests with it (P5-T75).
  firstCommits?(io: HubIo, repo: string, numbers: number[]): Promise<Map<number, string>>
  // The code host's app DevRounds is installed as, when it has one: its manifest (the whole grant, pinned by a test of
  // the provider), and what the host says it registered and installed, for `devrounds vcs app`.
  app?: SourceApp
}

export type SourceApp = {
  permissions: Readonly<Record<string, string>>
  events: readonly string[]
  // The manifest to register the app with, its webhook pointed at `webhookUrl` (the relay).
  manifest(opts: { name: string; url: string; webhookUrl: string }): unknown
  // Where `permissions` differ from the manifest's: what they add or raise, what they lack.
  drift(permissions: Record<string, string>): { extra: string[]; missing: string[] }
  // The app as the host registered it. Needs the app's own credentials (config and secrets of the provider).
  registered(io: HubIo): Promise<{ slug: string; permissions: Record<string, string>; events: string[] }>
}
