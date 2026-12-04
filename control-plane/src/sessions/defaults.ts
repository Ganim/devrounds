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
  // Null: the project set its folder from the projects dialog before it had a terminal agent; a launch then takes the
  // newest session's (P5-T124).
  jobType: string | null
  cwd: string
  machine: string | null
  model: string | null
  startCommands: string[]
  // cx-env's --dangerously-skip-permissions box: the launch runs in the runtime's skipPermissionsMode.
  skipPermissions: boolean
}

const requireHuman = (ctx: Ctx, action: string) => {
  if (ctx.actor.kind !== 'human') fail('DR453', { action })
}

export async function projectDefaults(trx: Trx, projectId: string): Promise<LaunchSource | null> {
  const row = await trx
    .selectFrom('session_defaults as d')
    .leftJoin('job_types as t', 't.id', 'd.job_type_id')
    .leftJoin('machines as m', 'm.id', 'd.machine_id')
    .select(['t.key as jobType', 'd.cwd', 'm.name as machine', 'd.model', 'd.start_commands', 'd.skip_permissions'])
    .where('d.project_id', '=', projectId)
    .executeTakeFirst()
  if (!row) return null
  const { start_commands, skip_permissions, ...rest } = row
  return {
    source: 'project',
    ...rest,
    startCommands: start_commands as string[],
    skipPermissions: skip_permissions,
  }
}

/** Cleans start commands as the form sends them: one per line, blanks dropped. */
export const cleanCommands = (commands: string[]) => commands.map((c) => c.trim()).filter(Boolean)

/**
 * The projects dialog's launch fields (cx-env openProjectForm): folder, start commands and the skip-permissions box,
 * kept with the rest of the project's defaults (agent, machine, model stay as they were, or unset for a new project).
 */
