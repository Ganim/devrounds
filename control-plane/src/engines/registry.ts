import { fail } from '../errors/error.ts'
import { anthropicApi } from '../providers/anthropic-api/provider.ts'
import { anthropicPolish } from '../providers/anthropic-api/speech.ts'
import { claudeCode } from '../providers/claude-code/provider.ts'
import { cloudflareAiSpeech } from '../providers/cloudflare-ai/speech.ts'
import { github } from '../providers/github/provider.ts'
import { githubUserLogin } from '../providers/github/user-token.ts'
import { githubWebhooks } from '../providers/github/webhooks.ts'
import { googleMailCalendar } from '../providers/google/mail-calendar.ts'
import { linear } from '../providers/linear/provider.ts'
import { localFsStorage } from '../providers/local-fs/storage.ts'
import { localWhisperSpeech } from '../providers/local-whisper/speech.ts'
import { playwrightBrowser } from '../providers/playwright/provider.ts'
import { s3Storage } from '../providers/s3/storage.ts'
import { sentry } from '../providers/sentry/provider.ts'
import { slackMessaging } from '../providers/slack/messaging.ts'
import { webhookRelay } from '../providers/webhook-relay/provider.ts'
import { AGENT_RUNTIME_CONTRACT, AGENT_RUNTIME_ENGINE, type AgentRuntimeProvider } from './agent-runtime/contract.ts'
import { BROWSER_CONTRACT, BROWSER_ENGINE, BROWSER_TOOLS, type BrowserProvider } from './browser/contract.ts'
import type { UserLoginSource } from './credentials/contract.ts'
import {
  ENGINE_FAMILIES,
  familyOf,
  HUB_CONTRACT,
  HUB_ENGINES,
  type HubProvider,
  type HubTool,
  MACHINE_FAMILIES,
  type RepoReader,
  type RepoWriter,
} from './hub/contract.ts'
import { MAIL_CALENDAR_CONTRACT, MAIL_CALENDAR_ENGINE, type MailCalendarProvider } from './mail-calendar/contract.ts'
import { checkManifest } from './manifest.ts'
import { MESSAGING_CONTRACT, MESSAGING_ENGINE, type MessagingProvider } from './messaging/contract.ts'
import {
  SPEECH_CONTRACT,
  SPEECH_ENGINE,
  SPEECH_STEPS,
  type SpeechProvider,
  type SpeechStep,
} from './speech/contract.ts'
import { STORAGE_CONTRACT, STORAGE_ENGINE, type StorageProvider, VISIBILITIES } from './storage/contract.ts'
import { WEBHOOKS_CONTRACT, WEBHOOKS_ENGINE, type WebhookRelay, type WebhookSource } from './webhooks/contract.ts'

// Every provider this build ships, registered here and nowhere else (P4 design §2.B 14): an engine asks the registry
// for a provider by id, so the engine's code never imports one. Manifests are checked at load, so a bad one fails the
// start, not a run. Other engines (secrets, storage) add their own list here.
const AGENT_RUNTIMES: AgentRuntimeProvider[] = [claudeCode, anthropicApi]
// The hub's HTTP-API providers, which run in the control plane (engines/hub/contract.ts).
const HUB_PROVIDERS: HubProvider[] = [linear, github, sentry]

const agentRuntimes = new Map<string, AgentRuntimeProvider>()

/**
 * Adds `provider` after checking its manifest (DR501): the shipped list at load, and the stand-ins tests run.
 */
export function registerAgentRuntime(provider: AgentRuntimeProvider): void {
  const manifest = checkManifest(provider.manifest, AGENT_RUNTIME_ENGINE, AGENT_RUNTIME_CONTRACT)
  if (agentRuntimes.has(manifest.id)) fail('DR501', { reason: `agent runtime ${manifest.id} is registered twice` })
  const credential = provider.mode === 'session' ? provider.credentialEnv : undefined
  if (credential !== undefined && !manifest.secrets.some((secret) => secret.as === credential)) {
    fail('DR501', { reason: `agent runtime ${manifest.id} reads ${credential}, which no manifest secret delivers` })
  }
  agentRuntimes.set(manifest.id, provider)
}

for (const provider of AGENT_RUNTIMES) registerAgentRuntime(provider)

/** The agent-runtime provider `id`, or undefined when none is registered. */
export function findAgentRuntime(id: string): AgentRuntimeProvider | undefined {
  return agentRuntimes.get(id)
}

/** Ids of the registered agent runtimes, for a DR101 that lists them. */
export function agentRuntimeIds(): string[] {
  return [...agentRuntimes.keys()].sort()
}

const hubProviders = new Map<string, HubProvider>()
const hubTools = new Map<string, { provider: HubProvider; tool: HubTool }>()

