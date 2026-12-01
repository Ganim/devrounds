import { type Kysely, sql } from 'kysely'
import type { Migration } from 'kysely/migration'

// Pinned flow versions and ordered review comment edits (P4-T22, after the post-merge review).
//
// schedules.flow_id: the flow version a flow schedule fires, fixed when the schedule is put. A later `flow set` makes
// a new version that the schedule refuses to start (flows/service.ts startFlowRunIn, DR330) until it is put again, so
// a schedule never runs, as the member who put it, a flow that member did not see. Existing flow schedules pin the
// latest version of their flow, which is what they fired so far.
//
// patrols.act_flow_id/act_flow_key: the act flow version the person confirmed when arming; the sweep dispatches only
// that version. The sweep flow's pin is the patrol schedule's flow_id. Armed patrols pin their act flow's latest
// version, as above.
//
// review_comments.source_updated_at: when the code host last changed the comment. An edit delivered out of order (an
// older updated_at) leaves the stored body as it is. Existing rows take their creation time.
const STATEMENTS = [
  'alter table schedules add column flow_id uuid',
  `update schedules s set flow_id = (
    select f.id from flows f where f.project_id = s.project_id and f.key = s.flow_key order by f.version desc limit 1)
  where s.flow_key is not null`,
  'alter table schedules add foreign key (tenant_id, flow_id, flow_key) references flows (tenant_id, id, key)',
  'alter table schedules add constraint schedules_flow_pin_check check ((flow_key is null) = (flow_id is null))',
  'create index schedules_flow_id on schedules (tenant_id, flow_id, flow_key)',

  'alter table patrols add column act_flow_id uuid',
  `alter table patrols add column act_flow_key text check (act_flow_key ~ '^[a-z][a-z0-9-]{0,99}$')`,
  `update patrols p set act_flow_key = v.document -> 'act' ->> 'flow'
  from patrol_versions v where v.id = p.armed_version_id and v.document -> 'act' ->> 'flow' is not null`,
  `update patrols p set act_flow_id = (
    select f.id from flows f where f.project_id = p.project_id and f.key = p.act_flow_key order by f.version desc limit 1)
  where p.act_flow_key is not null`,
  // A pinned act flow that no longer exists cannot be: flows are never deleted. A key with no flow at all unpins.
  'update patrols set act_flow_key = null where act_flow_id is null',
  'alter table patrols add foreign key (tenant_id, act_flow_id, act_flow_key) references flows (tenant_id, id, key)',
  'alter table patrols add constraint patrols_act_flow_pin_check check ((act_flow_id is null) = (act_flow_key is null))',
  'create index patrols_act_flow_id on patrols (tenant_id, act_flow_id, act_flow_key)',

  'alter table review_comments add column source_updated_at timestamptz',
  'update review_comments set source_updated_at = commented_at',
  'alter table review_comments alter column source_updated_at set not null',
]

export const flowPins: Migration = {
  async up(db: Kysely<unknown>) {
    for (const statement of STATEMENTS) await sql.raw(statement).execute(db)
  },
}
