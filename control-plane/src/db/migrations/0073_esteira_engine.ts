import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import type { MigrationOptions } from './index.ts'

// The cx-env concepts ported into the flow engine (F-0066, F-0067; flows/document.ts, docs/superpowers/specs/
// 2026-12-04-esteira-engine-port.md):
// - node kinds approval, map, action and enqueue;
// - a map's child runs: parent_node_run_id names the open map node run, map_index the item (one child per item);
// - dedup_key: the rendered `dedup` of a run's flow; one running run per (flow, key), as flow_runs_live_source is per
//   source key;
// - jobs.priority: the flow's `priority`, copied onto every job its runs queue. claim_run (0066's, the order changed
//   only) ranks it with cx-env's aging: priority plus a point per minute queued, capped at 60, so a job of any flow
//   overtakes a fresh boosted one after waiting `priority` minutes. With every priority 0 the term grows with the wait
//   alone, so the order is 0066's FIFO;
// - flows.deleted_at: Excluir fluxo marks every version (runs keep pointing at theirs); a stored plan may delete;
// - due_flow_maps: the open map node runs the scheduler tick polls (security definer like due_flow_waits: the tick
//   reads every tenant's).
const NODE_KINDS = [
  'job',
  'wait',
  'branch',
  'park',
  'finish',
  'join',
  'race',
  'pull_request',
  'cleanup',
  'measure',
  'revert',
  'patrol',
  'approval',
  'map',
  'action',
  'enqueue',
]

const DUE_FLOW_MAPS = `create function due_flow_maps()
  returns table (tenant_id uuid, flow_run_id uuid)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$
    select n.tenant_id, n.flow_run_id from public.flow_node_runs n
    where n.kind = 'map' and n.ended_at is null
  $$`

const STATEMENTS = [
  'alter table flow_node_runs drop constraint flow_node_runs_kind_check',
  `alter table flow_node_runs add constraint flow_node_runs_kind_check check (kind in (${NODE_KINDS.map((k) => `'${k}'`).join(', ')}))`,
  // 0029's unnamed `kind = 'wait' or wake_at is null`: an approval and a map wake at their deadline, an action at its
  // call (and its lease).
  'alter table flow_node_runs drop constraint flow_node_runs_check2',
  `alter table flow_node_runs add constraint flow_node_runs_wake_check
    check (kind in ('wait', 'approval', 'map', 'action') or wake_at is null)`,
  'alter table flow_runs add column parent_node_run_id uuid',
  'alter table flow_runs add column map_index integer check (map_index >= 0)',
  'alter table flow_runs add constraint flow_runs_map_child check ((parent_node_run_id is null) = (map_index is null))',
  `alter table flow_runs add constraint flow_runs_parent_node_run foreign key (tenant_id, parent_node_run_id)
    references flow_node_runs (tenant_id, id)`,
  'create unique index flow_runs_map_child_index on flow_runs (parent_node_run_id, map_index) where parent_node_run_id is not null',
  'create index flow_runs_parent_node_run_id on flow_runs (tenant_id, parent_node_run_id)',
  'alter table flow_runs add column dedup_key text check (char_length(dedup_key) between 1 and 300)',
  `create unique index flow_runs_live_dedup on flow_runs (project_id, flow_key, dedup_key)
    where state = 'running' and dedup_key is not null`,
  'alter table jobs add column priority smallint not null default 0 check (priority between 0 and 50)',
  'alter table flows add column deleted_at timestamptz',
  'alter table flow_plans drop constraint flow_plans_action_check',
  "alter table flow_plans add constraint flow_plans_action_check check (action in ('apply', 'rollback', 'delete'))",
  DUE_FLOW_MAPS,
  'revoke all on function due_flow_maps() from public',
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
    join public.projects p on p.id = r.project_id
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
      and p.dispatch_paused_reason is null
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
    order by q.priority desc, r.prioritized_at desc nulls last,
      j.priority + least(floor(extract(epoch from now() - r.queued_at) / 60), 60) desc, r.queued_at, r.id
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

export function esteiraEngine({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
      await sql`grant execute on function due_flow_maps() to ${sql.id(appRole)}`.execute(db)
    },
  }
}
