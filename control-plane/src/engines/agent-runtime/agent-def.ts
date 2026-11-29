import type { Issue } from '../../yaml-file.ts'
import { agentRuntimeIds, findAgentRuntime } from '../registry.ts'
import { type AgentDef, type AgentFile, DEFAULT_RESUME_MAX } from './contract.ts'
import { badPlaceholder } from './prompt.ts'

/** The job type file's `agent` block with its defaults, as job_types.agent stores it. */
export function agentWithDefaults(file: AgentFile): AgentDef {
  return {
    ...file,
    result: {
      kind: file.result.kind,
      ...(file.result.schema === undefined ? {} : { schema: file.result.schema }),
      done: file.result.done ?? [],
      park: file.result.park ?? [],
    },
    resume: { max: file.resume?.max ?? DEFAULT_RESUME_MAX },
  }
}

/** What the schema cannot say about an `agent` block (it already passed the schema), or null. */
export function findAgentIssue(file: AgentFile): Issue | null {
  const provider = findAgentRuntime(file.runtime)
  if (!provider)
    return {
      path: '/agent/runtime',
      reason: `no agent runtime ${file.runtime}; known: ${agentRuntimeIds().join(', ')}`,
    }
  for (const field of ['prompt', 'system_prompt_append'] as const) {
    const bad = file[field] === undefined ? null : badPlaceholder(file[field])
    if (bad) return { path: `/agent/${field}`, reason: `${bad} is not {{job.args.N}} or {{input.<key>}}` }
  }
  const { kind, done, park, schema } = file.result
  if (kind === 'reported' && (done ?? []).length === 0) {
    return { path: '/agent/result/done', reason: 'a reported result needs the labels that end the run finished' }
  }
  if (kind !== 'reported' && ((done ?? []).length > 0 || (park ?? []).length > 0)) {
    return { path: '/agent/result', reason: 'done and park are labels of a reported result' }
  }
  if (kind !== 'json' && schema !== undefined)
    return { path: '/agent/result/schema', reason: 'only a json result has a schema' }
  const both = (done ?? []).find((label) => (park ?? []).includes(label))
  if (both !== undefined) return { path: '/agent/result/park', reason: `${both} is also a done label` }
  const sessionOnly = (['tools', 'max_turns', 'tool_timeout_s'] as const).find((field) => file[field] !== undefined)
  if (provider.mode === 'cli' && sessionOnly !== undefined) {
    return { path: `/agent/${sessionOnly}`, reason: `only a session runtime takes it; ${file.runtime} brings its own` }
  }
  if (file.model_batch === true) {
    if (provider.mode !== 'session' || !provider.batches || !provider.manifest.capabilities.includes('model-batch')) {
      return { path: '/agent/model_batch', reason: `${file.runtime} has no batch API` }
    }
    // A batch request is one model reply: no turn comes back for a tool result or a `devrounds run result` call.
    if ((file.tools ?? []).length > 0) return { path: '/agent/tools', reason: 'a model batch run calls no tools' }
    if (kind === 'reported') {
      return { path: '/agent/result/kind', reason: "a model batch run's answer is its result: text or json" }
    }
  }
  return provider.checkAgent(agentWithDefaults(file))
}
