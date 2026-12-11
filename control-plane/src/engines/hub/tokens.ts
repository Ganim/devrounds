import { createHash, randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import type { Database, MaxRisk, RunState } from '../../db/schema.ts'
import { fail } from '../../errors/error.ts'
import type { JobTypeHub } from '../../job-types/file.ts'
import type { Trx } from '../../planning/resolve.ts'
import type { HubScope } from '../../policy/hub.ts'
import { withTenant } from '../../tenancy/scope.ts'

// Per-run hub tokens (P4 design §2.B 11, migrations/0036_hub.ts). A token is minted in the dispatch transaction for
// each Offer of a run whose job type has a `hub` block and reaches the run only through the Offer's secret_env. It is
// good while its run is admitted or running on the machine it was offered to; the moment the run ends, every token
// of it is refused (DR454), with nothing to revoke. expires_at only bounds a token whose run never ends in the
// database (an executor that vanished): the run's timeout plus a day for admission and orphan handling.

const PREFIX = 'drh_'
// 32 random bytes in base64url are always 43 characters.
const TOKEN = /^drh_[A-Za-z0-9_-]{43}$/
const EXPIRY_MARGIN_S = 86_400
// States in which a run's process may exist: the executor admitted it (it may spawn before RunStarted arrives) or it
// is running.
export const LIVE_RUN_STATES: readonly RunState[] = ['admitted', 'running']

const hashOf = (token: string) => createHash('sha256').update(token).digest()

/** A fresh token for run `runId`, its hash stored with the job type's hub block; the plaintext leaves only here. */
export async function mintHubToken(
  trx: Trx,
  tenantId: string,
  runId: string,
  hub: JobTypeHub,
  timeoutS: number,
): Promise<string> {
  const token = PREFIX + randomBytes(32).toString('base64url')
  await trx
    .insertInto('hub_tokens')
    .values({
      tenant_id: tenantId,
      run_id: runId,
      token_hash: hashOf(token),
      role: hub.serve ? 'server' : 'client',
      families: hub.families,
      max_risk: hub.max_risk,
      allow_publish: hub.allow_publish,
      expires_at: sql<Date>`now() + make_interval(secs => ${timeoutS + EXPIRY_MARGIN_S})`,
    })
    .execute()
  return token
}

/**
 * Who is calling: the client run, its task and member, the machine both runs are on, and what its token allows. A
 * human member reading from the web (calls.ts memberReadCaller) has no run and no machine: `runId` and `machineId`
 * are null, and its project is the page's, or none for the tenant-wide secrets only.
 */
export type HubCaller = {
  tenantId: string
  runId: string | null
  projectId: string | null
  taskId: string | null
  memberId: string
  machineId: string | null
  scope: HubScope
  // A person's login secret the call acts as (calls.ts memberActionCaller): the tool's read of it is refused (DR459)
  // unless that very row is `memberId`'s, checked in the same read that hands the value out.
  actsAs?: string
  // The client run is an experiment arm (jobs.experiment, experiments/driver.ts): a publish-external tool answers a
  // recorded stub instead of reaching the provider (calls.ts), so a scored candidate never comments or merges for real.
  experiment?: boolean
}

async function tenantOf(db: Kysely<Database>, token: string | undefined): Promise<{ tenant: string; id: string }> {
  if (token === undefined || !TOKEN.test(token)) return fail('DR454')
  const { rows } = await sql<{ tenant_id: string; token_id: string }>`
    select tenant_id, token_id from resolve_hub_token(${hashOf(token)})`.execute(db)
  const row = rows[0] ?? fail('DR454')
  return { tenant: row.tenant_id, id: row.token_id }
}

function liveToken(trx: Trx, tokenId: string) {
  return trx
    .selectFrom('hub_tokens as t')
    .innerJoin('runs as r', 'r.id', 't.run_id')
    .innerJoin('jobs as j', 'j.id', 'r.job_id')
    .select([
      't.role',
      't.families',
      't.max_risk',
      't.allow_publish',
      'r.id as run_id',
      'r.state',
      'r.machine_id',
      'r.project_id',
      'j.task_id',
      'j.created_by',
      'j.id as job_id',
      sql<boolean>`j.experiment is not null`.as('experiment'),
    ])
    .where('t.id', '=', tokenId)
    .executeTakeFirst()
}

/**
 * The caller of one hub request: `serverToken` must be the live token of a serving hub run and `clientToken` the live
 * token of a client run, in one tenant, both on the same machine. Anything else is DR454, the same for every cause,
 * so a caller learns nothing about which part was wrong. Missing machine tokens are not an option: the hub's own run
 * token is its machine identity, and it dies with the hub run too.
 */
export async function resolveHubCaller(
  db: Kysely<Database>,
  serverToken: string | undefined,
  clientToken: string | undefined,
): Promise<HubCaller> {
  const server = await tenantOf(db, serverToken)
  const client = await tenantOf(db, clientToken)
  if (server.tenant !== client.tenant) fail('DR454')
  return withTenant(db, client.tenant, async (trx) => {
    const hub = await liveToken(trx, server.id)
    const run = await liveToken(trx, client.id)
    const live = (row: typeof run) =>
      row !== undefined && LIVE_RUN_STATES.includes(row.state) && row.machine_id !== null
    if (!hub || !run || !live(hub) || !live(run)) return fail('DR454')
    if (hub.role !== 'server' || run.role !== 'client' || hub.machine_id !== run.machine_id) return fail('DR454')
    return {
      tenantId: client.tenant,
      runId: run.run_id,
      projectId: run.project_id,
      taskId: run.task_id,
      memberId: run.created_by,
      machineId: run.machine_id as string,
      scope: { families: run.families, maxRisk: run.max_risk as MaxRisk, allowPublish: run.allow_publish },
      experiment: run.experiment,
    }
  })
}

/** The machine's hub run itself, calling with its own token only (its browser pool report, engines/browser/pool.ts). */
// `startedByHuman`: what the hub run launches is a person's own (engines/browser/drawer.ts hands logins only to such
// a run). The job type's launch is human-only for serving types (job-types/service.ts requireHumanForHub); see
// enqueuedByHuman for the job's own args and env.
export type HubServer = { tenantId: string; runId: string; machineId: string; startedByHuman: boolean }

/**
 * Whether job `jobId` was enqueued directly by a human member, so its own args and env (jobs.args, jobs.env, read by
 * args_from_job and job_env) are that person's. created_by alone is not enough: a flow run's job and a schedule's
 * job carry the human who started the flow or set the schedule, while the args, env and input came from a flow or
 * schedule document an agent may have written. So a job a flow node or a schedule made never counts. A service's job
 * counts when its started_by is a human: `run start` stores that person's args and env on the service with them
 * (scheduler/services.ts claimService), and every restart copies both.
 */
async function enqueuedByHuman(trx: Trx, jobId: string): Promise<boolean> {
  const job = await trx
    .selectFrom('jobs as j')
    .innerJoin('members as m', 'm.id', 'j.created_by')
    .leftJoin('services as s', 's.id', 'j.service_id')
    .leftJoin('members as sm', 'sm.id', 's.started_by')
    .select(['m.kind', 'j.schedule_id', 'j.service_id', 'sm.kind as service_kind'])
    .select((eb) =>
      eb.exists(eb.selectFrom('flow_node_runs as f').select('f.id').whereRef('f.job_id', '=', 'j.id')).as('by_flow'),
    )
    .where('j.id', '=', jobId)
    .executeTakeFirst()
  if (job === undefined || job.kind !== 'human' || job.schedule_id !== null || job.by_flow) return false
  return job.service_id === null || job.service_kind === 'human'
}

/** The live serving hub run behind `token`; DR454 for anything else, as for a hub call. */
export async function resolveHubServer(db: Kysely<Database>, token: string | undefined): Promise<HubServer> {
  const found = await tenantOf(db, token)
  return withTenant(db, found.tenant, async (trx) => {
    const row = await liveToken(trx, found.id)
    if (row?.role !== 'server' || !LIVE_RUN_STATES.includes(row.state) || row.machine_id === null) {
      return fail('DR454')
    }
    return {
      tenantId: found.tenant,
      runId: row.run_id,
      machineId: row.machine_id,
      startedByHuman: await enqueuedByHuman(trx, row.job_id),
    }
  })
}

/** A run calling the control plane with its own hub token (sessions/service.ts): the run, its project and member. */
export type RunCaller = { tenantId: string; runId: string; projectId: string; memberId: string }

/**
 * The live run behind hub token `token`, of either role: a terminal session reports and opens child sessions with
 * it (api/session-routes.ts). DR454 for anything else, as for a hub call.
 */
export async function resolveRunToken(db: Kysely<Database>, token: string | undefined): Promise<RunCaller> {
  const found = await tenantOf(db, token)
  return withTenant(db, found.tenant, async (trx) => {
    const row = await liveToken(trx, found.id)
    if (!row || !LIVE_RUN_STATES.includes(row.state)) return fail('DR454')
    return { tenantId: found.tenant, runId: row.run_id, projectId: row.project_id, memberId: row.created_by }
  })
}

/**
 * A client run calling the control plane itself with its own hub token, not through its machine's hub: the visual
 * check uploads the screenshots it took (visual/service.ts). Same caller as a hub call, scope included, so
 * putArtifact's family and risk checks and its audit apply unchanged. DR454 for anything but a live client token.
 */
export async function resolveClientCaller(db: Kysely<Database>, token: string | undefined): Promise<HubCaller> {
  const found = await tenantOf(db, token)
  return withTenant(db, found.tenant, async (trx) => {
    const run = await liveToken(trx, found.id)
    if (run?.role !== 'client' || !LIVE_RUN_STATES.includes(run.state)) return fail('DR454')
    return {
      tenantId: found.tenant,
      runId: run.run_id,
      projectId: run.project_id,
      taskId: run.task_id,
      memberId: run.created_by,
      machineId: run.machine_id,
      scope: { families: run.families, maxRisk: run.max_risk as MaxRisk, allowPublish: run.allow_publish },
      experiment: run.experiment,
    }
  })
}

/** Whether `token` has the shape of a hub token, which a member route must never take as a member token. */
export const isHubToken = (token: string | undefined): boolean => token?.startsWith(PREFIX) === true
