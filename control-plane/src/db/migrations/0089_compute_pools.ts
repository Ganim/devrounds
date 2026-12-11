import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'

// Compute pools (P6-T02, P6 design §2.C 13-17, §2R R8, §3.E): machines DevRounds provisions and releases itself.
//
// - compute_pools: one per tenant and key, written only by a human (compute/service.ts setPool). `provider` local and
//   vps print a pair code bound to the pool for a person to use; vps-container starts each machine as a rootless
//   container on a host executor of the same tenant (compute/vps-container.ts). `spec` holds the provider's knobs
//   (image, memory_mb, cpus). `created_by` is the human who last set the pool: every code minted for it carries them.
// - machines: a pool machine keeps its pool, when it was provisioned, when a drain was asked and when and why it was
//   released. A released machine is also revoked, so its token stops working and its name can be used again.
// - pairing_codes.pool_id: a code minted for a pool; redeem_pairing_code carries it to the machine it creates.
// - queues.pool_id: runs of the queue go only to machines of that pool, and a pool machine takes no other run.
// - compute_events: what the engine did (provision, connected, drain, release, reap, error), for `pool show`.
// - machine_usage: one row per pool machine from pairing to release; machine minutes per day are read from it.
// - tenant_limits: key pool_machines (default 0 in tenancy/limits.ts), so only a tenant the operator allowed gets any.
// - claim_run (0087's, three conditions added): a machine that is draining or released takes nothing; a machine takes
//   only runs of queues of its own pool (none for a machine outside pools); a per_job pool machine takes one run ever.
const STATEMENTS = [
  `create table compute_pools (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    key text not null check (key ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
    provider text not null check (provider in ('local', 'vps', 'vps-container')),
    spec jsonb not null default '{}'::jsonb,
    min int not null default 0 check (min >= 0),
    max int not null default 2 check (max >= 0 and max >= min),
    idle_release_s int not null default 600 check (idle_release_s > 0),
    max_lifetime_s int not null default 14400 check (max_lifetime_s > 0),
    per_job boolean not null default false,
    machine_minutes_per_day int check (machine_minutes_per_day >= 0),
    enabled boolean not null default true,
    created_by uuid not null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    unique (tenant_id, key),
    unique (tenant_id, id),
    foreign key (tenant_id, created_by) references members (tenant_id, id)
  )`,
  'create index compute_pools_created_by on compute_pools (tenant_id, created_by)',
  ...isolate('compute_pools', 'tenant_id'),
  'alter table machines add column pool_id uuid',
  'alter table machines add column provisioned_at timestamptz',
  'alter table machines add column drain_requested_at timestamptz',
  'alter table machines add column released_at timestamptz',
  `alter table machines add column release_reason text
    check (release_reason in ('idle', 'lifetime', 'per_job', 'manual', 'reaped', 'failed'))`,
  'alter table machines add foreign key (tenant_id, pool_id) references compute_pools (tenant_id, id)',
  'create index machines_pool on machines (tenant_id, pool_id)',
  'alter table pairing_codes add column pool_id uuid',
  'alter table pairing_codes add foreign key (tenant_id, pool_id) references compute_pools (tenant_id, id)',
  'create index pairing_codes_pool on pairing_codes (tenant_id, pool_id)',
  'alter table queues add column pool_id uuid',
  'alter table queues add foreign key (tenant_id, pool_id) references compute_pools (tenant_id, id)',
  'create index queues_pool on queues (tenant_id, pool_id)',
  `create table compute_events (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    pool_id uuid not null,
    machine_id uuid,
    machine_name text,
    kind text not null check (kind in ('provision', 'connected', 'drain', 'release', 'reap', 'error')),
    data jsonb not null default '{}'::jsonb,
    at timestamptz not null default now(),
    foreign key (tenant_id, pool_id) references compute_pools (tenant_id, id),
    foreign key (tenant_id, machine_id) references machines (tenant_id, id)
  )`,
  'create index compute_events_pool on compute_events (tenant_id, pool_id, at desc)',
  'create index compute_events_machine on compute_events (tenant_id, machine_id)',
  ...isolate('compute_events', 'tenant_id'),
  `create table machine_usage (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    machine_id uuid not null,
    pool_id uuid,
    started_at timestamptz not null default now(),
    ended_at timestamptz,
    unique (tenant_id, machine_id),
    foreign key (tenant_id, machine_id) references machines (tenant_id, id),
    foreign key (tenant_id, pool_id) references compute_pools (tenant_id, id)
  )`,
  'create index machine_usage_open on machine_usage (tenant_id, started_at) where ended_at is null',
  'create index machine_usage_pool on machine_usage (tenant_id, pool_id)',
  ...isolate('machine_usage', 'tenant_id'),
  'alter table tenant_limits drop constraint tenant_limits_key_check',
  `alter table tenant_limits add constraint tenant_limits_key_check check (key in (
    'api_requests_per_min', 'queued_jobs', 'machines', 'log_bytes_per_day', 'storage_bytes', 'machine_minutes_per_day',
    'pool_machines'
  ))`,
  // 0004's, now carrying the code's pool: the machine starts in the pool, ephemeral, with its usage row open. Same
  // signature, so the grants stay.
  `create or replace function redeem_pairing_code(code_hash bytea, token_hash bytea, os text, version text)
  returns table (tenant_id uuid, machine_id uuid, machine_name text)
  language sql volatile security definer set search_path = pg_catalog, public, pg_temp
  as $$
    with code as (
      update public.pairing_codes c set used_at = now()
      where c.code_hash = redeem_pairing_code.code_hash and c.used_at is null and c.expires_at > now()
      returning c.tenant_id, c.machine_name, c.pool_id
    ), pool as (
      select p.id, p.provider from public.compute_pools p join code on p.id = code.pool_id
    ), machine as (
      insert into public.machines (tenant_id, name, token_hash, os, executor_version, pool_id, provisioned_at,
        compute_provider, lifecycle)
      select code.tenant_id, code.machine_name, redeem_pairing_code.token_hash, redeem_pairing_code.os,
        redeem_pairing_code.version, code.pool_id, case when code.pool_id is null then null else now() end,
        coalesce((select pool.provider from pool), 'local'),
        case when code.pool_id is null then 'persistent' else 'ephemeral' end
      from code
      returning machines.tenant_id, machines.id, machines.name, machines.pool_id
    ), usage as (
      insert into public.machine_usage (tenant_id, machine_id, pool_id)
      select machine.tenant_id, machine.id, machine.pool_id from machine where machine.pool_id is not null
    )
    select machine.tenant_id, machine.id, machine.name from machine
  $$`,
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
    v_pool uuid;
    v_in_flight bigint;
    v_run uuid;
    v_need bigint;
  begin
    select m.tenant_id, coalesce(m.capabilities -> 'isolation', '[]'::jsonb),
      coalesce((m.capabilities ->> 'workspace')::boolean, false), m.pool_id
      into v_tenant, v_modes, v_workspace, v_pool
    from public.machines m
    where m.id = p_machine and m.revoked_at is null
      and m.drain_requested_at is null and m.released_at is null
      and m.tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid;
    if v_tenant is null then
      return;
    end if;

    perform pg_advisory_xact_lock(hashtextextended('devrounds.claim:' || v_tenant::text, 0));

    -- A per_job pool machine runs one run and is then released (compute/engine.ts); under the lock, so two claims
    -- cannot both see it unused.
    if v_pool is not null and exists (
      select 1 from public.compute_pools p where p.id = v_pool and p.per_job
    ) and exists (select 1 from public.runs r where r.machine_id = p_machine) then
      return;
    end if;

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
      and q.pool_id is not distinct from v_pool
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

export const computePools: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
