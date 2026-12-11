// Code nodes (P7-T03, P7 design §2.C 12-16): a flow node whose TypeScript or JavaScript source runs as a job of the
// engine job type CODE_NODE_JOB_TYPE, in a container with no network unless the node asks for egress. The source, its
// input and the runner reach the run as run files (`in/`), the result comes back as `out/result.json` (feature
// run-result) and RunFinished checks it against the node's output_schema (runs/record.ts, class output_invalid).

import { type JobTypeFile, secretEnvName } from '../job-types/file.ts'
import type { RunSecretWant } from '../secrets/service.ts'

/** The engine job type every code node runs as. The `devrounds.` prefix is the engine's: putJobType refuses it. */
export const CODE_NODE_JOB_TYPE = 'devrounds.code-node'
export const ENGINE_JOB_TYPE_PREFIX = 'devrounds.'

// node:24-slim, pinned by digest: Node 24 strips TypeScript types without a build step. A machine that runs
// code nodes pulls it once (`podman pull docker.io/library/node:24-slim`); containers start with --pull=never.
export const CODE_RUNNER_IMAGE =
  'docker.io/library/node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8'

export const CODE_LIMITS = {
  sourceBytes: 64 * 1024,
  timeoutDefault: 60,
  timeoutMax: 900,
  memoryDefault: 256,
  memoryMax: 2048,
} as const

// Read-only root and no capabilities; the only writable mount is the run directory. The node's cwd is mounted
// read-only at /workspace (dispatch sends checkout_read_only, executor container.rs run_args mounts it `:ro`, and an
// executor without feature checkout-ro is refused the run), so a node can read the project but not change it. The
// container also denies the network, and the node gets only the secrets granted to it (DR453 for secrets with
// egress). The node's network, memory and timeout replace these per job at dispatch (runs/dispatch.ts isolationSpec).
export const CODE_NODE_JOB_TYPE_FILE: JobTypeFile = {
  key: CODE_NODE_JOB_TYPE,
  command: { program: '/bin/sh', args: ['-c', 'exec node "$DEVROUNDS_RUN_DIR/in/runner.mjs"'] },
  expect_result: true,
  isolation: { mode: 'container', image: CODE_RUNNER_IMAGE, network: 'none', read_only: true },
  need_mb: CODE_LIMITS.memoryDefault,
  timeout_s: CODE_LIMITS.timeoutMax,
  retry: { max_attempts: 1 },
}

/** What jobs.code_node holds for a code node's job (0085): read at dispatch and at RunFinished. */
export type CodeJob = {
  // Null for a snippet an agent ran through the hub (engines/code/tool.ts code_run), which has no flow and no secrets.
  flow: string | null
  node: string
  network: 'none' | 'egress'
  memory_mb: number
  timeout_s: number
  // Secret names; each needs a grant to this flow node (policy/grants.ts kind flow_node).
  secrets: string[]
  output_schema: JsonSchema | null
}

/** The secrets a code node's run asks for: the variable each gets is the one the runner reads (codeNodeFiles). */
export function codeSecretWants(code: CodeJob): RunSecretWant[] {
  const flow = code.flow
  if (flow === null) return []
  return code.secrets.map((name) => ({
    name,
    as: secretEnvName(name),
    environment: 'default',
    flowNode: { flow, node: code.node },
  }))
}

// The script the container runs: loads the node's module, calls its default export with the input and a ctx that
// reads the node's secrets by name, and writes the value it returns as the run's result.
export const RUNNER_SOURCE = `import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
const dir = process.env.DEVROUNDS_RUN_DIR
const meta = JSON.parse(await readFile(dir + '/in/node.json', 'utf8'))
const mod = await import(pathToFileURL(dir + '/in/' + meta.module).href)
if (typeof mod.default !== 'function') {
  console.error('code node ' + meta.node + ' has no default export function')
  process.exit(2)
}
const vars = meta.secrets
const ctx = {
  node: meta.node,
  secret(name) {
    if (!Object.hasOwn(vars, name)) throw new Error('secret ' + name + ' is not listed by code node ' + meta.node)
    return process.env[vars[name]]
  },
}
const value = await mod.default(meta.input, ctx)
await mkdir(dir + '/out', { recursive: true })
await writeFile(dir + '/out/result.json', JSON.stringify(value === undefined ? null : value))
`

