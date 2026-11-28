import {
  AGENT_RUNTIME_CONTRACT,
  AGENT_RUNTIME_ENGINE,
  type AgentDef,
  type SessionRuntimeProvider,
} from '../../engines/agent-runtime/contract.ts'
import type { Issue } from '../../yaml-file.ts'

// The Anthropic Messages API as a session runtime, for judgment and triage jobs (P4-T21): the executor's session
// calls the API itself, turn by turn (executor/crates/agent-session/src/anthropic), so no vendor CLI runs. The API key
// is the vault secret `anthropic-api-key`, granted to this provider; the run gets it as ANTHROPIC_API_KEY through
// secret_env and the session keeps it from every tool. A json result's schema goes to the API as structured output,
// so the final answer matches it.

// The executor's client uses the same default; naming it here shows it on the run's Offer.
const DEFAULT_MODEL = 'claude-opus-5-5'

function checkAgent(agent: AgentDef): Issue | null {
  if (agent.permission_mode !== undefined) {
    return {
      path: '/agent/permission_mode',
      reason: 'anthropic-api has no permission modes: the session may call only the tools its job type lists',
    }
  }
  return null
}

export const anthropicApi: SessionRuntimeProvider = {
  mode: 'session',
  manifest: {
    id: 'anthropic-api',
    engine: AGENT_RUNTIME_ENGINE,
    version: '1.0.0',
    contract: AGENT_RUNTIME_CONTRACT,
    capabilities: ['json-schema', 'max-budget'],
    secrets: [{ name: 'anthropic-api-key', as: 'ANTHROPIC_API_KEY' }],
    tools: [],
  },
  credentialEnv: 'ANTHROPIC_API_KEY',
  checkAgent,
  model: (launch) => launch.model ?? DEFAULT_MODEL,
}
