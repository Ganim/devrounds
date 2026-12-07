import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Static, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { fail } from '../errors/error.ts'
import { type Issue, parseYamlFile } from '../yaml-file.ts'

// The blueprint catalog is files in this repository (blueprints/<key>/blueprint.yaml and template/), shipped with the
// control plane and read when asked, not a table: a blueprint belongs to no tenant (P7 design §2.A 1).
export const BLUEPRINTS_DIR = fileURLToPath(new URL('../../../blueprints', import.meta.url))

const Key = Type.String({ pattern: '^[a-z][a-z0-9-]{0,49}$' })
// A POSIX path relative to template/: no leading slash, backslash or `.`/`..` segment (checked in findIssue).
const TemplatePath = Type.String({ minLength: 1, maxLength: 200 })
const OptionValues = Type.Record(Type.String({ pattern: '^[a-z][a-z0-9_]{0,29}$' }), Type.String({ maxLength: 50 }), {
  maxProperties: 10,
})

const FileEntry = Type.Object(
  {
    path: TemplatePath,
    // The template file to read when it is not `path` itself (a file that differs per option).
    from: Type.Optional(TemplatePath),
    when: Type.Optional(OptionValues),
  },
  { additionalProperties: false },
)

const BlueprintOption = Type.Object(
  {
    values: Type.Array(Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,29}$' }), { minItems: 1, maxItems: 10 }),
    default: Type.String(),
    description: Type.String({ minLength: 1, maxLength: 300 }),
  },
  { additionalProperties: false },
)

const BlueprintFile = Type.Object(
  {
    key: Key,
    version: Type.Integer({ minimum: 1 }),
    title: Type.String({ minLength: 1, maxLength: 100 }),
    description: Type.String({ minLength: 1, maxLength: 500 }),
    options: Type.Record(Type.String({ pattern: '^[a-z][a-z0-9_]{0,29}$' }), BlueprintOption, { maxProperties: 10 }),
    files: Type.Array(FileEntry, { minItems: 1, maxItems: 500 }),
    // What `project new` installs into DevRounds, as paths in the rendered tree.
    install: Type.Object(
      {
        plan: TemplatePath,
        conventions: TemplatePath,
        gate: TemplatePath,
        job_types: Type.Array(TemplatePath, { maxItems: 50 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
)

export type Blueprint = Static<typeof BlueprintFile>
export type BlueprintFileEntry = Static<typeof FileEntry>
export type BlueprintSummary = Pick<Blueprint, 'key' | 'version' | 'title' | 'description' | 'options'>

const unsafe = (path: string) =>
  path.includes('\\') ||
  path.startsWith('/') ||
  path.split('/').some((part) => part === '' || part === '.' || part === '..')

function findIssue(value: unknown): Issue | null {
  const first = Value.Errors(BlueprintFile, value).First()
  if (first) return { path: first.path || '/', reason: first.message }
  const file = value as Blueprint
  for (const [name, option] of Object.entries(file.options)) {
    if (!option.values.includes(option.default)) {
      return { path: `/options/${name}/default`, reason: `must be one of ${option.values.join(', ')}` }
    }
  }
  for (const [i, entry] of file.files.entries()) {
    for (const field of ['path', 'from'] as const) {
      const path = entry[field]
      if (path !== undefined && unsafe(path))
        return { path: `/files/${i}/${field}`, reason: 'must be a relative POSIX path' }
    }
    for (const [name, wanted] of Object.entries(entry.when ?? {})) {
      const option = file.options[name]
      if (!option) return { path: `/files/${i}/when/${name}`, reason: 'is not an option of this blueprint' }
      if (!option.values.includes(wanted)) {
        return { path: `/files/${i}/when/${name}`, reason: `must be one of ${option.values.join(', ')}` }
      }
    }
  }
  for (const [name, path] of Object.entries({
    plan: file.install.plan,
    conventions: file.install.conventions,
    gate: file.install.gate,
  })) {
    if (unsafe(path)) return { path: `/install/${name}`, reason: 'must be a relative POSIX path' }
  }
  return null
}

export type Catalog = { root: string }

/** The catalog at `root` (default: the repository's blueprints/). */
export function catalogAt(root: string = BLUEPRINTS_DIR): Catalog {
  return { root }
}

export async function listBlueprints(catalog: Catalog = catalogAt()): Promise<BlueprintSummary[]> {
  const entries = await readdir(catalog.root, { withFileTypes: true }).catch(() => [])
  const found: BlueprintSummary[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const { key, version, title, description, options } = await loadBlueprint(entry.name, catalog)
    found.push({ key, version, title, description, options })
  }
  return found.sort((a, b) => a.key.localeCompare(b.key))
}

/** The blueprint `key`; DR201 kind `blueprint` when the catalog has none. A manifest that does not validate is DR101. */
export async function loadBlueprint(key: string, catalog: Catalog = catalogAt()): Promise<Blueprint> {
  if (!/^[a-z][a-z0-9-]{0,49}$/.test(key)) return fail('DR201', { kind: 'blueprint', key })
  const text = await readFile(join(catalog.root, key, 'blueprint.yaml'), 'utf8').catch((err: NodeJS.ErrnoException) =>
    err.code === 'ENOENT' ? fail('DR201', { kind: 'blueprint', key }) : Promise.reject(err),
  )
  const blueprint = parseYamlFile<Blueprint>(text, findIssue)
  if (blueprint.key !== key) fail('DR101', { path: '/key', reason: `must be ${key}, the folder's name` })
  return blueprint
}
