import { fail } from '../errors/error.ts'
import { anthropicApi } from '../providers/anthropic-api/provider.ts'
import { claudeCode } from '../providers/claude-code/provider.ts'
import { github } from '../providers/github/provider.ts'
import { githubUserLogin } from '../providers/github/user-token.ts'
import { githubWebhooks } from '../providers/github/webhooks.ts'
import { linear } from '../providers/linear/provider.ts'
import { sentry } from '../providers/sentry/provider.ts'
import { webhookRelay } from '../providers/webhook-relay/provider.ts'
import { AGENT_RUNTIME_CONTRACT, AGENT_RUNTIME_ENGINE, type AgentRuntimeProvider } from './agent-runtime/contract.ts'
import type { UserLoginSource } from './credentials/contract.ts'
import {
  familyOf,
  HUB_CONTRACT,
  HUB_ENGINES,
  type HubProvider,
  type HubTool,
  MACHINE_FAMILIES,
} from './hub/contract.ts'
import { checkManifest } from './manifest.ts'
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
  if (hubProviders.has(id) || (MACHINE_FAMILIES as readonly string[]).includes(id)) {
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

/** The provider and definition of hub tool `name`, or undefined. */
export function findHubTool(name: string): { provider: HubProvider; tool: HubTool } | undefined {
  return hubTools.get(name)
}

/** Every family a job type's hub block may name: the providers' and the reserved machine ones. */
export function hubFamilies(): string[] {
  return [...hubProviders.keys(), ...MACHINE_FAMILIES].sort()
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

/** What the providers table holds settings for: a hub provider or a webhook relay. */
export type ConfigurableProvider = HubProvider | WebhookRelay

export function findConfigurable(engine: string, id: string): ConfigurableProvider | undefined {
  const found = hubProviders.get(id) ?? webhookRelays.get(id)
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
