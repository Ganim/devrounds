import { findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import {
  DEFAULT_MAX_DISPATCHES,
  DEFAULT_MAX_FINDINGS,
  DEFAULT_PATROL_FLOW,
  holdsInForce,
  type PatrolDocument,
} from './document.ts'
import { findingKeys, getPatrol, listPatrols, type PatrolSummary, type PatrolView } from './service.ts'

// What the monitors screen (P5-T27) reads beyond `patrol list` and `patrol show`: each patrol's totals over every
// sweep it ran, and a version with the values the document leaves to defaults, resolved here so the screen shows what
// a run would use without copying the rules of document.ts into the browser.

export type PatrolMonitorRow = PatrolSummary & {
  cadence: PatrolDocument['cadence']
  // The latest version is not the armed one: a person has a version to read and confirm.
  pending: boolean
  sweeps: number
  // Findings opened or seen by its sweeps (findingKeys), and how many of them are still open.
  findings: number
  openFindings: number
  pullRequests: { open: number; merged: number; total: number }
  // Cost of the agent runs on the patrol's task and on the findings it opened; null when no run reported one.
  spendUsd: number | null
}

export type PatrolReview = PatrolView & {
  resolved: {
    flow: string
    heldClasses: string[]
    budget: { maxFindings: number; maxDispatchesPerDay: number }
  }
}

/** Every patrol of the project with its totals (the rows of the monitors screen). */
export async function patrolMonitor(ctx: TenantCtx, projectKey: string): Promise<PatrolMonitorRow[]> {
  const summaries = await listPatrols(ctx, projectKey)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const out: PatrolMonitorRow[] = []
    for (const summary of summaries) out.push({ ...summary, ...(await totals(trx, project.id, summary)) })
    return out
  })
}

async function totals(trx: Trx, projectId: string, summary: PatrolSummary) {
  const head = await trx
    .selectFrom('patrols as p')
    .innerJoin('patrol_versions as v', (join) =>
      join.onRef('v.project_id', '=', 'p.project_id').onRef('v.key', '=', 'p.key'),
    )
    .select(['p.task_id', 'v.document'])
    .where('p.project_id', '=', projectId)
    .where('p.key', '=', summary.key)
    // The armed version's cadence is the one that runs; the latest one's while nothing is armed.
    .where('v.version', '=', summary.armedVersion ?? summary.version)
    .executeTakeFirstOrThrow()
  const nodes =
    head.task_id === null
      ? []
      : await trx
          .selectFrom('flow_node_runs as n')
          .innerJoin('flow_runs as r', 'r.id', 'n.flow_run_id')
          .select('n.data')
          .where('r.task_id', '=', head.task_id)
          .where('n.kind', '=', 'patrol')
          .execute()
  const opened = findingKeys(nodes.map((n) => n.data))
  const tasks =
    opened.length === 0
      ? []
      : await trx
          .selectFrom('tasks')
          .select(['id', 'state'])
          .where('project_id', '=', projectId)
          .where('key', 'in', opened)
          .execute()
  const taskIds = [...(head.task_id === null ? [] : [head.task_id]), ...tasks.map((t) => t.id)]
  const pulls =
    tasks.length === 0
      ? []
      : await trx
          .selectFrom('pull_requests')
          .select('state')
          .where(
            'task_id',
            'in',
            tasks.map((t) => t.id),
          )
          .execute()
  const cost =
    taskIds.length === 0
      ? null
      : await trx
          .selectFrom('runs as r')
          .innerJoin('jobs as j', 'j.id', 'r.job_id')
          .select(({ fn }) => fn.sum<string | null>('r.cost_usd').as('usd'))
          .where('j.task_id', 'in', taskIds)
          .executeTakeFirst()
  return {
    cadence: (head.document as PatrolDocument).cadence,
    pending: summary.armedVersion !== summary.version,
    sweeps: nodes.length,
    findings: tasks.length,
    openFindings: tasks.filter((k) => k.state !== 'done' && k.state !== 'cancelled').length,
    pullRequests: {
      open: pulls.filter((p) => p.state === 'open').length,
      merged: pulls.filter((p) => p.state === 'merged').length,
      total: pulls.length,
    },
    spendUsd: cost?.usd == null ? null : Number(cost.usd),
  }
}

/** Version `version` of patrol `key` (the latest when omitted), as `patrol show` reads it, with its defaults filled. */
export async function patrolReview(
  ctx: TenantCtx,
  projectKey: string,
  key: string,
  version?: number,
): Promise<PatrolReview> {
  const view = await getPatrol(ctx, projectKey, key, version)
  const doc = view.document
  return {
    ...view,
    resolved: {
      flow: doc.flow ?? DEFAULT_PATROL_FLOW,
      heldClasses: holdsInForce(doc),
      budget: {
        maxFindings: doc.budget?.max_findings ?? DEFAULT_MAX_FINDINGS,
        maxDispatchesPerDay: doc.budget?.max_dispatches_per_day ?? DEFAULT_MAX_DISPATCHES,
      },
    },
  }
}
