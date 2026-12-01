import { endpoints, type FlowRunJson, type OpenedTaskJson } from './contract.ts'
import { urlOf, write } from './http.ts'
import { queryKeyOf } from './query.tsx'
import { useWrite } from './resources.ts'

// Writes of the work board (P5-T18). Each calls the route the CLI calls (`task new|from-issue`, `flow run|cancel|
// resume|rerun`), so every rule (requires_link DR322, one live run per source DR314, human-only resume and rerun
// DR453, where a rerun may start DR318) is the server's; the page shows what it answers. No optimistic update: a
// flow run's next state is the engine's to decide, and the live `flow` topic brings it within a moment.

export type IssueLink = { kind: string; ref: string }

// The board reads the plan (task titles and links), the flows' runs and one run's node runs.
const refreshed = () => [
  queryKeyOf('plan').slice(0, 2),
  queryKeyOf('flowBoard').slice(0, 2),
  queryKeyOf('flowRuns').slice(0, 2),
  queryKeyOf('flowRun').slice(0, 2),
]

export function useWorkWrites() {
  const openTask = useWrite<{ title: string; link?: IssueLink }, OpenedTaskJson, never>({
    send: (body) => write<OpenedTaskJson>(urlOf(endpoints.openWorkTask), { method: 'POST', action: 'task.new', body }),
    refresh: refreshed(),
  })
  const start = useWrite<{ flow: string; task: string; input: Record<string, string> }, FlowRunJson, never>({
    send: ({ flow, task, input }) =>
      write<FlowRunJson>(urlOf(endpoints.startFlowRun, { flow }), {
        method: 'POST',
        action: 'flow.run',
        body: { task, input },
      }),
    refresh: refreshed(),
  })
  // A parked run is dismissed with a reason (F-0031: human only, reason required); a running one may say why.
  const cancel = useWrite<{ id: string; reason?: string }, FlowRunJson, never>({
    send: ({ id, reason }) =>
      write<FlowRunJson>(urlOf(endpoints.cancelFlowRun, { id }), {
        method: 'POST',
        action: 'flow.cancel',
        ...(reason ? { body: { reason } } : {}),
      }),
    refresh: refreshed(),
  })
  const resume = useWrite<{ id: string; answer: Record<string, unknown> }, FlowRunJson, never>({
    send: ({ id, answer }) =>
      write<FlowRunJson>(urlOf(endpoints.resumeFlowRun, { id }), {
        method: 'POST',
        action: 'flow.resume',
        body: { answer },
      }),
    refresh: refreshed(),
  })
  const rerun = useWrite<{ id: string; from: string; reason?: string }, FlowRunJson, never>({
    send: ({ id, from, reason }) =>
      write<FlowRunJson>(urlOf(endpoints.rerunFlowRun, { id }), {
        method: 'POST',
        action: 'flow.rerun',
        body: { from, ...(reason ? { reason } : {}) },
      }),
    refresh: refreshed(),
  })
  return { openTask, start, cancel, resume, rerun }
}
