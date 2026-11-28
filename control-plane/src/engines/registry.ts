import { fail } from '../errors/error.ts'
import { anthropicApi } from '../providers/anthropic-api/provider.ts'
import { claudeCode } from '../providers/claude-code/provider.ts'
import { AGENT_RUNTIME_CONTRACT, AGENT_RUNTIME_ENGINE, type AgentRuntimeProvider } from './agent-runtime/contract.ts'
import { checkManifest } from './manifest.ts'

// Every provider this build ships, registered here and nowhere else (P4 design §2.B 14): an engine asks the registry
// for a provider by id, so the engine's code never imports one. Manifests are checked at load, so a bad one fails the
// start, not a run. Other engines (secrets, the hub's) add their own list here.
const AGENT_RUNTIMES: AgentRuntimeProvider[] = [claudeCode, anthropicApi]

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