/** The run files of a code node's job: the runner, the node's module and node.json (its input and secret names). */
export function codeNodeFiles(i: {
  node: string
  language: 'ts' | 'js'
  source: string
  input: Record<string, unknown>
  secrets: string[]
}): { path: string; content_b64: string }[] {
  const module = i.language === 'ts' ? 'node.ts' : 'node.mjs'
  const meta = {
    node: i.node,
    module,
    input: i.input,
    secrets: Object.fromEntries(i.secrets.map((name) => [name, secretEnvName(name)])),
  }
  const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64')
  return [
    { path: 'runner.mjs', content_b64: b64(RUNNER_SOURCE) },
    { path: module, content_b64: b64(i.source) },
    { path: 'node.json', content_b64: b64(JSON.stringify(meta)) },
  ]
}

// The import check (DR108) keeps a code node to one module with no packages, so an author who reaches for one is told
// at save to use a job node instead. It is a text scan of the source, not a sandbox:
// - It stops: static imports, re-exports and side-effect imports of anything but `node:`; import() and require() of
//   any other literal or of a computed specifier; and the loaders that turn a run-time string into code or a module
//   (eval, Function, createRequire, process.getBuiltinModule), refused by name.
// - It does not stop: code assembled from strings and run another way (a function's .constructor, node:vm, a child
//   process through node:child_process), which can load whatever the container's filesystem holds. It also refuses an
//   import that only appears in a comment or a string.
// The boundary is the container (CODE_NODE_JOB_TYPE_FILE): no capabilities, read-only root, the checkout mounted
// read-only, no network unless the node asks for egress, and only the secrets granted to this node.
const STATIC_IMPORTS = [
  /\bimport\s+(?:[\w*${}\s,]+?\s+from\s+)?['"]([^'"]+)['"]/g,
  /\bexport\s+[\w*${}\s,]+?\s+from\s+['"]([^'"]+)['"]/g,
]
const CALLED_IMPORTS = [/\bimport\s*\(\s*([^)]*?)\s*\)/g, /\brequire\s*\(\s*([^)]*?)\s*\)/g]
const RUNTIME_LOADERS = /\b(eval|Function|createRequire|getBuiltinModule)\s*\(/g

/** The first module `source` imports that is not a `node:` builtin, or the first run-time loader it calls (DR108). */
export function forbiddenImport(source: string): string | null {
  const specifiers: string[] = []
  for (const form of STATIC_IMPORTS) for (const match of source.matchAll(form)) specifiers.push(match[1])
  for (const match of source.matchAll(RUNTIME_LOADERS)) specifiers.push(`${match[1]}()`)
  for (const form of CALLED_IMPORTS) {
    for (const match of source.matchAll(form)) {
      const named = match[1].trim()
      // Only a plain string literal can be checked here; anything computed is refused as written.
      const literal = /^(['"])([^'"]*)\1$/.exec(named)
      specifiers.push(literal ? literal[2] : named)
    }
  }
  return specifiers.find((specifier) => !specifier.startsWith('node:')) ?? null
}

// The JSON Schema subset a code node's input_schema and output_schema may use, checked by schemaMismatch without a
// JSON Schema library. Unknown keywords are refused at save (schemaIssue), so a schema never says more than is checked.
export type JsonSchema = {
  type?: JsonType | JsonType[]
  properties?: Record<string, JsonSchema>
  required?: string[]
  additionalProperties?: boolean
  items?: JsonSchema
  enum?: unknown[]
  const?: unknown
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  minItems?: number
  maxItems?: number
  description?: string
}
type JsonType = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null'
const TYPES = new Set<string>(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
const KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'description',
  'title',
])
const MAX_DEPTH = 10

/** Why `schema` is outside the subset, as `{path, reason}` below `path`, or null. */
export function schemaIssue(schema: unknown, path: string, depth = 0): { path: string; reason: string } | null {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema))
    return { path, reason: 'must be an object' }
  if (depth > MAX_DEPTH) return { path, reason: `nests deeper than ${MAX_DEPTH}` }
  const s = schema as Record<string, unknown>
  for (const key of Object.keys(s)) {
    if (!KEYWORDS.has(key)) return { path: `${path}/${key}`, reason: `is not a keyword code nodes check` }
  }
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type]
    if (types.length === 0 || !types.every((t) => typeof t === 'string' && TYPES.has(t))) {
      return { path: `${path}/type`, reason: `must be one or more of ${[...TYPES].join(', ')}` }
    }
  }
  for (const key of ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems']) {
    if (s[key] !== undefined && typeof s[key] !== 'number')
      return { path: `${path}/${key}`, reason: 'must be a number' }
  }
  if (s.required !== undefined && !(Array.isArray(s.required) && s.required.every((r) => typeof r === 'string'))) {
    return { path: `${path}/required`, reason: 'must be a list of names' }
  }
  if (s.enum !== undefined && !Array.isArray(s.enum)) return { path: `${path}/enum`, reason: 'must be a list' }
  if (s.additionalProperties !== undefined && typeof s.additionalProperties !== 'boolean') {
    return { path: `${path}/additionalProperties`, reason: 'must be true or false' }
  }
  if (s.properties !== undefined) {
    if (typeof s.properties !== 'object' || s.properties === null || Array.isArray(s.properties)) {
      return { path: `${path}/properties`, reason: 'must be an object' }
    }
    for (const [name, sub] of Object.entries(s.properties)) {
      const issue = schemaIssue(sub, `${path}/properties/${name}`, depth + 1)
      if (issue) return issue
    }
  }
  if (s.items !== undefined) return schemaIssue(s.items, `${path}/items`, depth + 1)
  return null
}

