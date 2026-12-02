import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// Ops actions of the runs and queues pages (P5-T34):
//
// - queues.paused: a person's switch. While it is set no run of the queue is placed, by claim_run or by the model
//   batch tick (engines/agent-runtime/batches.ts); queued runs keep waiting and runs in flight finish. Draining a queue
//   is a different action: it stops the queued runs (queues/service.ts drainQueue) and changes no column.
// - runs.prioritized_at: when a person moved a queued run to the front of its queue (runs/prioritize.ts). Within one
//   queue priority the most recently prioritized run goes first, then the rest by queued_at; queue priority still
//   decides between queues, so prioritizing never jumps a run past a queue someone ranked higher. A retry is a new run
//   and starts unprioritized.
// - claim_run: 0038's, plus `not q.paused` and prioritized_at in the order. create or replace keeps its owner and the
//   app role's grant (the signature and return type are 0038's).
const STATEMENTS = [
  'alter table queues add column paused boolean not null default false',
  'alter table runs add column prioritized_at timestamptz',
  `create or replace function claim_run(
    p_machine uuid, p_free bigint, p_reserve bigint, p_offer_timeout_s int, p_running_used bigint default 0
  )
  returns table (tenant_id uuid, run_id uuid, memory_need bigint)
  language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
  as $$
  declare
    v_tenant uuid;
    v_in_flight bigint;
    v_run uuid;
    v_need bigint;
  begin
    select m.tenant_id into v_tenant
    from public.machines m
    where m.id = p_machine and m.revoked_at is null
      and m.tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid;
    if v_tenant is null then
      return;
    end if;

    perform pg_advisory_xact_lock(hashtextextended('devrounds.claim:' || v_tenant::text, 0));

    select coalesce(sum(r.memory_need) filter (where r.state in ('offered', 'admitted')), 0)
      + greatest(coalesce(sum(r.memory_need) filter (where r.state = 'running'), 0) - p_running_used, 0)
      into v_in_flight
    from public.runs r
    where r.tenant_id = v_tenant and r.machine_id = p_machine and r.state in ('offered', 'admitted', 'running');

    select r.id, x.need into v_run, v_need
    from public.runs r
    join public.jobs j on j.id = r.job_id
    join public.queues q on q.id = j.queue_id
    join public.job_types jt on jt.id = r.job_type_id
    left join public.learned_needs n
      on n.project_id = r.project_id and n.job_type_id = r.job_type_id and n.machine_id = p_machine
    cross join lateral (
      select case when n.samples >= 3 then n.need_bytes
        else coalesce(jt.need_bytes, n.need_bytes, 536870912) end as need
    ) x
    where r.tenant_id = v_tenant
      and r.state = 'queued'
      and r.not_before <= now()
      and not q.paused
      and (j.machine_id is null or j.machine_id = p_machine)
      and (r.pinned_machine_id is null or r.pinned_machine_id = p_machine)
      and not exists (
        select 1
        from public.job_dependencies d
        join public.jobs dj on dj.id = d.depends_on_job_id
        where d.job_id = j.id and dj.state <> 'finished'
      )
      and (q.concurrency is null or (
        select count(*)
        from public.runs c
        join public.jobs cj on cj.id = c.job_id
        where cj.queue_id = q.id and c.state in ('offered', 'admitted', 'running')
      ) < q.concurrency)
      and (q.machine_concurrency is null or (
        select count(*)
        from public.runs c
        join public.jobs cj on cj.id = c.job_id
        where cj.queue_id = q.id and c.machine_id = p_machine and c.state in ('offered', 'admitted', 'running')
      ) < q.machine_concurrency)
      and x.need <= p_free - p_reserve - v_in_flight
      and (jt.agent is null or not public.run_over_budget(r.id))
      and not (jt.agent is not null and coalesce(jt.agent ->> 'model_batch', 'false') = 'true')
    order by q.priority desc, r.prioritized_at desc nulls last, r.queued_at, r.id
    for update of r skip locked
    limit 1;
    if v_run is null then
      return;
    end if;

    update public.runs r
    set state = 'offered',
      machine_id = p_machine,
      offered_at = now(),
      memory_need = v_need,
      offer_expires_at = now() + make_interval(secs => p_offer_timeout_s)
    where r.id = v_run;

    return query select v_tenant, v_run, v_need;
  end
  $$`,
]

export const opsActions: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
