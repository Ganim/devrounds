import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import {
  type EsteiraAppliedJson,
  type EsteiraPlanJson,
  endpoints,
  type FlowJson,
  type FlowPlanJson,
  type FlowRunJson,
} from './contract.ts'
import { type ApiError, urlOf, write } from './http.ts'
import { queryKeyOf } from './query.tsx'
import { useWrite } from './resources.ts'

// The flow editor's calls (P5-T03). Plan is the server's dry run (flows/editor.ts planFlow): the same check `flow set`
// meets, so the editor never keeps a validator of its own that could drift from the engine's. Apply and rollback send
// the version the plan was made on; the server refuses them once another version was saved (DR325).

// The plan follows the document being edited, but not on every keystroke.
const PLAN_DELAY_MS = 350

/**
 * The plan of `document` for flow `flow` (null: nothing to plan), redone a moment after the document stops changing.
 * The previous plan stays shown while the next one is on its way, so the inspector's errors do not flicker.
 */
export function useFlowPlan(flow: string, document: unknown | null) {
  const text = document === null ? null : JSON.stringify(document)
  const [settled, setSettled] = useState(text)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(text), PLAN_DELAY_MS)
    return () => clearTimeout(timer)
  }, [text])
  const plan = useQuery({
    queryKey: queryKeyOf('planFlow', { flow }, settled ?? ''),
    queryFn: () =>
      write<FlowPlanJson>(urlOf(endpoints.planFlow, { flow }), {
        method: 'POST',
        action: 'flow.plan',
        body: JSON.parse(settled as string),
      }),
    enabled: settled !== null,
    placeholderData: (previous) => previous,
    refetchInterval: false,
  })
  return {
    plan: plan.data ?? null,
    // True while the shown plan is not of the document as it is now.
    stale: settled !== text || plan.isFetching,
    error: plan.error as ApiError | null,
  }
}

// What a saved version changes: the flow and its versions, the list, and every plan (their base moved).
const refreshed = () => [
  queryKeyOf('flow').slice(0, 2),
  queryKeyOf('flows').slice(0, 2),
  queryKeyOf('flowVersions').slice(0, 2),
  queryKeyOf('planFlow').slice(0, 2),
]

export function useFlowWrites() {
  const apply = useWrite<{ flow: string; document: unknown; baseVersion: number | null }, FlowJson, never>({
    send: ({ flow, document, baseVersion }) =>
      write<FlowJson>(urlOf(endpoints.applyFlow, { flow }), {
        method: 'POST',
        action: 'flow.apply',
        body: { document, baseVersion },
      }),
    refresh: refreshed(),
  })
  const rollback = useWrite<{ flow: string; version: number; baseVersion: number }, FlowJson, never>({
    send: ({ flow, version, baseVersion }) =>
      write<FlowJson>(urlOf(endpoints.rollbackFlow, { flow }), {
        method: 'POST',
        action: 'flow.rollback',
        body: { version, baseVersion },
      }),
    refresh: refreshed(),
  })
  // The route `devrounds flow run` calls: inputs, job types, requires_link and DR314 are the server's to check.
  const start = useWrite<{ flow: string; task: string; input: Record<string, string> }, FlowRunJson, never>({
    send: ({ flow, task, input }) =>
      write<FlowRunJson>(urlOf(endpoints.startFlowRun, { flow }), {
        method: 'POST',
        action: 'flow.run',
        body: { task, input },
      }),
    refresh: [queryKeyOf('flowRuns').slice(0, 2), queryKeyOf('flows').slice(0, 2)],
  })
  return { apply, rollback, start }
}

// The Esteira's writes (P5-T116, cx-env canvas/api.ts planFlow, applyPlan, planRollback): a plan is stored under an id
// and applied by it; an apply refreshes the Esteira's reads and the editor's (the flow got a version).
const esteiraRefreshed = () => [
  ...refreshed(),
  queryKeyOf('esteiraFlow').slice(0, 2),
  queryKeyOf('esteiraFlows').slice(0, 2),
]

export function useEsteiraWrites() {
  const plan = useWrite<{ flow: string; doc: unknown; reason: string }, { plan: EsteiraPlanJson }, never>({
    send: ({ flow, doc, reason }) =>
      write(urlOf(endpoints.planEsteira, { flow }), { method: 'POST', action: 'esteira.plan', body: { doc, reason } }),
  })
  const apply = useWrite<{ flow: string; plan: string; force: boolean }, EsteiraAppliedJson, never>({
    send: ({ flow, plan, force }) =>
      write(urlOf(endpoints.applyEsteira, { flow }), {
        method: 'POST',
        action: 'esteira.apply',
        body: { plan, ...(force ? { force: true } : {}) },
      }),
    refresh: esteiraRefreshed(),
  })
  const rollback = useWrite<{ flow: string; version: string; reason: string }, { plan: EsteiraPlanJson }, never>({
    send: ({ flow, version, reason }) =>
      write(urlOf(endpoints.rollbackEsteira, { flow }), {
        method: 'POST',
        action: 'esteira.rollback',
        body: { version, reason },
      }),
  })
  const signal = useWrite<{ id: string; signal: 'approve' | 'reject' }, FlowRunJson, never>({
    send: ({ id, signal }) =>
      write<FlowRunJson>(urlOf(signal === 'approve' ? endpoints.approveFlowRun : endpoints.rejectFlowRun, { id }), {
        method: 'POST',
        action: `flow.${signal}`,
      }),
    refresh: [queryKeyOf('esteiraFlow').slice(0, 2), queryKeyOf('flowRuns').slice(0, 2)],
  })
  return { plan: plan.write, apply: apply.write, rollback: rollback.write, signal: signal.write }
}