/**
 * Adds a hub provider after checking (DR501) its manifest, that its id is a family no one else serves, that every
 * tool is named `<id>_...`, and that the manifest's tools are exactly the provider's, with the same risks: the
 * manifest is what the integrations page and the policy read, so it may not drift from the code.
 */
export function registerHubProvider(provider: HubProvider): void {
  const engine = (provider.manifest as { engine?: unknown }).engine
  if (!HUB_ENGINES.includes(engine as (typeof HUB_ENGINES)[number])) {
    fail('DR501', { reason: `hub provider ${provider.manifest.id} names engine ${String(engine)}` })
  }
  const manifest = checkManifest(provider.manifest, engine as string, HUB_CONTRACT)
  const id = manifest.id
  if (hubProviders.has(id) || ([...MACHINE_FAMILIES, ...ENGINE_FAMILIES] as readonly string[]).includes(id)) {
    fail('DR501', { reason: `hub family ${id} is registered twice` })
  }
  const declared = new Map(manifest.tools.map((entry) => [entry.name, entry.risk]))
  if (declared.size !== provider.tools.length) {
    fail('DR501', {
      reason: `hub provider ${id} manifest lists ${declared.size} tools, the provider has ${provider.tools.length}`,
    })
  }
  for (const tool of provider.tools) {
    if (familyOf(tool.name) !== id || tool.name === id) {
      fail('DR501', { reason: `hub tool ${tool.name} is not named ${id}_<verb>` })
    }
    if (declared.get(tool.name) !== tool.risk) {
      fail('DR501', { reason: `hub tool ${tool.name} is not in provider ${id} manifest with risk ${tool.risk}` })
    }
  }
  hubProviders.set(id, provider)
  for (const tool of provider.tools) hubTools.set(tool.name, { provider, tool })
}

for (const provider of HUB_PROVIDERS) registerHubProvider(provider)

/** The registered hub providers, by id. */
export function listHubProviders(): HubProvider[] {
  return [...hubProviders.values()].sort((a, b) => a.manifest.id.localeCompare(b.manifest.id))
}

export function findHubProvider(id: string): HubProvider | undefined {
  return hubProviders.get(id)
}

/** The code host provider `id` that can write for the control plane (HubProvider.repo), or undefined. */
export function findRepoProvider(id: string): (HubProvider & { repo: RepoWriter }) | undefined {
  const found = hubProviders.get(id)
  return found?.repo ? (found as HubProvider & { repo: RepoWriter }) : undefined
}

/** The code host provider `id` that the code viewer can read through (HubProvider.read), or undefined. */
export function findRepoReader(id: string): (HubProvider & { read: RepoReader }) | undefined {
  const found = hubProviders.get(id)
  return found?.read ? (found as HubProvider & { read: RepoReader }) : undefined
}

/** The ids of the providers that can write for the control plane, sorted. */
export function repoProviderIds(): string[] {
  return listHubProviders()
    .filter((provider) => provider.repo)
    .map((provider) => provider.manifest.id)
}

/** The provider and definition of hub tool `name`, or undefined. */
export function findHubTool(name: string): { provider: HubProvider; tool: HubTool } | undefined {
  return hubTools.get(name)
}

/** Every family a job type's hub block may name: the providers' and the reserved machine ones. */
export function hubFamilies(): string[] {
  return [...hubProviders.keys(), ...MACHINE_FAMILIES, ...ENGINE_FAMILIES].sort()
}

// Webhook intake (engines/webhooks): the relays the control plane pulls from and the code hosts whose deliveries it
// reads. A source's id is a hub provider's (its settings and secrets are that provider's), checked here.
const WEBHOOK_RELAYS: WebhookRelay[] = [webhookRelay]
const WEBHOOK_SOURCES: WebhookSource[] = [githubWebhooks]

const webhookRelays = new Map<string, WebhookRelay>()
const webhookSources = new Map<string, WebhookSource>()

for (const relay of WEBHOOK_RELAYS) {
  const manifest = checkManifest(relay.manifest, WEBHOOKS_ENGINE, WEBHOOKS_CONTRACT)
  if (webhookRelays.has(manifest.id) || hubProviders.has(manifest.id)) {
    fail('DR501', { reason: `provider ${manifest.id} is registered twice` })
  }
  webhookRelays.set(manifest.id, relay)
}

for (const source of WEBHOOK_SOURCES) {
  const provider = hubProviders.get(source.id)
  if (!provider) fail('DR501', { reason: `webhook source ${source.id} names no hub provider` })
  if (!provider.manifest.secrets.some((secret) => secret.name === source.secret)) {
    fail('DR501', {
      reason: `webhook source ${source.id} reads ${source.secret}, which its provider's manifest does not name`,
    })
  }
  webhookSources.set(source.id, source)
}