function typeOf(value: unknown): JsonType {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value as JsonType
}

/** The first place `value` does not match `schema` (already through schemaIssue), as `<path>: <reason>`, or null. */
export function schemaMismatch(schema: JsonSchema, value: unknown, path = ''): string | null {
  const at = path === '' ? '/' : path
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    const actual = typeOf(value)
    if (!types.some((t) => t === actual || (t === 'number' && actual === 'integer'))) {
      return `${at}: is ${actual}, not ${types.join(' or ')}`
    }
  }
  if (schema.const !== undefined && JSON.stringify(schema.const) !== JSON.stringify(value)) {
    return `${at}: is not ${JSON.stringify(schema.const)}`
  }
  if (schema.enum !== undefined && !schema.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) {
    return `${at}: is not one of ${JSON.stringify(schema.enum)}`
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return `${at}: is under ${schema.minimum}`
    if (schema.maximum !== undefined && value > schema.maximum) return `${at}: is over ${schema.maximum}`
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength)
      return `${at}: is shorter than ${schema.minLength}`
    if (schema.maxLength !== undefined && value.length > schema.maxLength)
      return `${at}: is longer than ${schema.maxLength}`
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems)
      return `${at}: has fewer than ${schema.minItems} items`
    if (schema.maxItems !== undefined && value.length > schema.maxItems)
      return `${at}: has more than ${schema.maxItems} items`
    if (schema.items !== undefined) {
      for (const [index, item] of value.entries()) {
        const wrong = schemaMismatch(schema.items, item, `${path}/${index}`)
        if (wrong) return wrong
      }
    }
  }
  if (typeOf(value) === 'object') {
    const object = value as Record<string, unknown>
    for (const name of schema.required ?? []) {
      if (!Object.hasOwn(object, name)) return `${at}: has no ${name}`
    }
    for (const [name, item] of Object.entries(object)) {
      const sub = schema.properties?.[name]
      if (sub === undefined) {
        if (schema.additionalProperties === false) return `${path}/${name}: is not allowed`
        continue
      }
      const wrong = schemaMismatch(sub, item, `${path}/${name}`)
      if (wrong) return wrong
    }
  }
  return null
}
