import { type Static, Type } from '@sinclair/typebox'
import { type ConventionsFile, findConventionsIssue } from '../conventions/file.ts'
import { checkProposal, decide, recordProposal } from '../conventions/service.ts'
import { findRepoProvider, repoProviderIds } from '../engines/registry.ts'
import { intakeIo } from '../engines/webhooks/io.ts'
import { fail } from '../errors/error.ts'
import { readJobTypeFile } from '../job-types/file.ts'
import { putJobType } from '../job-types/service.ts'
import { requireHuman } from '../machines/pairing.ts'
import { importPlan } from '../planning/import.ts'
import { parsePlanFile } from '../planning/plan-file.ts'
import { type Ctx, findProject, run } from '../planning/resolve.ts'
import type { Vault } from '../secrets/vault.ts'
import { parseYamlFile } from '../yaml-file.ts'
import { type Blueprint, catalogAt, loadBlueprint } from './catalog.ts'
import { type Rendered, type RenderedFile, renderBlueprint } from './render.ts'

// `devrounds project new` (P7 design §2.A 4-6): renders a blueprint into an empty repository and sets DevRounds up for
// the project, in one tenant transaction.

export const ProjectNewInput = Type.Object(
  {
    key: Type.String({ minLength: 1, maxLength: 200 }),
    name: Type.String({ minLength: 1, maxLength: 200 }),
    blueprint: Type.String({ minLength: 1, maxLength: 50 }),
    repo: Type.String({ pattern: '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$' }),
    // The blueprint's options by name, and a module's as `<module>.<name>`.
    options: Type.Optional(Type.Record(Type.String(), Type.String())),
    // Modules for the first commit, in install order.
    modules: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 50 }), { maxItems: 20 })),
    // The code host provider; optional while the control plane has exactly one that can write.
    provider: Type.Optional(Type.String({ minLength: 1, maxLength: 50 })),
  },
  { additionalProperties: false },
)

export type ProjectNewInput = Static<typeof ProjectNewInput>

export type ProjectNewResult = {
  project: string
  blueprint: string
  version: number
  options: Record<string, string>
  modules: { id: string; version: number; options: Record<string, string> }[]
  repo: string
  commit: string
  files: number
  // Where the project's own gate file is, in the new repository.
  gateFile: string
}

const COMMIT_MESSAGE = (blueprint: Blueprint) => `Start from the ${blueprint.key} blueprint (v${blueprint.version})`

function fileOf(rendered: Rendered, path: string): RenderedFile {
  return (
    rendered.files.find((f) => f.path === path) ??
    fail('DR563', { file: path, reason: 'named by install, not rendered' })
  )
}

function repoProvider(id: string | undefined) {
  const ids = repoProviderIds()
  const chosen = id ?? (ids.length === 1 ? ids[0] : undefined)
  if (chosen === undefined) {
    return fail('DR101', {
      path: '/provider',
      reason: `is required: ${ids.length === 0 ? 'no provider can write to a repository' : `one of ${ids.join(', ')}`}`,
    })
  }
  return findRepoProvider(chosen) ?? fail('DR201', { kind: 'repository provider', key: chosen })
}

/** The options split into the blueprint's own and each listed module's (`login.signup=open` goes to login). */
export function splitOptions(options: Record<string, string> = {}, modules: string[] = []) {
  const own: Record<string, string> = {}
  const byModule = new Map<string, Record<string, string>>(modules.map((id) => [id, {}]))
  for (const [name, value] of Object.entries(options)) {
    const dot = name.indexOf('.')
    if (dot < 0) {
      own[name] = value
      continue
    }
    const target = byModule.get(name.slice(0, dot))
    if (target === undefined) {
      fail('DR101', { path: `/options/${name}`, reason: `names module ${name.slice(0, dot)}, which is not listed` })
    }
    target[name.slice(dot + 1)] = value
  }
  return { own, byModule }
}

