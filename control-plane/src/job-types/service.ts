import { sql } from 'kysely'
import type { FailureClass } from '../db/schema.ts'
import type { AgentDef } from '../engines/agent-runtime/contract.ts'
import type { JobTypeEnvironment } from '../environments/index.ts'
import { fail } from '../errors/error.ts'
import { requireShippable, type ShipChoice } from '../experiments/service.ts'
import { ENGINE_JOB_TYPE_PREFIX } from '../flows/code-node.ts'
import { type Ctx, findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import type { ClassifyRule } from '../runs/classify.ts'
import {
  findJobTypeIssue,
  isPinnedImage,
  type JobTypeCapture,
  type JobTypeDef,
  type JobTypeFile,
  type JobTypeHub,
  type JobTypeIsolation,
  type JobTypeSecret,
  type JobTypeService,
  type JobTypeTerminal,
  withDefaults,
} from './file.ts'

const COLUMNS = [
  'id',
  'key',
  'program',
  'args',
  'env_allow',
  'timeout_s',
  'orphan_policy',
  'classify',
  'max_attempts',
  'retry_backoff_s',
  'retry_on',
  'args_from_job',
  'job_env',
  'env_set',
  'secrets',
  'need_bytes',
  'environment',
  'agent',
  'stall_s',
  'expect_result',
  'capture',
  'isolation',
  'hub',
  'terminal',
  'service',
] as const

type JobTypeRow = {
  id: string
  key: string
  program: string
  args: unknown
  env_allow: string[]
  timeout_s: number
  orphan_policy: 'kill' | 'let_finish'
  classify: unknown
  max_attempts: number
  retry_backoff_s: number
  retry_on: FailureClass[]
  args_from_job: boolean
  job_env: string[]
  env_set: unknown
  secrets: unknown
  need_bytes: string | null
  environment: unknown
  agent: unknown
  stall_s: number | null
  expect_result: boolean
  capture: unknown
  isolation: unknown
  hub: unknown
  terminal: unknown
  service: unknown
}

const MIB = 1048576n

export function toDef(row: JobTypeRow): JobTypeDef {
  return {
    key: row.key,
    command: { program: row.program, args: row.args as string[] },
    env: row.env_allow,
    timeout_s: row.timeout_s,
    orphan_policy: row.orphan_policy,
    classify: row.classify as ClassifyRule[],
    retry: { max_attempts: row.max_attempts, backoff_s: row.retry_backoff_s, on: row.retry_on },
    args_from_job: row.args_from_job,
    job_env: row.job_env,
    env_set: row.env_set as Record<string, string>,
    secrets: row.secrets as JobTypeSecret[],
    need_mb: row.need_bytes === null ? null : Number(BigInt(row.need_bytes) / MIB),
    environment: row.environment as JobTypeEnvironment | null,
    agent: row.agent as AgentDef | null,
    stall_s: row.stall_s,
    expect_result: row.expect_result,
    capture: row.capture as JobTypeCapture | null,
    isolation: row.isolation as JobTypeIsolation | null,
    hub: row.hub as JobTypeHub | null,
    terminal: row.terminal as JobTypeTerminal | null,
    service: row.service as JobTypeService | null,
  }
}

export async function findJobType(trx: Trx, projectId: string, key: string): Promise<JobTypeRow> {
  const row = await trx
    .selectFrom('job_types')
    .select(COLUMNS)
    .where('project_id', '=', projectId)
    .where('key', '=', key)
    .executeTakeFirst()
  return row ?? fail('DR201', { kind: 'job type', key })
}

/** Every job type of the project, by key: what the flow plan's warnings and the node catalog read. */
export async function jobTypeDefs(trx: Trx, projectId: string): Promise<Map<string, JobTypeDef>> {
  const rows = await trx.selectFrom('job_types').select(COLUMNS).where('project_id', '=', projectId).execute()
  return new Map(rows.map((row) => [row.key, toDef(row)]))
}

// What a serving hub runs and with what: an agent changing any of it would put its own process where the browser
// drawer's logins are handed over (engines/browser/drawer.ts).
const serveLaunch = (def: JobTypeDef) =>
  JSON.stringify([
    def.command,
    def.env,
    def.env_set,
    def.job_env,
    def.args_from_job,
    def.secrets,
    def.environment,
    def.agent,
  ])

/**
 * What only a human may give a job type's hub block (P4 design §2.B 12): a publish-external tool in allow_publish the
 * stored job type does not already list, `serve` (the machine's hub process) where it is not already set, and any
 * change to what a serving job type launches (command, args, env), so a serving hub only ever runs what a human set.
 */
async function requireHumanForHub(trx: Trx, projectId: string, def: JobTypeDef): Promise<void> {
  if (def.hub === null) return
  const stored = await trx
    .selectFrom('job_types')
    .select(COLUMNS)
    .where('project_id', '=', projectId)
    .where('key', '=', def.key)
    .executeTakeFirst()
  const before = stored === undefined ? null : toDef(stored)
  if (def.hub.allow_publish.some((tool) => !(before?.hub?.allow_publish ?? []).includes(tool))) {
    fail('DR453', { action: 'let a job type publish externally (hub.allow_publish)' })
  }
  if (def.hub.serve && before?.hub?.serve !== true) {
    fail('DR453', { action: 'make a job type serve the hub (hub.serve)' })
  }
  if (def.hub.serve && before !== null && serveLaunch(def) !== serveLaunch(before)) {
    fail('DR453', { action: 'change what a hub-serving job type runs (command, args or env)' })
  }
}

/**
 * Creates or replaces the job type `input.key` of the project. Runs read the classify rules and the retry policy
 * when they end, so a change also applies to runs still in flight.
 */
/**
 * Creates or replaces a job type. A change to its stored agent block ships only with `choice`: a passed experiment of
 * that very block, or a human's reason to skip one (experiments/service.ts requireShippable, DR371).
 */
export async function putJobType(
  ctx: Ctx,
  projectKey: string,
  input: JobTypeFile,
  choice: ShipChoice = {},
): Promise<JobTypeDef> {
  const issue = findJobTypeIssue(input)
  if (issue) fail('DR101', issue)
  // The engine writes its own job types (flows/engine.ts code nodes); a tenant's would replace what they run.
  if (input.key.startsWith(ENGINE_JOB_TYPE_PREFIX)) {
    fail('DR101', {
      path: '/key',
      reason: `must not start with ${ENGINE_JOB_TYPE_PREFIX}: DevRounds owns those job types`,
    })
  }
  const def = withDefaults(input)
  if (def.isolation?.image != null && !isPinnedImage(def.isolation.image)) {
    fail('DR107', { image: def.isolation.image, path: '/isolation/image' })
  }
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    if (ctx.actor.kind !== 'human') await requireHumanForHub(trx, project.id, def)
    const shipped = await requireShippable(trx, ctx, project.id, def.key, def.agent, choice)
    await writeJobType(trx, ctx.tenantId, project.id, def)
    if (shipped !== undefined) {
      await trx
        .updateTable('job_types')
        .set({ experiment_id: shipped })
        .where('project_id', '=', project.id)
        .where('key', '=', def.key)
        .execute()
    }
    return def
  })
}

