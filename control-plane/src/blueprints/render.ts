import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fail } from '../errors/error.ts'
import { type Blueprint, type Catalog, catalogAt } from './catalog.ts'

// Rendering is plain substitution (P7 design §2.A 3): a closed set of `{{variable}}`s in file contents, and an option
// picks whole files through the manifest, never a conditional inside a file. A variable outside the set is a defect of
// the template (DR563), caught by the meta-test before it can ship.

export type RenderInput = {
  key: string
  name: string
  options?: Record<string, string>
  // Installed modules, listed in the AGENTS.md block (empty at `project new` without --module).
  modules?: { id: string; version: number }[]
}

export type RenderedFile = { path: string; content: string }

export type Rendered = {
  files: RenderedFile[]
  // The options after defaults, as stored in project_blueprints.
  options: Record<string, string>
  // sha256 of the paths and contents in path order: `project new --adopt` compares it with the repository.
  renderSha: string
}

const PROJECT_KEY = /^[a-z][a-z0-9-]{1,39}$/
// Goes into source files, YAML and HTML as it is, so no quote, bracket, backtick or colon.
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/

/** The options with defaults filled in; an unknown option or value is DR101 naming it. */
export function resolveOptions(blueprint: Blueprint, given: Record<string, string> = {}): Record<string, string> {
  for (const name of Object.keys(given)) {
    if (!Object.hasOwn(blueprint.options, name)) {
      fail('DR101', { path: `/options/${name}`, reason: `is not an option of ${blueprint.key}` })
    }
  }
  const resolved: Record<string, string> = {}
  for (const [name, option] of Object.entries(blueprint.options)) {
    const value = given[name] ?? option.default
    if (!option.values.includes(value)) {
      fail('DR101', { path: `/options/${name}`, reason: `must be one of ${option.values.join(', ')}` })
    }
    resolved[name] = value
  }
  return resolved
}

function variablesOf(input: RenderInput, options: Record<string, string>): Record<string, string> {
  if (!PROJECT_KEY.test(input.key)) {
    fail('DR101', {
      path: '/key',
      reason: 'must be 2-40 lower-case letters, digits and dashes, starting with a letter',
    })
  }
  if (!PROJECT_NAME.test(input.name)) {
    fail('DR101', { path: '/name', reason: 'must be 1-60 letters, digits, spaces, dots, dashes and underscores' })
  }
  const modules = input.modules ?? []
  return {
    ...options,
    project_key: input.key,
    project_name: input.name,
    package_scope: `@${input.key}`,
    db_name: input.key.replaceAll('-', '_'),
    modules: modules.length === 0 ? '- none' : modules.map((m) => `- ${m.id} (v${m.version})`).join('\n'),
  }
}

/** `text` with every `{{name}}` replaced; a name outside `variables` throws DR563. */
export function substitute(text: string, variables: Record<string, string>, where: string): string {
  return text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_match, name: string) => {
    if (!Object.hasOwn(variables, name)) return fail('DR563', { file: where, reason: `unknown variable {{${name}}}` })
    return variables[name]
  })
}

/** The blueprint's files for one project: the manifest's entries whose `when` holds, read and substituted. */
export async function renderBlueprint(
  blueprint: Blueprint,
  input: RenderInput,
  catalog: Catalog = catalogAt(),
): Promise<Rendered> {
  const options = resolveOptions(blueprint, input.options)
  const variables = variablesOf(input, options)
  const files: RenderedFile[] = []
  const seen = new Set<string>()
  for (const entry of blueprint.files) {
    if (!Object.entries(entry.when ?? {}).every(([name, wanted]) => options[name] === wanted)) continue
    if (seen.has(entry.path)) return fail('DR563', { file: entry.path, reason: 'listed twice for these options' })
    seen.add(entry.path)
    const source = join(catalog.root, blueprint.key, 'template', entry.from ?? entry.path)
    const text = await readFile(source, 'utf8').catch(() =>
      fail('DR563', { file: entry.from ?? entry.path, reason: 'not in the template' }),
    )
    files.push({ path: entry.path, content: substitute(text, variables, entry.from ?? entry.path) })
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const hash = createHash('sha256')
  for (const file of files) hash.update(`${file.path}\0${file.content}\0`)
  return { files, options, renderSha: hash.digest('hex') }
}
