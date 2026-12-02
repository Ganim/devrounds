import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// The agent budget hold (P5-T33), the overview page's kill switch. `held` is a person's switch beside the caps: while
// it is set, run_over_budget answers true whatever was spent, so placement keeps every queued agent run of the
// subject waiting (claim_run, 0033/0038) and runs already running finish; a budget never kills a run. The caps stay
// as they were, so a release goes back to them. A held budget may have no cap at all (budgets.ts setBudget).
// run_over_budget is 0033's with `b.held or` added; create or replace keeps its owner and the app role's grant.
const STATEMENTS = [
  'alter table agent_budgets add column held boolean not null default false',
  `create or replace function run_over_budget(p_run uuid)
  returns boolean
  language sql stable set search_path = pg_catalog, public, pg_temp
  as $$
    select exists (
      select 1
      from public.runs r
      join public.jobs j on j.id = r.job_id
      join public.job_types jt on jt.id = r.job_type_id
      join public.tenants t on t.id = r.tenant_id
      join public.agent_budgets b on b.project_id = r.project_id
        and (b.job_type_id = r.job_type_id or b.member_id = j.created_by)
      cross join lateral (
        select coalesce(sum(s.cost_usd), 0) as usd,
          coalesce(sum(coalesce(s.tokens_in, 0) + coalesce(s.tokens_out, 0)), 0) as tokens
        from public.runs s
        join public.jobs sj on sj.id = s.job_id
        where s.project_id = r.project_id
          and s.finished_at >= (date_trunc('day', now() at time zone t.timezone) at time zone t.timezone)
          and (s.cost_usd is not null or s.tokens_in is not null)
          and (s.job_type_id = b.job_type_id or sj.created_by = b.member_id)
      ) spent
      where r.id = p_run and jt.agent is not null
        and (b.held
          or (b.usd_per_day is not null and spent.usd >= b.usd_per_day)
          or (b.tokens_per_day is not null and spent.tokens >= b.tokens_per_day))
    )
  $$`,
]

export const budgetHold: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