export function listWebhookRelays(): WebhookRelay[] {
  return [...webhookRelays.values()]
}

export function findWebhookRelay(id: string): WebhookRelay | undefined {
  return webhookRelays.get(id)
}

export function listWebhookSources(): WebhookSource[] {
  return [...webhookSources.values()]
}

export function findWebhookSource(id: string): WebhookSource | undefined {
  return webhookSources.get(id)
}

// Speech (engines/speech): the transcribers and polishers of voice input, in the order the engine prefers them. The
// providers table keys settings by id alone, so an id here may not be a hub provider's or a relay's. `anthropic-api`
// is also an agent runtime: the same vendor and the same granted secret, but a runtime has no providers row, so the
// row of that id is the speech one.
const SPEECH_PROVIDERS: SpeechProvider[] = [cloudflareAiSpeech, localWhisperSpeech, anthropicPolish]
const speechProviders = new Map<string, SpeechProvider>()

for (const provider of SPEECH_PROVIDERS) {
  const manifest = checkManifest(provider.manifest, SPEECH_ENGINE, SPEECH_CONTRACT)
  const id = manifest.id
  if (speechProviders.has(id) || hubProviders.has(id) || webhookRelays.has(id)) {
    fail('DR501', { reason: `provider ${id} is registered twice` })
  }
  for (const step of SPEECH_STEPS) {
    if (manifest.capabilities.includes(step) !== (typeof provider[step] === 'function')) {
      fail('DR501', { reason: `speech provider ${id}: capability ${step} and its function must come together` })
    }
  }
  speechProviders.set(id, provider)
}

/** The speech providers serving `step`, in preference order. */
export function speechProvidersFor(step: SpeechStep): SpeechProvider[] {
  return SPEECH_PROVIDERS.filter((provider) => provider.manifest.capabilities.includes(step))
}

export function listSpeechProviders(): SpeechProvider[] {
  return [...speechProviders.values()]
}

// Messaging (engines/messaging): the chat workspaces a member reads and writes from the web, in the order the engine
// prefers them. The same rule as speech: the providers table keys settings by id alone, so the id is nobody else's.
const MESSAGING_PROVIDERS: MessagingProvider[] = [slackMessaging]
const messagingProviders = new Map<string, MessagingProvider>()

for (const provider of MESSAGING_PROVIDERS) {
  const id = checkManifest(provider.manifest, MESSAGING_ENGINE, MESSAGING_CONTRACT).id
  if (messagingProviders.has(id) || hubProviders.has(id) || webhookRelays.has(id) || speechProviders.has(id)) {
    fail('DR501', { reason: `provider ${id} is registered twice` })
  }
  messagingProviders.set(id, provider)
}

/** The messaging providers, in preference order. */
export function listMessagingProviders(): MessagingProvider[] {
  return [...MESSAGING_PROVIDERS]
}

// Mail and calendar (engines/mail-calendar): a person's mailbox and calendar read from the web, one consent for both.
// The same rule again: the id is nobody else's.
const MAIL_CALENDAR_PROVIDERS: MailCalendarProvider[] = [googleMailCalendar]
const mailCalendarProviders = new Map<string, MailCalendarProvider>()

for (const provider of MAIL_CALENDAR_PROVIDERS) {
  const id = checkManifest(provider.manifest, MAIL_CALENDAR_ENGINE, MAIL_CALENDAR_CONTRACT).id
  if (
    mailCalendarProviders.has(id) ||
    hubProviders.has(id) ||
    webhookRelays.has(id) ||
    speechProviders.has(id) ||
    messagingProviders.has(id)
  ) {
    fail('DR501', { reason: `provider ${id} is registered twice` })
  }
  for (const name of [provider.clientSecret, provider.refreshSecret]) {
    if (!provider.manifest.secrets.some((secret) => secret.name === name)) {
      fail('DR501', { reason: `mail-calendar provider ${id} reads ${name}, which its manifest does not name` })
    }
  }
  mailCalendarProviders.set(id, provider)
}

/** The mail and calendar providers, in preference order. */
export function listMailCalendarProviders(): MailCalendarProvider[] {
  return [...MAIL_CALENDAR_PROVIDERS]
}

// Storage (engines/storage): where artifact bytes live, per visibility, in the order the engine prefers them. The same
// rule again: the id is nobody else's. A capability is a visibility, and the function serving it comes with it.
const STORAGE_PROVIDERS: StorageProvider[] = [localFsStorage, s3Storage]
const storageProviders = new Map<string, StorageProvider>()

