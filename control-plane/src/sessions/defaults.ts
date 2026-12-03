import { type Static, Type } from '@sinclair/typebox'
import { sql } from 'kysely'
import type { AgentDef } from '../engines/agent-runtime/contract.ts'
import { promptInputs } from '../engines/agent-runtime/prompt.ts'
import { findAgentRuntime } from '../engines/registry.ts'
import { fail } from '../errors/error.ts'
import type { Sessions } from '../executor/gateway.ts'
import { type Ctx, findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import type { Vault } from '../secrets/vault.ts'
import { instruct, type OpenInput, openSession, type SessionCaller } from './service.ts'

// "Novo terminal" in one click (P5-T45, the cx-env V2 `launchTerminal`): a launch opens a session with what the
// project set once in its advanced settings (0059_session_defaults.ts), never with a form before each open. A project
// that set nothing repeats its newest top-level session's job type, directory and machine pin.

export const SessionDefaultsInput = Type.Object(
  {
    jobType: Type.String({ minLength: 1, maxLength: 200 }),
    cwd: Type.String({ minLength: 1, maxLength: 1000 }),
    machine: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()])),
    model: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()])),
    startCommands: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4000 }), { maxItems: 20 })),
  },
  { additionalProperties: false },
)
export type SessionDefaultsInput = Static<typeof SessionDefaultsInput>

/** What a launch opens: the project's defaults, or what its newest top-level session ran (`source`). */
export type LaunchSource = {
  source: 'project' | 'last'
  jobType: string
  cwd: string
  machine: string | null
  model: string | null
  startCommands: string[]
}

const requireHuman = (ctx: Ctx, action: string) => {
  if (ctx.actor.kind !== 'human') fail('DR453', { action })
}

async function projectDefaults(trx: Trx, projectId: string): Promise<LaunchSource | null> {
  const row = await trx
    .selectFrom('session_defaults as d')
    .innerJoin('job_types as t', 't.id', 'd.job_type_id')
    .leftJoin('machines as m', 'm.id', 'd.machine_id')
    .select(['t.key as jobType', 'd.cwd', 'm.name as machine', 'd.model', 'd.start_commands'])
    .where('d.project_id', '=', projectId)
    .executeTakeFirst()
  if (!row) return null
  const { start_commands, ...rest } = row
  return { source: 'project', ...rest, startCommands: start_commands as string[] }
}

async function lastSession(trx: Trx, projectId: string): Promise<LaunchSource | null> {
  const row = await trx
    .selectFrom('sessions as s')
    .innerJoin('runs as r', 'r.id', 's.run_id')
    .innerJoin('job_types as t', 't.id', 'r.job_type_id')
    .innerJoin('jobs as j', 'j.id', 's.job_id')
    .leftJoin('machines as m', 'm.id', 'j.machine_id')
    .select(['t.key as jobType', 'j.cwd', 'm.name as machine'])
    .where('s.project_id', '=', projectId)
    .where('s.parent_session_id', 'is', null)
    .where('t.terminal', 'is not', null)
    .orderBy('s.created_at', 'desc')
    .limit(1)
    .executeTakeFirst()
  return row ? { source: 'last', ...row, model: null, startCommands: [] } : null
}

/** The project's defaults (null when it set none) and what a launch would open now. */
export function getSessionDefaults(ctx: TenantCtx, projectKey: string) {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const defaults = await projectDefaults(trx, project.id)
    return { defaults, launch: defaults ?? (await lastSession(trx, project.id)) }
  })
}

/** Sets what "Novo terminal" opens in the project. Human only: an agent must not choose what members launch. */
export function setSessionDefaults(ctx: Ctx, projectKey: string, input: SessionDefaultsInput) {
  requireHuman(ctx, 'change the session defaults')
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const type =
      (await trx
        .selectFrom('job_types')
        .select(['id', 'terminal'])
        .where('project_id', '=', project.id)
        .where('key', '=', input.jobType)
        .executeTakeFirst()) ?? fail('DR201', { kind: 'job type', key: input.jobType })
    if (type.terminal === null) {
      fail('DR101', { path: '/jobType', reason: `job type ${input.jobType} has no terminal block` })
    }
    let machineId: string | null = null
    if (input.machine) {
      const name = input.machine
      machineId = (
        (await trx
          .selectFrom('machines')
          .select('id')
          .where('name', '=', name)
          .where('revoked_at', 'is', null)
          .executeTakeFirst()) ?? fail('DR201', { kind: 'machine', key: name })
      ).id
    }
    const values = {
      job_type_id: type.id,
      cwd: input.cwd.trim(),
      machine_id: machineId,
      model: input.model ?? null,
      start_commands: JSON.stringify((input.startCommands ?? []).map((c) => c.trim()).filter(Boolean)),
      updated_by: ctx.actor.id,
    }
    await trx
      .insertInto('session_defaults')
      .values({ tenant_id: ctx.tenantId, project_id: project.id, ...values })
      .onConflict((oc) => oc.columns(['tenant_id', 'project_id']).doUpdateSet({ ...values, updated_at: sql`now()` }))
      .execute()
    return { defaults: await projectDefaults(trx, project.id) }
  })
}

/** Forgets the project's defaults: launches repeat the newest session again. */
export function clearSessionDefaults(ctx: Ctx, projectKey: string) {
  requireHuman(ctx, 'change the session defaults')
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    await trx.deleteFrom('session_defaults').where('project_id', '=', project.id).execute()
    return { defaults: null, launch: await lastSession(trx, project.id) }
  })
}

/**
 * Opens a terminal session in one click: the project's defaults, else its newest top-level session's job (DR336 with
 * neither). Every prompt input the job type reads starts empty, so the agent opens idle as cx-env's does; a model
 * other than the job type's and the start commands are queued right after the open, in that order.
 */
export async function launchSession(caller: SessionCaller, gateway: Sessions, vault: Vault, projectKey: string) {
  const plan = await run(caller.ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const source =
      (await projectDefaults(trx, project.id)) ??
      (await lastSession(trx, project.id)) ??
      fail('DR336', { project: projectKey })
    const type = await trx
      .selectFrom('job_types')
      .select('agent')
      .where('project_id', '=', project.id)
      .where('key', '=', source.jobType)
      .executeTakeFirstOrThrow()
    const agent = type.agent as AgentDef | null
    const runtime = agent ? findAgentRuntime(agent.runtime) : undefined
    const modelCommand = runtime?.mode === 'cli' ? runtime.terminalCatalog?.modelCommand : undefined
    const switchModel = source.model && modelCommand && source.model !== agent?.model
    const open: OpenInput = {
      jobTypeKey: source.jobType,
      cwd: source.cwd,
      mode: 'hidden',
      ...(source.machine ? { machineName: source.machine } : {}),
      ...(agent ? { input: Object.fromEntries(promptInputs(agent.prompt).map((key) => [key, ''])) } : {}),
    }
    const after = [...(switchModel ? [`/${modelCommand} ${source.model}`] : []), ...source.startCommands]
    return { open, after }
  })
  const opened = await openSession(caller, projectKey, plan.open)
  let view = opened
  for (const body of plan.after)
    view = await instruct(caller, gateway, vault, projectKey, opened.id, { kind: 'prompt', body })
  return view
}
