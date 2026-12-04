import type { TSchema } from '@sinclair/typebox'
import { promptArgCount, promptInputs } from '../engines/agent-runtime/prompt.ts'
import { listHubProviders } from '../engines/registry.ts'
import { jobTypeDefs } from '../job-types/service.ts'
import { findProject, run, type TenantCtx } from '../planning/resolve.ts'
import {
  FlowDocument,
  KIND_OUTCOMES,
  NODE_SCHEMAS,
  type NodeKind,
  TEMPLATE_FIELDS,
  type TemplateUse,
} from './document.ts'

// The node catalog (P5-T04): what the web flow editor's palette and inspector render. It is read off the schemas
// findFlowIssue checks (flows/document.ts NODE_SCHEMAS, their descriptions and `references`) and the template table
// it checks templates with, so a field added to a kind shows in the editor with its type, limits and help without a
// second table to keep; catalog.test.ts builds a node of each kind from the catalog alone and has the check accept it.

/** What a value points at, so the editor offers the existing ones. */
export type Reference = 'node' | 'job_type' | 'queue' | 'machine' | 'flow'

/** A value's shape, as the editor's form controls need it. `json` is a shape the editor has no control for. */
export type CatalogValue =
  | {
      type: 'text'
      pattern?: string
      minLength?: number
      maxLength?: number
      references?: Reference
      // A fixed value (a literal): the editor sets it and shows no control.
      const?: string
    }
  | { type: 'choice'; options: string[] }
  | { type: 'integer' | 'number'; minimum?: number; maximum?: number }
  | { type: 'boolean' }
  // A string, a number, true, false or null, compared as it is (a branch case's `equals`).
  | { type: 'literal' }
  // `keysOf`: the items name keys of the sibling map field of that name.
  | { type: 'list'; of: CatalogValue; minItems?: number; maxItems?: number; keysOf?: string }
  | { type: 'map'; keyPattern: string; of: CatalogValue; minEntries?: number; maxEntries?: number }
  | { type: 'object'; fields: CatalogField[] }
  | { type: 'json' }

export type CatalogField = {
  name: string
  required: boolean
  help: string | null
  // What its templates may read beyond the input and the task's key and links; null: it takes no templates.
  templates: TemplateUse | null
  value: CatalogValue
}

export type CatalogKind = {
  kind: NodeKind
  help: string
  // Without `kind`; `next` and a join's or race's `branches` are edges (maps of node references).
  fields: CatalogField[]
  // The labels it leaves with before its own fields add some: a branch's case labels, a race's branch labels and a
  // reported agent job's labels come from the node and its job type.
  outcomes: string[]
}

/** A job type as a palette entry: what a job node of it may give and what its prompt reads. */
export type CatalogJobType = {
  key: string
  program: string
  agent: boolean
  argsFromJob: boolean
  // The env names a job may set (job_env).
  jobEnv: string[]
  // The prompt inputs and how many args its prompt reads (an agent job type; none otherwise).
  inputs: string[]
  promptArgs: number
  // The variables its runs get from the vault (each secret's `as`).
  secrets: string[]
  // A reported agent's result labels; null for any other job type.
  reported: { done: string[]; park: string[] } | null
}

export type FlowCatalog = {
  // The document's own fields (key, requires_link, start).
  document: CatalogField[]
  kinds: CatalogKind[]
  jobTypes: CatalogJobType[]
  // The hub tools an action node may call: every provider's but those that publish outside (flows/warnings.ts).
  actions: string[]
}

type Json = Record<string, unknown> & { anyOf?: Json[]; const?: unknown; type?: string; description?: string }

const LITERAL_TYPES = new Set(['string', 'number', 'boolean', 'null'])
const limits = (s: Json, names: string[]) =>
  Object.fromEntries(names.filter((n) => s[n] !== undefined).map((n) => [n, s[n]]))