/** Creates or replaces the job type `def.key` of the project inside `trx`, unchecked: the caller checked it. */
export async function writeJobType(trx: Trx, tenantId: string, projectId: string, def: JobTypeDef): Promise<void> {
  const values = {
    program: def.command.program,
    args: JSON.stringify(def.command.args),
    env_allow: def.env,
    timeout_s: def.timeout_s,
    orphan_policy: def.orphan_policy,
    classify: JSON.stringify(def.classify),
    max_attempts: def.retry.max_attempts,
    retry_backoff_s: def.retry.backoff_s,
    retry_on: def.retry.on,
    args_from_job: def.args_from_job,
    job_env: def.job_env,
    env_set: JSON.stringify(def.env_set),
    secrets: JSON.stringify(def.secrets),
    need_bytes: def.need_mb === null ? null : (BigInt(def.need_mb) * MIB).toString(),
    environment: def.environment === null ? null : JSON.stringify(def.environment),
    agent: def.agent === null ? null : JSON.stringify(def.agent),
    stall_s: def.stall_s,
    expect_result: def.expect_result,
    capture: def.capture === null ? null : JSON.stringify(def.capture),
    isolation: def.isolation === null ? null : JSON.stringify(def.isolation),
    hub: def.hub === null ? null : JSON.stringify(def.hub),
    terminal: def.terminal === null ? null : JSON.stringify(def.terminal),
    service: def.service === null ? null : JSON.stringify(def.service),
  }
  await trx
    .insertInto('job_types')
    .values({ tenant_id: tenantId, project_id: projectId, key: def.key, ...values })
    // A re-apply with the same values leaves the row alone: updated_at bounds the run cache (jobs/cache.ts), so a
    // no-op put must not throw away every cached run of the job type.
    .onConflict((oc) =>
      oc
        .columns(['project_id', 'key'])
        .doUpdateSet({ ...values, updated_at: sql<Date>`now()` })
        .where(
          sql<boolean>`(${sql.join(Object.keys(values).map((c) => sql.ref(`job_types.${c}`)))}) is distinct from (${sql.join(Object.keys(values).map((c) => sql.ref(`excluded.${c}`)))})`,
        ),
    )
    .execute()
}

export function getJobType(ctx: TenantCtx, projectKey: string, key: string): Promise<JobTypeDef> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    return toDef(await findJobType(trx, project.id, key))
  })
}

export type JobTypeSummary = { key: string; program: string; agent: boolean; argsFromJob: boolean }

/** The project's job types by key, as the web flow editor's palette offers them (a job node per job type). */
export function listJobTypes(ctx: TenantCtx, projectKey: string): Promise<JobTypeSummary[]> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await trx
      .selectFrom('job_types')
      .select(['key', 'program', 'agent', 'args_from_job'])
      .where('project_id', '=', project.id)
      .orderBy('key')
      .execute()
    return rows.map((r) => ({ key: r.key, program: r.program, agent: r.agent !== null, argsFromJob: r.args_from_job }))
  })
}
