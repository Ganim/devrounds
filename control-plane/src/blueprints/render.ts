import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fail } from '../errors/error.ts'
import {
  type Blueprint,
  type BlueprintFileEntry,
  type BlueprintModule,
  type Catalog,
  catalogAt,
  loadModule,
} from './catalog.ts'

// Rendering is plain substitution (P7 design §2.A 3): a closed set of `{{variable}}`s in file contents, and an option
// picks whole files through the manifest, never a conditional inside a file. A variable outside the set is a defect of
// the template (DR563), caught by the meta-test before it can ship.

export type RenderInput = {
  key: string
  name: string
  options?: Record<string, string>
  // Modules for the first commit, in install order, each with its own options; `project new --module`.
  modules?: { id: string; options?: Record<string, string> }[]
}

export type RenderedFile = { path: string; content: string }

export type RenderedModule = { id: string; version: number; options: Record<string, string> }

export type Rendered = {
  files: RenderedFile[]
  // The options after defaults, as stored in project_blueprints.
  options: Record<string, string>
  modules: RenderedModule[]
  // sha256 of the paths and contents in path order: `project new --adopt` compares it with the repository.
  renderSha: string
}

const PROJECT_KEY = /^[a-z][a-z0-9-]{1,39}$/
// Goes into source files, YAML and HTML as it is, so no quote, bracket, backtick or colon.
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/

/** The options with defaults filled in; an unknown option or value is DR101 naming it. */
export function resolveOptions(
  owner: Pick<Blueprint, 'options'> & { key: string },
  given: Record<string, string> = {},
): Record<string, string> {
  for (const name of Object.keys(given)) {
    if (!Object.hasOwn(owner.options, name)) {
      fail('DR101', { path: `/options/${name}`, reason: `is not an option of ${owner.key}` })
    }
  }
  const resolved: Record<string, string> = {}
  for (const [name, option] of Object.entries(owner.options)) {
    const value = given[name] ?? option.default
    if (!option.values.includes(value)) {
      fail('DR101', { path: `/options/${name}`, reason: `must be one of ${option.values.join(', ')}` })
    }
    resolved[name] = value
  }
  return resolved
}

function variablesOf(
  input: Pick<RenderInput, 'key' | 'name'>,
  options: Record<string, string>,
  modules: Pick<BlueprintModule, 'id' | 'version'>[],
): Record<string, string> {
  if (!PROJECT_KEY.test(input.key)) {
    fail('DR101', {
      path: '/key',
      reason: 'must be 2-40 lower-case letters, digits and dashes, starting with a letter',
    })
  }
  if (!PROJECT_NAME.test(input.name)) {
    fail('DR101', { path: '/name', reason: 'must be 1-60 letters, digits, spaces, dots, dashes and underscores' })
  }
  return {
    ...options,
    project_key: input.key,
    project_name: input.name,
    package_scope: `@${input.key}`,
    db_name: input.key.replaceAll('-', '_'),
    modules: modules.length === 0 ? '- none' : modules.map((m) => `- ${m.id} (v${m.version})`).join('\n'),
  }
}

const byPath = (a: RenderedFile, b: RenderedFile) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)

// The entries of one manifest whose `when` holds, read from `dir` and substituted.
async function readEntries(
  entries: BlueprintFileEntry[],
  dir: string,
  options: Record<string, string>,
  variables: Record<string, string>,
): Promise<RenderedFile[]> {
  const files: RenderedFile[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    if (!Object.entries(entry.when ?? {}).every(([name, wanted]) => options[name] === wanted)) continue
    if (seen.has(entry.path)) return fail('DR563', { file: entry.path, reason: 'listed twice for these options' })
    seen.add(entry.path)
    const text = await readFile(join(dir, entry.from ?? entry.path), 'utf8').catch(() =>
      fail('DR563', { file: entry.from ?? entry.path, reason: 'not in the template' }),
    )
    files.push({ path: entry.path, content: substitute(text, variables, entry.from ?? entry.path) })
  }
  return files
}

/**
 * The files one module adds to a project of `blueprint` (P7 design §2.B): its manifest's entries read from files/,
 * with the project's variables and the module's own options. Never reads or edits a file of the project.
 */
export async function renderModule(
  blueprint: Blueprint,
  module: BlueprintModule,
  input: Pick<RenderInput, 'key' | 'name' | 'options'>,
  given: Record<string, string> | undefined,
  catalog: Catalog = catalogAt(),
): Promise<{ files: RenderedFile[]; options: Record<string, string> }> {
  const options = resolveOptions({ key: module.id, options: module.options }, given)
  const base = variablesOf(input, resolveOptions(blueprint, input.options), [])
  for (const name of Object.keys(options)) {
    if (Object.hasOwn(base, name)) {
      fail('DR563', { file: `${module.id}/module.yaml`, reason: `option ${name} has the name of a template variable` })
    }
  }
  const dir = join(catalog.root, blueprint.key, 'modules', module.id, 'files')
  const files = await readEntries(module.files, dir, options, { ...base, ...options })
  return { files, options }
}

/** The blueprint's files for one project, and its modules' after them: the manifest entries whose `when` holds. */
export async function renderBlueprint(
  blueprint: Blueprint,
  input: RenderInput,
  catalog: Catalog = catalogAt(),
): Promise<Rendered> {
  const options = resolveOptions(blueprint, input.options)
  const chosen: BlueprintModule[] = []
  for (const { id } of input.modules ?? []) {
    if (chosen.some((m) => m.id === id)) fail('DR101', { path: '/modules', reason: `lists ${id} twice` })
    const module = await loadModule(blueprint.key, id, catalog)
    const missing = module.requires.find((required) => !chosen.some((m) => m.id === required))
    if (missing !== undefined) fail('DR101', { path: '/modules', reason: `${id} needs ${missing} listed before it` })
    chosen.push(module)
  }
  const variables = variablesOf(input, options, chosen)
  const files = await readEntries(blueprint.files, join(catalog.root, blueprint.key, 'template'), options, variables)
  const owner = new Map(files.map((f) => [f.path, 'the blueprint']))
  const modules: RenderedModule[] = []
  for (const [i, module] of chosen.entries()) {
    const added = await renderModule(blueprint, module, input, input.modules?.[i]?.options, catalog)
    for (const file of added.files) {
      if (owner.has(file.path)) fail('DR369', { module: module.id, path: file.path })
      owner.set(file.path, module.id)
      files.push(file)
    }
    modules.push({ id: module.id, version: module.version, options: added.options })
  }
  // A module never edits package.json, so what it imports has to be in the blueprint's already.
  const manifest = files.find((f) => f.path === 'package.json')?.content ?? ''
  for (const module of chosen) {
    const absent = module.dependencies.find((name) => !manifest.includes(`"${name}"`))
    if (absent !== undefined) {
      fail('DR563', {
        file: `${module.id}/module.yaml`,
        reason: `dependency ${absent} is not in the blueprint's package.json`,
      })
    }
  }
  files.sort(byPath)
  const hash = createHash('sha256')
  for (const file of files) hash.update(`${file.path}\0${file.content}\0`)
  return { files, options, modules, renderSha: hash.digest('hex') }
}

/** `text` with every `{{name}}` replaced; a name outside `variables` throws DR563. */
export function substitute(text: string, variables: Record<string, string>, where: string): string {
  return text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_match, name: string) => {
    if (!Object.hasOwn(variables, name)) return fail('DR563', { file: where, reason: `unknown variable {{${name}}}` })
    return variables[name]
  })
}
