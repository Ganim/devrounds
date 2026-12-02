import { sql } from 'kysely'
import { fail } from '../../errors/error.ts'
import { findProject, run, type TenantCtx } from '../../planning/resolve.ts'

// Pull request delivery per local period (of merged_at, in the tenant time zone), from the pull request facts the code
// host reported (0040_webhooks.ts, merged_at since 0050). A pull request with no merged_at (closed unmerged, or merged
// before 0050 recorded it) is not counted.
export type DeliveryRow = {
  period: string // local YYYY-MM-DD of the day, or of the Monday for weeks
  merged: number
  // Task started → merged, over the merged pull requests whose task has a start; null when none has.
  // The code host's opened time is not stored, so the lead time starts at the task, as people see it on the board.
  leadTimeP50Ms: number | null
  leadTimeP90Ms: number | null
  // Merged pull requests whose task needed more than one flow run (a review round, a second task-to-pr) or a person's
  // rerun of one: the work came back at least once.
  reworked: number
  // Sum of the recorded cost of every run of the merged pull requests' tasks; null when no run has a cost.
  costUsd: number | null
}

export type DeliveryIndicators = {
  periods: DeliveryRow[]
  // Open pull requests now, drafts included.
  open: number
}

type Row = {
  period: string
  merged: string
  lead_p50: number | null
  lead_p90: number | null
  reworked: string
  cost_usd: string | null
}

const round = (n: number | null): number | null => (n === null ? null : Math.round(n))

/** Delivery of the project's pull requests over the local periods from `from` to `to`, whole periods at both ends. */
export function deliveryIndicators(
  ctx: TenantCtx,
  projectKey: string,
  opts: { period: 'day' | 'week'; from: Date; to: Date },
): Promise<DeliveryIndicators> {
  if (opts.from.getTime() > opts.to.getTime()) fail('DR101', { path: '/from', reason: 'from must not be after to' })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const tenant = await trx
      .selectFrom('tenants')
      .select('timezone')
      .where('id', '=', ctx.tenantId)
      .executeTakeFirstOrThrow()
    const local = (at: unknown) => sql`date_trunc(${opts.period}, ${at} at time zone ${tenant.timezone})`
    const p = (fraction: number) =>
      sql`percentile_cont(${fraction}::float8) within group (order by
        (extract(epoch from m.merged_at - k.started_at) * 1000)::float8) filter (where k.started_at is not null)`
    const { rows } = await sql<Row>`
      with merged as (
        select ${local(sql.ref('p.merged_at'))} as local_period, p.merged_at, p.task_id
        from pull_requests p
        where p.project_id = ${project.id}
          and p.merged_at is not null
          and ${local(sql.ref('p.merged_at'))}
            between ${local(sql`${opts.from}::timestamptz`)} and ${local(sql`${opts.to}::timestamptz`)}
      )
      select
        to_char(m.local_period, 'YYYY-MM-DD') as period,
        count(*) as merged,
        ${p(0.5)} as lead_p50,
        ${p(0.9)} as lead_p90,
        count(*) filter (where fr.runs > 1 or fr.reruns > 0) as reworked,
        sum(spent.usd) as cost_usd
      from merged m
      left join tasks k on k.id = m.task_id
      left join lateral (
        select count(*) as runs, coalesce(sum(f.reruns), 0) as reruns from flow_runs f where f.task_id = m.task_id
      ) fr on true
      left join lateral (
        select sum(r.cost_usd) as usd from runs r join jobs j on j.id = r.job_id where j.task_id = m.task_id
      ) spent on true
      group by m.local_period
      order by m.local_period`.execute(trx)
    const open = await trx
      .selectFrom('pull_requests')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('project_id', '=', project.id)
      .where('state', '=', 'open')
      .executeTakeFirstOrThrow()
    return {
      periods: rows.map((r) => ({
        period: r.period,
        merged: Number(r.merged),
        leadTimeP50Ms: round(r.lead_p50),
        leadTimeP90Ms: round(r.lead_p90),
        reworked: Number(r.reworked),
        costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
      })),
      open: Number(open.n),
    }
  })
}
