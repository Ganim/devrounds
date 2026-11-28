import { Value } from '@sinclair/typebox/value'
import type { AgentSessionSpec } from '../../executor/protocol.ts'
import {
  type AgentDef,
  type AgentEvent,
  AgentEventSchema,
  type AgentLaunch,
  DEFAULT_MAX_TURNS,
  DEFAULT_TOOL_TIMEOUT_S,
  type SessionRuntimeProvider,
} from './contract.ts'

// Session mode (P4-T03, P6 design §G 26): the executor drives the agent loop turn by turn
// (executor/crates/agent-session), so the head (loop, model calls, transcript, model credential) stays in the
// executor's process on the host while tool calls go through its tool executor, which P6-T03 routes into the run's
// container. The session writes DevRounds' own event lines, so the engine parses them here and a session provider
// parses nothing.

const LINE_PREFIX = '{"agent_event":'

/** The event one line of a session-mode run holds: `{"agent_event": AgentEvent}`, or none for any other line. */
export function parseSessionLine(text: string): AgentEvent[] {
  if (!text.startsWith(LINE_PREFIX)) return []
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return []
  }
  const event = (value as { agent_event?: unknown }).agent_event
  return Value.Check(AgentEventSchema, event) ? [event] : []
}

/** The Offer's `agent_session` of one run: what the executor's session needs, never a credential value. */
export function sessionSpec(provider: SessionRuntimeProvider, agent: AgentDef, launch: AgentLaunch): AgentSessionSpec {
  const model = provider.model(launch)
  return {
    client: provider.manifest.id,
    ...(model === undefined ? {} : { model }),
    ...(provider.credentialEnv === undefined ? {} : { credential_env: provider.credentialEnv }),
    session_id: launch.session.id,
    prompt: launch.prompt,
    ...(launch.systemPromptAppend === undefined ? {} : { system: launch.systemPromptAppend }),
    tools: agent.tools ?? [],
    max_turns: agent.max_turns ?? DEFAULT_MAX_TURNS,
    tool_timeout_s: agent.tool_timeout_s ?? DEFAULT_TOOL_TIMEOUT_S,
    // A capped run stays capped in session mode: the executor's loop ends it with outcome limit at the cap.
    ...(launch.maxBudgetUsd === undefined ? {} : { max_budget_usd: launch.maxBudgetUsd }),
    ...(launch.resultSchema === undefined ? {} : { result_schema: launch.resultSchema }),
  }
}
