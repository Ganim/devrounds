import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// Workspaces (P6-T13, P6 design §2.D 18, §F): a job names a repository and a ref instead of a cwd, and the machine
// that takes it keeps a mirror of the repository and checks the ref out per run (workspaces/checkout.ts).
//
// - workspaces: one row per machine, project and repository whose mirror the machine holds, written when a run by
//   that workspace starts there (runs/record.ts). `root` is the mirror's directory name under the executor's
//   workspaces directory, never an absolute path. `bytes` is null until an executor reports a mirror's size.
// - jobs.workspace: {repo, ref} of a job made with `workspace:`; its cwd is then ''.
// - claim_run (0084's, two conditions added): a workspace run goes only to a machine whose executor speaks feature
//   workspace (machines.capabilities.workspace, set by the gateway from the negotiated features). It goes to a cold
//   machine (no mirror of the repository) only when no live machine (a report in the last 90 s) holds one or the run has
//   waited 30 s, so a repository is cloned once per machine that needs it and not once per run, and a busy warm
//   machine delays a run by at most that wait. A pinned run goes where it is pinned.
const STATEMENTS = [
  `create table workspaces (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    machine_id uuid not null,
    repo text not null check (repo ~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'),
    root text not null check (root ~ '^[A-Za-z0-9_.-]+$'),
    last_fetch_at timestamptz not null default now(),
    bytes bigint check (bytes >= 0),
    created_at timestamptz not null default now(),
    unique (tenant_id, machine_id, project_id, repo),
    foreign key (tenant_id, project_id) references projects (tenant_id, id),
    foreign key (tenant_id, machine_id) references machines (tenant_id, id)
  )`,
  'create index workspaces_project_repo on workspaces (tenant_id, project_id, repo)',
  'create index workspaces_machine on workspaces (machine_id)',
  ...isolate('workspaces', 'tenant_id'),
  'alter table jobs add column workspace jsonb',
  `create or replace function claim_run(
    p_machine uuid, p_free bigint, p_reserve bigint, p_offer_timeout_s int, p_running_used bigint default 0
  )
  returns table (tenant_id uuid, run_id uuid, memory_need bigint)
  language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
  as $$
  declare
    v_tenant uuid;
    v_modes jsonb;
    v_workspace boolean;
    v_in_flight bigint;
    v_run uuid;
    v_need bigint;
  begin
    select m.tenant_id, coalesce(m.capabilities -> 'isolation', '[]'::jsonb),
      coalesce((m.capabilities ->> 'workspace')::boolean, false)
      into v_tenant, v_modes, v_workspace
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
      and (jt.isolation is null or v_modes ? (jt.isolation ->> 'mode'))
      and (j.workspace is null or (v_workspace and (
        j.machine_id is not null
        or r.pinned_machine_id is not null
        or r.queued_at <= now() - interval '30 seconds'
        or exists (
          select 1 from public.workspaces w
          where w.machine_id = p_machine and w.project_id = r.project_id and w.repo = j.workspace ->> 'repo'
        )
        or not exists (
          select 1
          from public.workspaces w
          join public.machines wm on wm.id = w.machine_id
          where w.project_id = r.project_id and w.repo = j.workspace ->> 'repo'
            and wm.revoked_at is null and wm.last_seen_at > now() - interval '90 seconds'
        )
      )))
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

export const workspaces: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