export async function saveLauncher(
  trx: Trx,
  ctx: Ctx,
  projectId: string,
  i: { cwd: string; startCommands: string[]; skipPermissions: boolean },
) {
  const values = {
    cwd: i.cwd.trim(),
    start_commands: JSON.stringify(cleanCommands(i.startCommands)),
    skip_permissions: i.skipPermissions,
    updated_by: ctx.actor.id,
  }
  await trx
    .insertInto('session_defaults')
    .values({ tenant_id: ctx.tenantId, project_id: projectId, job_type_id: null, ...values })
    .onConflict((oc) => oc.columns(['tenant_id', 'project_id']).doUpdateSet({ ...values, updated_at: sql`now()` }))
    .execute()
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
  return row ? { source: 'last', ...row, model: null, startCommands: [], skipPermissions: false } : null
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
      start_commands: JSON.stringify(cleanCommands(input.startCommands ?? [])),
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

// ---------------------------------------------------------------------------------------------------- Linear play

// The Projetos screen's ▶ (P5-T66, cx-env linear-play.ts and linear-orchestrator.ts @7d69dd2): a launch whose first
// prompt is built here from validated data only, never text the page sends. A task runs `/work <TAG> --auto`; a
// project opens ONE orchestrator that opens a child session per open card (its job type's `terminal.children`).

const LINEAR_TAG = /^[A-Z][A-Z0-9]+(?:-[A-Z][A-Z0-9]+)?-\d+$/
const LINEAR_UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
/** Cards listed in the orchestrator's prompt; past it the prompt says how many were left out. */
export const ORCHESTRATOR_MAX_TAGS = 50
const Tag = Type.String({ pattern: LINEAR_TAG.source, maxLength: 40 })

export const LaunchTarget = Type.Union([
  Type.Object({ linearTag: Tag }, { additionalProperties: false }),
  Type.Object(
    {
      linearProject: Type.Object(
        {
          id: Type.String({ pattern: LINEAR_UUID.source }),
          name: Type.String({ maxLength: 500 }),
          url: Type.String({ maxLength: 1000 }),
          tags: Type.Array(Tag, { minItems: 1, maxItems: 500 }),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
])
export type LaunchTarget = Static<typeof LaunchTarget>

export const workCommand = (tag: string) => `/work ${tag} --auto`

/** Name and URL come from Linear and end up inside a prompt: control characters, quotes and markup are dropped. */
const clean = (value: string, max: number) =>
  value
    .replace(/[\p{Cc}<>"'`\\]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)

function cleanUrl(value: string) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === 'linear.app' ? url.href.slice(0, 200) : ''
  } catch {
    return ''
  }
}

/** The orchestrator's first prompt: fixed text, the project's cleaned name and URL, and TAGs that passed the pattern. */
export function orchestratorPrompt(project: Extract<LaunchTarget, { linearProject: unknown }>['linearProject']) {
  const tags = [...new Set(project.tags)]
  const listed = tags.slice(0, ORCHESTRATOR_MAX_TAGS)
  const omitted = tags.length - listed.length
  const name = clean(project.name, 80) || 'project'
  const url = cleanUrl(project.url)
  const more = omitted > 0 ? ` (+${omitted} more open cards not listed: read them from the project in Linear)` : ''
  return `You orchestrate Linear project "${name}" (${url === '' ? 'no URL' : url}, id ${project.id}). Open cards: ${listed.join(', ')}${more}.
Goal: every card ends implemented or correctly closed. You choose the method.
Re-check each card against origin/trunk, git history and open PRs, then:
- Valid → implement. Preferred: one child session per card: \`devrounds session open <child job type> --cwd <this checkout>\`, then \`devrounds session send <id> --text "${workCommand('<TAG>')}"\` (it uses its own subagents). Small read-only checks may go to your own subagents. Stay within the child limit of your job type.
- On a refusal for the child limit or a busy machine, keep the card queued, wait on a running child (\`devrounds session list --parent <your id>\`), retry. Never bypass the limit. Claude usage-limit errors = wait, not failure.
- Done (merged PR) → Concluída; obsolete → Cancelada; duplicate → Duplicada + duplicateOf, via your Linear tools. EVERY such change gets a card comment with the evidence (PR, commit, path:line, duplicate TAG).
Never edit code yourself; never touch other projects' cards. End with a table TAG → outcome → PR/evidence.`
}

/** The first prompt of `target` and the open session that already runs it, if any (one terminal per card). */
async function playOf(trx: Trx, projectId: string, target: LaunchTarget) {
  const prompt = 'linearTag' in target ? workCommand(target.linearTag) : orchestratorPrompt(target.linearProject)
  // A project's orchestrator is busy while one is open with any prompt for the same Linear project id.
  const busy = await trx
    .selectFrom('session_instructions as i')
    .innerJoin('sessions as s', 's.id', 'i.session_id')
    .select('s.id')
    .where('s.project_id', '=', projectId)
    .where('s.state', '!=', 'ended')
    .where('s.parent_session_id', 'is', null)
    .where(
      'i.body',
      'like',
      'linearTag' in target ? prompt : `You orchestrate Linear project %, id ${target.linearProject.id}). Open cards:%`,
    )
    .orderBy('s.created_at', 'desc')
    .executeTakeFirst()
  const what = 'linearTag' in target ? target.linearTag : clean(target.linearProject.name, 80) || 'project'
  return { prompt, busy: busy?.id ?? null, what }
}

/**
 * Opens a terminal session in one click: the project's defaults, else its newest top-level session's job (DR336 with
 * neither). Every prompt input the job type reads starts empty, so the agent opens idle as cx-env's does; a model
 * other than the job type's and the start commands are queued right after the open, in that order. A Linear `target`
 * (the ▶ of the Projetos screen) adds its first prompt last, and is DR337 while a session already runs it.
 */
export async function launchSession(
  caller: SessionCaller,
  gateway: Sessions,
  vault: Vault,
  projectKey: string,
  target?: LaunchTarget,
) {
  const plan = await run(caller.ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const play = target === undefined ? null : await playOf(trx, project.id, target)
    if (play?.busy) fail('DR337', { what: play.what, session: play.busy })
    const saved = await projectDefaults(trx, project.id)
    const last = saved?.jobType ? null : await lastSession(trx, project.id)
    const source = saved ?? last ?? fail('DR336', { project: projectKey })
    // Defaults saved from the projects dialog before the project had an agent take the newest session's.
    const jobType = source.jobType ?? last?.jobType ?? fail('DR336', { project: projectKey })
    const type = await trx
      .selectFrom('job_types')
      .select('agent')
      .where('project_id', '=', project.id)
      .where('key', '=', jobType)
      .executeTakeFirstOrThrow()
    const agent = type.agent as AgentDef | null
    const runtime = agent ? findAgentRuntime(agent.runtime) : undefined
    const catalog = runtime?.mode === 'cli' ? runtime.terminalCatalog : undefined
    const modelCommand = catalog?.modelCommand
    const switchModel = source.model && modelCommand && source.model !== agent?.model
    const skipMode = source.skipPermissions ? catalog?.skipPermissionsMode : null
    const open: OpenInput = {
      jobTypeKey: jobType,
      cwd: source.cwd,
      mode: 'hidden',
      ...(skipMode ? { permissionMode: skipMode } : {}),
      ...(source.machine ? { machineName: source.machine } : {}),
      ...(agent ? { input: Object.fromEntries(promptInputs(agent.prompt).map((key) => [key, ''])) } : {}),
    }
    const after = [
      ...(switchModel ? [`/${modelCommand} ${source.model}`] : []),
      ...source.startCommands,
      ...(play ? [play.prompt] : []),
    ]
    return { open, after }
  })
  const opened = await openSession(caller, projectKey, plan.open)
  let view = opened
  for (const body of plan.after)
    view = await instruct(caller, gateway, vault, projectKey, opened.id, { kind: 'prompt', body })
  return view
}