for (const provider of STORAGE_PROVIDERS) {
  const manifest = checkManifest(provider.manifest, STORAGE_ENGINE, STORAGE_CONTRACT)
  const id = manifest.id
  if (
    storageProviders.has(id) ||
    hubProviders.has(id) ||
    webhookRelays.has(id) ||
    speechProviders.has(id) ||
    messagingProviders.has(id) ||
    mailCalendarProviders.has(id)
  ) {
    fail('DR501', { reason: `provider ${id} is registered twice` })
  }
  if (!manifest.capabilities.every((c) => (VISIBILITIES as readonly string[]).includes(c))) {
    fail('DR501', { reason: `storage provider ${id}: capabilities must be visibilities` })
  }
  // Both visibilities are served by the control plane (private to members, unlisted at /a/<key>), so either needs get.
  const served = manifest.capabilities.includes('private') || manifest.capabilities.includes('unlisted')
  if (served !== (typeof provider.get === 'function')) {
    fail('DR501', { reason: `storage provider ${id}: a private or unlisted capability and get must come together` })
  }
  storageProviders.set(id, provider)
}

/** The storage providers serving `visibility`, in preference order. */
export function storageProvidersFor(visibility: string): StorageProvider[] {
  return STORAGE_PROVIDERS.filter((provider) => provider.manifest.capabilities.includes(visibility))
}

export function findStorageProvider(id: string): StorageProvider | undefined {
  return storageProviders.get(id)
}

export function listStorageProviders(): StorageProvider[] {
  return [...STORAGE_PROVIDERS]
}

// Browsers (engines/browser): the providers the machine's hub drives a browser with, in preference order; the hub
// loads the driver itself (hub/main.ts), the control plane only the manifest. The same rule again: the id is nobody
// else's. A manifest's tools are exactly the engine's, which the hub's policy and audit read.
const BROWSER_PROVIDERS: BrowserProvider[] = [playwrightBrowser]
const browserProviders = new Map<string, BrowserProvider>()

for (const provider of BROWSER_PROVIDERS) {
  const id = checkManifest(provider.manifest, BROWSER_ENGINE, BROWSER_CONTRACT).id
  if (
    browserProviders.has(id) ||
    hubProviders.has(id) ||
    webhookRelays.has(id) ||
    speechProviders.has(id) ||
    messagingProviders.has(id) ||
    mailCalendarProviders.has(id) ||
    storageProviders.has(id)
  ) {
    fail('DR501', { reason: `provider ${id} is registered twice` })
  }
  const declared = provider.manifest.tools.map((tool) => `${tool.name}:${tool.risk}`).sort()
  const engine = BROWSER_TOOLS.map((tool) => `${tool.name}:${tool.risk}`).sort()
  if (declared.join() !== engine.join()) {
    fail('DR501', { reason: `browser provider ${id} manifest tools differ from the engine's` })
  }
  browserProviders.set(id, provider)
}

/** The browser providers, in preference order; the first is the one the hub drives. */
export function listBrowserProviders(): BrowserProvider[] {
  return [...BROWSER_PROVIDERS]
}

/** What the providers table holds settings for: a hub, speech, messaging, mail-calendar, storage or browser provider, or a webhook relay. */
export type ConfigurableProvider =
  | BrowserProvider
  | HubProvider
  | WebhookRelay
  | SpeechProvider
  | MessagingProvider
  | MailCalendarProvider
  | StorageProvider

export function findConfigurable(engine: string, id: string): ConfigurableProvider | undefined {
  const found =
    hubProviders.get(id) ??
    webhookRelays.get(id) ??
    speechProviders.get(id) ??
    messagingProviders.get(id) ??
    mailCalendarProviders.get(id) ??
    storageProviders.get(id) ??
    browserProviders.get(id)
  return found?.manifest.engine === engine ? found : undefined
}

// User logins (engines/credentials): a source's id is a hub provider's, whose manifest must name the refresh token
// among the secrets the provider may read, since the refresh loop reads it through the provider's io.
const USER_LOGIN_SOURCES: UserLoginSource[] = [githubUserLogin]
const userLoginSources = new Map<string, UserLoginSource>()

for (const source of USER_LOGIN_SOURCES) {
  const provider = hubProviders.get(source.id)
  if (!provider) fail('DR501', { reason: `user login ${source.id} names no hub provider` })
  if (!provider.manifest.secrets.some((secret) => secret.name === source.refresh)) {
    fail('DR501', { reason: `user login ${source.id} reads ${source.refresh}, which its provider does not name` })
  }
  userLoginSources.set(source.id, source)
}

export function listUserLoginSources(): UserLoginSource[] {
  return [...userLoginSources.values()]
}

export function findUserLoginSource(id: string): UserLoginSource | undefined {
  return userLoginSources.get(id)
}
