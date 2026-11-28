import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// Live UI (P5-T02, P5 design call 5): every write to a table the web view reads NOTIFYs `devrounds_live` with
// `{tenant, project, topic, key}`, ids only, and the control plane fans it out to that tenant's SSE streams
// (live/hub.ts), whose clients refetch through the normal tenant-scoped routes. Triggers instead of a notifyLive()
// call in each writer: writes come from services, SQL functions (claim_run, expired_offers) and admin commands, and a
// trigger cannot be forgotten by the next one. NOTIFY is sent on commit, dropped on rollback, and Postgres folds equal
// payloads of one transaction into one, so a bulk write sends one per distinct key; `key` is left out where the client
// would not use it, so those fold per project. Not security definer: it reads only the row it was fired for.
// Arguments: topic, the project column ('' when the table has none: the event goes to every project of the tenant),
// the key column ('' for none).
const FUNCTION = `create function live_notify() returns trigger
  language plpgsql set search_path = pg_catalog, pg_temp
  as $$
  declare
    r jsonb;
  begin
    if tg_op = 'DELETE' then r := to_jsonb(old); else r := to_jsonb(new); end if;
    perform pg_notify('devrounds_live', json_build_object(
      'tenant', r ->> 'tenant_id',
      'project', r ->> tg_argv[1],
      'topic', tg_argv[0],
      'key', r ->> tg_argv[2])::text);
    return null;
  end
  $$`

// [table, topic, project column, key column]. Tables no page reads (members, tokens, pairing codes, idempotency keys,
// learned needs, budgets, member prefs) send nothing. Every topic needs an entry in web/src/data/topics.ts
// (contract.test.ts).
export const WATCHED: [table: string, topic: string, project: string, key: string][] = [
  ['projects', 'plan', 'id', ''],
  ['phases', 'plan', 'project_id', ''],
  ['phase_dependencies', 'plan', '', ''],
  ['tasks', 'plan', 'project_id', ''],
  ['task_dependencies', 'plan', '', ''],
  ['criteria', 'plan', '', ''],
  ['links', 'plan', '', ''],
  ['plan_events', 'plan', 'project_id', ''],
  ['job_types', 'job', 'project_id', ''],
  ['jobs', 'job', 'project_id', ''],
  ['job_batches', 'job', 'project_id', ''],
  ['job_dependencies', 'job', '', ''],
  ['runs', 'run', 'project_id', 'id'],
  ['run_steps', 'run', '', 'run_id'],
  ['run_delays', 'run', '', 'run_id'],
  ['run_results', 'run', '', 'run_id'],
  ['agent_events', 'run', '', 'run_id'],
  ['log_segments', 'log', '', 'run_id'],
  ['queues', 'queue', 'project_id', ''],
  ['queue_job_types', 'queue', '', ''],
  ['schedules', 'queue', 'project_id', ''],
  ['machines', 'machine', '', 'id'],
  ['gates', 'gate', 'project_id', ''],
  ['convention_sets', 'conventions', 'project_id', ''],
  ['convention_checks', 'conventions', 'project_id', ''],
  ['flows', 'flow', 'project_id', ''],
  ['flow_runs', 'flow', 'project_id', ''],
  ['flow_node_runs', 'flow', '', ''],
]

const trigger = ([table, topic, project, key]: [string, string, string, string]) =>
  `create trigger ${table}_live after insert or update or delete on ${table}
    for each row execute function live_notify('${topic}', '${project}', '${key}')`

export const liveNotify: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of [FUNCTION, ...WATCHED.map(trigger)]) await sql.raw(statement).execute(db)
  },
}
