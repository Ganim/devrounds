import { promptArgCount, promptInputs } from '../engines/agent-runtime/prompt.ts'
import { findHubTool } from '../engines/registry.ts'
import { type JobTypeDef, sameEnvName } from '../job-types/file.ts'
import type { Issue } from '../yaml-file.ts'
import { type FlowDocument, type FlowNode, nodeOutcomes, reachableNodes } from './document.ts'

// What a valid flow document would still do wrong at run time (P5-T04): the plan of the web editor and `flow set` both
// report these (flows/editor.ts planFlow, flows/service.ts putFlow), and neither refuses the document for them. A
// job type can change after the flow is stored, and a missing edge may be meant (a label with no edge parks the run
// for a person), so they are warnings: the engine's own checks at run time stay the guard.

/** The parts of a job type the warnings read. */
export type WarnedJobType = Pick<JobTypeDef, 'key' | 'args_from_job' | 'job_env' | 'agent'>

// The tail of a warning about something the engine refuses when it queues the node's job: the run parks there.
const PARKS = 'a run parks here'

/**
 * The warnings of a valid document against the project's job types, by node id: a job type that does not exist, a
 * job's args, env or input its job type does not take (the engine refuses its job and parks the run), the prompt
 * inputs and args a node does not give, a node no path from the start reaches, and the labels a node can leave with
 * that have no edge (nor default), so a run that leaves by one parks. `stopped` (a person stopped the job) and a
 * reported agent's park labels are left out: parking there is what they mean.
 */
export function flowWarnings(doc: FlowDocument, jobTypes: ReadonlyMap<string, WarnedJobType>): Issue[] {
  const reachable = reachableNodes(doc)
  const warnings: Issue[] = []
  for (const [id, node] of Object.entries(doc.nodes).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const at = `/nodes/${id}`
    const jobType = 'job_type' in node ? jobTypes.get(node.job_type) : undefined
    if ('job_type' in node && jobType === undefined) {
      warnings.push({ path: `${at}/job_type`, reason: `names no job type (${node.job_type}); a start would refuse it` })
    }
    if ((node.kind === 'job' || node.kind === 'enqueue') && jobType) warnings.push(...jobWarnings(at, node, jobType))
    if (node.kind === 'action') warnings.push(...actionWarnings(at, node.action))
    if (node.kind === 'cleanup' && jobType && !jobType.args_from_job) {
      warnings.push({
        path: `${at}/job_type`,
        reason: `cleanup gives its job the args [path, branch], which job type ${jobType.key} does not take (args_from_job); ${PARKS}`,
      })
    }
    if (!reachable.has(id)) {
      warnings.push({ path: at, reason: `no path from the start (${doc.start}) reaches it, so it never runs` })
      continue
    }
    const missing = missingEdges(node, jobType)
    if (missing.length > 0) {
      // A branch leaves by default when no case matches, so its default is one of the missing labels itself.
      const labels = missing.map((l) => (l === 'default' ? 'default (no case matches)' : l)).join(', ')
      const nor = missing.includes('default') ? '' : ' (nor default)'
      const which = missing.length > 1 ? 'one of them' : 'it'
      warnings.push({
        path: `${at}/next`,
        reason: `has no edge for ${labels}${nor}; a run that leaves by ${which} parks`,
      })
    }
  }
  return warnings
}

// What the engine refuses of an action node's tool when the run reaches it (flows/engine.ts callDueAction): a name no
// hub provider serves, or a tool that publishes outside (a flow never does on its own, as a job type's max_risk).
function actionWarnings(at: string, action: string): Issue[] {
  const found = findHubTool(action)
  if (found === undefined) return [{ path: `${at}/action`, reason: `names no hub tool (${action}); ${PARKS}` }]
  if (found.tool.risk === 'publish-external') {
    return [
      {
        path: `${at}/action`,
        reason: `${action} publishes outside (publish-external), which a flow never calls; ${PARKS}`,
      },
    ]
  }
  return []
}

// What the engine's resolver (jobs/enqueue.ts) refuses of a job node's job, and the prompt inputs and args it lacks.
function jobWarnings(
  at: string,
  node: Extract<FlowNode, { kind: 'job' | 'enqueue' }>,
  jobType: WarnedJobType,
): Issue[] {
  const warnings: Issue[] = []
  const args = node.args ?? []
  if (args.length > 0 && !jobType.args_from_job) {
    warnings.push({
      path: `${at}/args`,
      reason: `job type ${jobType.key} does not take job args (args_from_job); ${PARKS}`,
    })
  }
  for (const name of Object.keys(node.env ?? {})) {
    if (!jobType.job_env.some((allowed) => sameEnvName(allowed, name))) {
      const allowed = jobType.job_env.length > 0 ? jobType.job_env.join(', ') : 'none'
      warnings.push({
        path: `${at}/env/${name}`,
        reason: `job type ${jobType.key} does not let a job set ${name} (its job_env: ${allowed}); ${PARKS}`,
      })
    }
  }
  const input = node.input ?? {}
  const agent = jobType.agent
  if (agent === null) {
    if (Object.keys(input).length > 0) {
      warnings.push({ path: `${at}/input`, reason: `job type ${jobType.key} is not an agent job type; ${PARKS}` })
    }
    return warnings
  }
  const templates = [agent.prompt, agent.system_prompt_append].filter((t): t is string => t !== undefined)
  const reads = new Set(templates.flatMap(promptInputs))
  for (const name of reads) {
    if (!Object.hasOwn(input, name)) {
      warnings.push({
        path: `${at}/input`,
        reason: `the prompt of ${jobType.key} reads {{input.${name}}}, which the node does not give; ${PARKS}`,
      })
    }
  }
  for (const name of Object.keys(input)) {
    if (!reads.has(name)) {
      warnings.push({
        path: `${at}/input/${name}`,
        reason: `the prompt of ${jobType.key} does not read {{input.${name}}}, so the value goes nowhere`,
      })
    }
  }
  const needs = Math.max(0, ...templates.map(promptArgCount))
  if (needs > args.length) {
    warnings.push({
      path: `${at}/args`,
      reason: `the prompt of ${jobType.key} reads {{job.args.${needs - 1}}}, past the ${args.length} args the node gives; ${PARKS}`,
    })
  }
  return warnings
}

// The labels `node` can leave with that have no edge, when it has no default edge either.
function missingEdges(node: FlowNode, jobType: WarnedJobType | undefined): string[] {
  if (node.kind === 'finish') return []
  // A park ends the run; only one with edges can be resumed, and it resumes by `resumed`.
  if (node.kind === 'park' && node.next === undefined) return []
  const next = 'next' in node ? (node.next ?? {}) : {}
  if (Object.hasOwn(next, 'default')) return []
  const result = node.kind === 'job' && jobType?.agent?.result.kind === 'reported' ? jobType.agent.result : undefined
  const meant = new Set(['stopped', ...(result?.park ?? [])])
  return nodeOutcomes(node, result).filter((label) => !meant.has(label) && !Object.hasOwn(next, label))
}
