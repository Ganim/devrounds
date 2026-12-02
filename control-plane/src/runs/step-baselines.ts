import { sql } from 'kysely'
import { run, type TenantCtx } from '../planning/resolve.ts'
import { loadRunView, requireRunId } from './view.ts'

// How far back a step's baseline looks: a week of runs, so a slow day stands out and a change of last month does not.
export const BASELINE_DAYS = 7

export type StepBaseline = {
  name: string
  // Finished steps of that name counted; a percentile over fewer than a handful of them says little, so the page
  // shows the count beside it.
  samples: number
  p50Ms: number
  p90Ms: number
}

/**
 * For each step name of run `runId`: how long that step took over the last BASELINE_DAYS, p50 and p90, across the
 * other runs of the same job type in the project. Only steps that finished count (a failed step stops early and
 * would pull the baseline down), and the run itself never does, so a slow run is compared with the runs before it.
 * A step name no other run had is left out. Steps are matched by name: their numbers move when a step is added.
 */
export function stepBaselines(
  ctx: TenantCtx,
  runId: string,
  projectKey: string,
): Promise<{ windowDays: number; steps: StepBaseline[] }> {
  requireRunId(runId)
  return run(ctx, async (trx) => {
    // DR201 for a run of another project, as every run route answers.
    await loadRunView(trx, runId, projectKey)
    const { rows } = await sql<{ name: string; samples: string; p50: number; p90: number }>`
      select s.name, count(*) as samples,
        percentile_cont(0.5) within group (order by extract(epoch from s.finished_at - s.started_at) * 1000) as p50,
        percentile_cont(0.9) within group (order by extract(epoch from s.finished_at - s.started_at) * 1000) as p90
      from run_steps s
      join runs r on r.id = s.run_id
      join runs this on this.id = ${runId}
      where r.project_id = this.project_id and r.job_type_id = this.job_type_id and r.id <> this.id
        and s.outcome = 'finished' and s.finished_at >= now() - make_interval(days => ${BASELINE_DAYS})
        and s.name in (select name from run_steps where run_id = ${runId})
      group by s.name
      order by s.name`.execute(trx)
    return {
      windowDays: BASELINE_DAYS,
      steps: rows.map((row) => ({
        name: row.name,
        samples: Number(row.samples),
        p50Ms: Math.round(Number(row.p50)),
        p90Ms: Math.round(Number(row.p90)),
      })),
    }
  })
}