/** The catalog shape of a schema (TypeBox schemas are JSON Schema). */
export function describe(schema: TSchema): CatalogValue {
  const s = schema as Json
  if (typeof s.const === 'string') return { type: 'text', const: s.const }
  if (s.anyOf) {
    if (s.anyOf.every((o) => typeof o.const === 'string'))
      return { type: 'choice', options: s.anyOf.map((o) => String(o.const)) }
    if (s.anyOf.every((o) => typeof o.type === 'string' && LITERAL_TYPES.has(o.type))) return { type: 'literal' }
    return { type: 'json' }
  }
  switch (s.type) {
    case 'string':
      return { type: 'text', ...limits(s, ['pattern', 'minLength', 'maxLength', 'references']) }
    case 'integer':
    case 'number':
      return { type: s.type, ...limits(s, ['minimum', 'maximum']) }
    case 'boolean':
      return { type: 'boolean' }
    case 'array':
      return { type: 'list', of: describe(s.items as TSchema), ...limits(s, ['minItems', 'maxItems', 'keysOf']) }
    case 'object': {
      const patterns = s.patternProperties as Record<string, TSchema> | undefined
      if (patterns) {
        const [keyPattern, of] = Object.entries(patterns)[0]
        const { minProperties, maxProperties } = s as { minProperties?: number; maxProperties?: number }
        return {
          type: 'map',
          keyPattern,
          of: describe(of),
          ...(minProperties === undefined ? {} : { minEntries: minProperties }),
          ...(maxProperties === undefined ? {} : { maxEntries: maxProperties }),
        }
      }
      return { type: 'object', fields: fieldsOf(schema) }
    }
    default:
      return { type: 'json' }
  }
}

function fieldsOf(schema: TSchema, templates: Record<string, TemplateUse> = {}): CatalogField[] {
  const s = schema as Json & { properties?: Record<string, TSchema>; required?: string[] }
  return Object.entries(s.properties ?? {}).map(([name, field]) => ({
    name,
    required: (s.required ?? []).includes(name),
    help: (field as Json).description ?? null,
    templates: templates[name] ?? null,
    value: describe(field),
  }))
}

/** Every node kind the engine runs, with its fields, help and labels. */
export function nodeKinds(): CatalogKind[] {
  return (Object.entries(NODE_SCHEMAS) as [NodeKind, TSchema][]).map(([kind, schema]) => ({
    kind,
    help: (schema as Json).description ?? '',
    fields: fieldsOf(schema, TEMPLATE_FIELDS[kind]).filter((f) => f.name !== 'kind'),
    outcomes: [...KIND_OUTCOMES[kind]],
  }))
}

/** The node catalog of a project: the node kinds and the project's job types (any member). */
export function flowCatalog(ctx: TenantCtx, projectKey: string): Promise<FlowCatalog> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const defs = [...(await jobTypeDefs(trx, project.id)).values()].sort((a, b) => (a.key < b.key ? -1 : 1))
    const jobTypes = defs.map((def): CatalogJobType => {
      const templates = def.agent
        ? [def.agent.prompt, def.agent.system_prompt_append].filter((t) => t !== undefined)
        : []
      return {
        key: def.key,
        program: def.command.program,
        agent: def.agent !== null,
        argsFromJob: def.args_from_job,
        jobEnv: def.job_env,
        inputs: [...new Set(templates.flatMap(promptInputs))],
        promptArgs: Math.max(0, ...templates.map(promptArgCount)),
        secrets: def.secrets.map((secret) => secret.as),
        reported:
          def.agent?.result.kind === 'reported' ? { done: def.agent.result.done, park: def.agent.result.park } : null,
      }
    })
    const actions = listHubProviders()
      .flatMap((p) => p.tools)
      .filter((tool) => tool.risk !== 'publish-external')
      .map((tool) => tool.name)
      .sort()
    return { document: fieldsOf(FlowDocument).filter((f) => f.name !== 'nodes'), kinds: nodeKinds(), jobTypes, actions }
  })
}