/** Everything the install reads out of the rendered tree, parsed and checked before anything is written. */
export async function installSet(blueprint: Blueprint, rendered: Rendered, key: string) {
  const plan = parsePlanFile(fileOf(rendered, blueprint.install.plan).content)
  if (plan.project.key !== key)
    fail('DR563', { file: blueprint.install.plan, reason: `names project ${plan.project.key}, not ${key}` })
  const taskKey = plan.phases.flatMap((phase) => phase.tasks)[0]?.key
  if (taskKey === undefined)
    fail('DR563', { file: blueprint.install.plan, reason: 'has no task for the conventions proposal' })
  const document = parseYamlFile<ConventionsFile>(
    fileOf(rendered, blueprint.install.conventions).content,
    findConventionsIssue,
  )
  await checkProposal({ document, basedOn: null, headSha: null, task: taskKey })
  const jobTypes = blueprint.install.job_types.map((path) => readJobTypeFile(fileOf(rendered, path).content))
  return { plan, document, taskKey, jobTypes }
}

/**
 * Starts a project from a blueprint in an empty repository. Human members only (DR453). The repository must have no
 * commit (DR368) and the provider's App installed (a provider failure otherwise). DevRounds's own rows are written
 * first, in one transaction, and the repository's first commit is made inside it just before the end: a plan, job
 * type or conventions problem fails before the repository is touched, and a refused commit leaves no project. What is
 * left is a database failure after the commit, which leaves a repository with one commit and no project.
 */
export async function projectNew(ctx: Ctx, vault: Vault, input: ProjectNewInput): Promise<ProjectNewResult> {
  requireHuman(ctx, 'start a project')
  const blueprint = await loadBlueprint(input.blueprint)
  const split = splitOptions(input.options, input.modules)
  const rendered = await renderBlueprint(
    blueprint,
    {
      key: input.key,
      name: input.name,
      options: split.own,
      modules: (input.modules ?? []).map((id) => ({ id, options: split.byModule.get(id) })),
    },
    catalogAt(),
  )
  const set = await installSet(blueprint, rendered, input.key)
  const provider = repoProvider(input.provider)
  const { io } = await intakeIo(ctx.db, vault, ctx.tenantId, provider, 'project-new')
  if (!(await provider.repo.isEmpty(io, input.repo))) {
    fail('DR368', { repo: input.repo, reason: 'it already has commits' })
  }
  return run(ctx, async (trx) => {
    const inTrx = { ...ctx, trx }
    await importPlan(inTrx, set.plan)
    for (const jobType of set.jobTypes) await putJobType(inTrx, input.key, jobType)
    const { version } = await recordProposal(inTrx, input.key, {
      document: set.document,
      basedOn: null,
      headSha: null,
      task: set.taskKey,
    })
    await decide(inTrx, input.key, version, 'approve', undefined)
    const commit = await provider.repo.createInitialCommit(io, input.repo, rendered.files, COMMIT_MESSAGE(blueprint))
    const project = await findProject(trx, input.key)
    await trx
      .insertInto('project_blueprints')
      .values({
        tenant_id: ctx.tenantId,
        project_id: project.id,
        blueprint: blueprint.key,
        version: blueprint.version,
        options: JSON.stringify(rendered.options),
        repo: input.repo,
        commit_sha: commit,
        render_sha: rendered.renderSha,
        created_by: ctx.actor.id,
      })
      .execute()
    for (const module of rendered.modules) {
      await trx
        .insertInto('project_modules')
        .values({
          tenant_id: ctx.tenantId,
          project_id: project.id,
          module: module.id,
          version: module.version,
          options: JSON.stringify(module.options),
          state: 'installed',
          installed_by: ctx.actor.id,
        })
        .execute()
    }
    return {
      project: input.key,
      blueprint: blueprint.key,
      version: blueprint.version,
      options: rendered.options,
      modules: rendered.modules,
      repo: input.repo,
      commit,
      files: rendered.files.length,
      gateFile: blueprint.install.gate,
    }
  })
}
