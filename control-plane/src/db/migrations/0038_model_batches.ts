import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'
import { isolate } from './0001_core.ts'
import type { MigrationOptions } from './index.ts'

// Model batches (P4-T21, engines/agent-runtime/batches.ts): the queued runs of an agent job type with
// `model_batch: true` go to the model provider as one asynchronous batch request instead of to an executor. The
// control plane submits them, polls the batch and lands each answer on its run; no machine ever holds such a run.
//
// - model_batches: one submitted batch, its provider and the provider's id for it. `submitting` is written before the
//   HTTP call, so a batch whose control plane stopped mid-call is found and its runs end (they cannot be told apart
//   from a call that never reached the provider).
// - runs.model_batch_id: the batch a run went in. A run in a batch is running with no machine, which the placed-run
//   check (0017) now allows for it alone.
// - claim_run: 0033's, plus a job type with `model_batch` is never offered to a machine.
// - model_batch_tenants: the tenants with batch work (queued batch runs, open batches), read across tenants by each
//   tick before any tenant is chosen, as due_schedules (0014); the work itself happens inside the tenant.
const TABLES = [
  `create table model_batches (
    id uuid primary key default gen_random_uuid(),
    tenant_id uuid not null references tenants (id),
    project_id uuid not null,
    provider text not null check (provider ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
    state text not null default 'submitting' check (state in ('submitting', 'in_progress', 'ended', 'failed')),
    external_id text check (length(external_id) between 1 and 200),
    requests int not null check (requests between 1 and 100000),
    created_at timestamptz not null default now(),
    submitted_at timestamptz,
    expires_at timestamptz,
    next_poll_at timestamptz,
    ended_at timestamptz,
    error text check (length(error) <= 4000),
    unique (tenant_id, id),
    check (state in ('submitting', 'failed') or external_id is not null),
    foreign key (tenant_id, project_id) references projects (tenant_id, id)
  )`,
  'alter table runs add column model_batch_id uuid',
  `alter table runs add constraint runs_model_batch_fk
    foreign key (tenant_id, model_batch_id) references model_batches (tenant_id, id)`,
  'alter table runs drop constraint runs_placed_machine_check',
  `alter table runs add constraint runs_placed_machine_check
    check (machine_id is not null or model_batch_id is not null or state not in ('offered', 'admitted', 'running'))`,
]

const INDEXES = [
  'create index model_batches_project on model_batches (tenant_id, project_id)',
  // Whole, not partial: the foreign key guard (tenancy/scope.test.ts) only counts a full index.
  'create index runs_model_batch on runs (tenant_id, model_batch_id)',
  // Read across tenants by every tick.
  `create index model_batches_open on model_batches (next_poll_at) where state in ('submitting', 'in_progress')`,
]

const BATCHED = `coalesce(jt.agent ->> 'model_batch', 'false') = 'true'`

const TENANTS = `create function model_batch_tenants()
  returns table (tenant_id uuid)
  language sql stable security definer set search_path = pg_catalog, public, pg_temp
  as $$
    select r.tenant_id
    from public.runs r
    join public.job_types jt on jt.id = r.job_type_id
    where r.state = 'queued' and r.not_before <= now() and ${BATCHED}
    union
    select b.tenant_id from public.model_batches b where b.state in ('submitting', 'in_progress')
  $$`

const DROP = 'drop function claim_run(uuid, bigint, bigint, int, bigint)'
const FUNCTION = 'claim_run(uuid, bigint, bigint, int, bigint)'

const CLAIM_RUN = `create function claim_run(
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
      and not (jt.agent is not null and ${BATCHED})
    order by q.priority desc, r.queued_at, r.id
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
  $$`

export function modelBatches({ appRole }: MigrationOptions): Migration {
  return {
    async up(db: Kysely<unknown>) {
      for (const statement of [
        ...TABLES,
        ...isolate('model_batches', 'tenant_id'),
        ...INDEXES,
        TENANTS,
        'revoke all on function model_batch_tenants() from public',
        DROP,
        CLAIM_RUN,
        `revoke all on function ${FUNCTION} from public`,
      ])
        await sql.raw(statement).execute(db)
      await sql`grant execute on function model_batch_tenants() to ${sql.id(appRole)}`.execute(db)
      await sql`grant execute on function ${sql.raw(FUNCTION)} to ${sql.id(appRole)}`.execute(db)
    },
  }
}
