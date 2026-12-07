import { DEFAULT_FLOW, inputNamesOf, startInput } from '../lib/delivery.ts'
import { useFlow, useFlowBoard, usePullRequests } from './resources.ts'
import { useWorkWrites } from './work.ts'

export { DEFAULT_FLOW }

const PULLS = new URLSearchParams({ state: 'all', limit: '200' })

/**
 * cx-env linearPlayTask: ▶ on a task nothing runs on starts the delivery flow on it. The flow's templates
 * (task-to-pr reads input.repo) must all be set, or the server refuses with DR101, so each input comes from the newest
 * board run that has it and `repo` from a pull request. `start` throws naming what is missing; the caller toasts.
 */
export function useStartDelivery(taskKey: string) {
  const writes = useWorkWrites()
  const deliveryDoc = useFlow(DEFAULT_FLOW).data?.document ?? null
  const boardRuns = useFlowBoard(DEFAULT_FLOW).data?.runs ?? []
  const allPulls = usePullRequests(PULLS).data?.pullRequests ?? []
  return {
    pending: writes.start.pending,
    start: async () => {
      const { input, missing } = startInput(
        deliveryDoc ? inputNamesOf(deliveryDoc) : [],
        boardRuns,
        allPulls.find((p) => p.task === taskKey)?.repo ?? allPulls[0]?.repo ?? null,
      )
      if (missing.length > 0) throw new Error(`falta ${missing.join(', ')} para iniciar ${DEFAULT_FLOW}`)
      await writes.start.write({ flow: DEFAULT_FLOW, task: taskKey, input })
    },
  }
}
