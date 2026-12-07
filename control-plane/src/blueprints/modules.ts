import { type Static, Type } from '@sinclair/typebox'
import { findRepoProvider, repoProviderIds } from '../engines/registry.ts'
import { intakeIo } from '../engines/webhooks/io.ts'
import { fail } from '../errors/error.ts'
import { requireHuman } from '../machines/pairing.ts'
import { type Ctx, findProject, run } from '../planning/resolve.ts'
import type { Vault } from '../secrets/vault.ts'
import { type BlueprintModule, catalogAt, loadBlueprint, loadModule } from './catalog.ts'
import { type RenderedFile, renderModule } from './render.ts'

// `devrounds project module add` (P7 design §2.B 9): a module is proposed to an existing project as a pull request, so
// its files are reviewed and go through the project's gate like any change.

export const ModuleAddInput = Type.Object(
  {
    project: Type.String({ minLength: 1, maxLength: 200 }),
    module: Type.String({ minLength: 1, maxLength: 50 }),
    options: Type.Optional(Type.Record(Type.String(), Type.String())),
    // Only render: the files come back and nothing is read from or written to the repository.
    dryRun: Type.Optional(Type.Boolean()),
    provider: Type.Optional(Type.String({ minLength: 1, maxLength: 50 })),
  },
  { additionalProperties: false },
)

export type ModuleAddInput = Static<typeof ModuleAddInput>

export type ModuleAddResult = {
  module: string
  version: number
  options: Record<string, string>
  files: RenderedFile[]
  // Absent on a dry run.
  proposal?: { branch: string; commit: string; pullRequest: number; url: string }
}

export type ProjectModule = {
  module: string
  version: number
  options: Record<string, string>
  state: 'proposed' | 'installed'
  pullRequest: number | null
}

const branchOf = (id: string) => `devrounds/module-${id}`

function pullRequestBody(module: BlueprintModule, options: Record<string, string>, files: RenderedFile[]): string {
  const lines = [`Adds the ${module.title} module (v${module.version}) from the project's blueprint.`, '']
  const chosen = Object.entries(options)
  if (chosen.length > 0) lines.push(`Options: ${chosen.map(([k, v]) => `${k}=${v}`).join(', ')}`, '')
  lines.push('Files added (no existing file is changed):', ...files.map((f) => `- ${f.path}`), '')
  if (module.env.length > 0) lines.push(`Settings to provide: ${module.env.join(', ')}`, '')
  if (module.checklist.length > 0) lines.push('Before merging:', ...module.checklist.map((item) => `- [ ] ${item}`))
  return lines.join('\n')
}

/** The project's modules, with the open pull request of a proposed one. */
export async function listProjectModules(ctx: Ctx, projectKey: string): Promise<ProjectModule[]> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await trx
      .selectFrom('project_modules')
      .select(['module', 'version', 'options', 'state', 'pr_number'])
      .where('project_id', '=', project.id)
      .orderBy('created_at')
      .execute()
    return rows.map((r) => ({
      module: r.module,
      version: r.version,
      options: r.options as Record<string, string>,
      state: r.state,
      pullRequest: r.pr_number,
    }))
  })
}

/**
 * Proposes `module` to a project started from a blueprint. Human members only. Refuses a module that is not in the
 * project's blueprint (DR201 kind `module`), one whose required modules are missing, and one that would overwrite a
 * file already in the default branch (DR369, from the tree listing: paths only, never contents). The pull request is
 * opened inside the transaction that records it, so a refused commit leaves no row; a database failure after the pull
 * request opens leaves it open and unrecorded, and running the command again reuses it.
 */
export async function addProjectModule(ctx: Ctx, vault: Vault, input: ModuleAddInput): Promise<ModuleAddResult> {
  requireHuman(ctx, 'add a module')
  const known = await run(ctx, async (trx) => {
    const project = await findProject(trx, input.project)
    const started = await trx
      .selectFrom('project_blueprints')
      .select(['blueprint', 'options', 'repo'])
      .where('project_id', '=', project.id)
      .executeTakeFirst()
    if (started === undefined) return fail('DR201', { kind: 'project blueprint', key: input.project })
    const modules = await trx
      .selectFrom('project_modules')
      .select(['module', 'state'])
      .where('project_id', '=', project.id)
      .execute()
    return { project, started, modules }
  })
  const blueprint = await loadBlueprint(known.started.blueprint)
  const module = await loadModule(blueprint.key, input.module)
  const present = new Map(known.modules.map((m) => [m.module, m.state]))
  if (present.get(module.id) === 'installed') {
    fail('DR101', { path: '/module', reason: `${module.id} is already installed in ${input.project}` })
  }
  const missing = module.requires.find((required) => !present.has(required))
  if (missing !== undefined)
    fail('DR101', { path: '/module', reason: `${module.id} needs the ${missing} module first` })
  const added = await renderModule(
    blueprint,
    module,
    { key: input.project, name: known.project.name, options: known.started.options as Record<string, string> },
    input.options,
    catalogAt(),
  )
  const base = { module: module.id, version: module.version, options: added.options, files: added.files }
  if (input.dryRun === true) return base

  const ids = repoProviderIds()
  const chosen = input.provider ?? (ids.length === 1 ? ids[0] : undefined)
  if (chosen === undefined) fail('DR101', { path: '/provider', reason: `is required: one of ${ids.join(', ')}` })
  const provider = findRepoProvider(chosen as string) ?? fail('DR201', { kind: 'repository provider', key: chosen })
  const { io } = await intakeIo(ctx.db, vault, ctx.tenantId, provider, 'module-add')
  const repo = known.started.repo
  const existing = new Set(await provider.repo.listTree(io, repo))
  const clash = added.files.find((f) => existing.has(f.path))
  if (clash !== undefined) fail('DR369', { module: module.id, path: clash.path })

  const branch = branchOf(module.id)
  return run(ctx, async (trx) => {
    const commit = await provider.repo.commitFiles(
      io,
      repo,
      branch,
      added.files,
      `Add the ${module.id} module (v${module.version})`,
    )
    const pull = await provider.repo.openPullRequest(
      io,
      repo,
      branch,
      `Add the ${module.title} module`,
      pullRequestBody(module, added.options, added.files),
    )
    await trx
      .insertInto('project_modules')
      .values({
        tenant_id: ctx.tenantId,
        project_id: known.project.id,
        module: module.id,
        version: module.version,
        options: JSON.stringify(added.options),
        state: 'proposed',
        pr_number: pull.number,
        installed_by: ctx.actor.id,
      })
      .onConflict((conflict) =>
        conflict.columns(['tenant_id', 'project_id', 'module']).doUpdateSet({
          version: module.version,
          options: JSON.stringify(added.options),
          pr_number: pull.number,
          installed_by: ctx.actor.id,
        }),
      )
      .execute()
    return { ...base, proposal: { branch, commit, pullRequest: pull.number, url: pull.url } }
  })
}
