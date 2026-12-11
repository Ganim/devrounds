import type {
  CatalogJobTypeJson,
  CatalogKindJson,
  FlowCatalogJson,
  FlowDocumentJson,
  FlowNodeRunJson,
  FlowRunJson,
} from '../../data/contract.ts'
import type { Tone } from '../../lib/tones.ts'
import type { EditorEdge, EditorNode } from '../../ui/index.ts'

// The flow editor's model (P5-T03): a flow document (control-plane flows/document.ts) edited as plain JSON. While a
// person edits, the document may be invalid (a join with one branch, a field left empty), so it is held loosely here
// and the server's plan says what is wrong; nothing below validates on its own.

export type NodeDoc = Record<string, unknown> & {
  kind: string
  next?: Record<string, string>
  branches?: Record<string, string>
}
export type Doc = {
  key: string
  description?: string
  priority?: number
  dedup?: string
  input?: Record<string, unknown>
  requires_link?: string
  start: string
  nodes: Record<string, NodeDoc>
}

export const asDoc = (document: FlowDocumentJson): Doc => structuredClone(document) as unknown as Doc

/** A new flow: one finish node, so the first plan is valid and only says what applying would create. */
export const newDoc = (key: string): Doc => ({ key, start: 'end', nodes: { end: { kind: 'finish' } } })

// The node kinds, their fields and labels and the job types come from the server's node catalog (P5-T04,
// control-plane flows/catalog.ts), read off the schemas the plan checks; the web keeps no table of its own.
export type Kind = CatalogKindJson['kind']

const EMPTY_CATALOG: FlowCatalogJson = { document: [], kinds: [], jobTypes: [], actions: [] }
export const catalogOr = (catalog: FlowCatalogJson | null | undefined): FlowCatalogJson => catalog ?? EMPTY_CATALOG

/** `pull_request` as `Pull request`. */
export const kindLabel = (kind: string) => {
  const words = kind.replace(/_/g, ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/**
 * The labels to offer for an edge out of `node` (the engine's, as flows/document.ts nodeOutcomes has them): its
 * kind's, a branch's case labels, a race's branch labels, a reported agent job type's labels, then default.
 */
export function labelsOf(node: NodeDoc | undefined, catalog: FlowCatalogJson): string[] {
  if (!node) return ['default']
  const kind = catalog.kinds.find((k) => k.kind === node.kind)
  const labels = [...(kind?.outcomes ?? [])]
  if (node.kind === 'branch') {
    const cases = Array.isArray(node.cases) ? (node.cases as { label?: unknown }[]) : []
    labels.unshift(...cases.map((c) => String(c.label ?? '')).filter(Boolean))
  }
  if (node.kind === 'race') labels.push(...Object.keys(node.branches ?? {}))
  const reported = node.kind === 'job' ? catalog.jobTypes.find((jt) => jt.key === node.job_type)?.reported : null
  if (reported) labels.splice(0, labels.indexOf('done') + 1, ...reported.done, ...reported.park)
  return [...new Set([...labels, 'default'])]
}

// A new code node's module: the shape the runner calls (control-plane src/flows/code-node.ts RUNNER_SOURCE).
const CODE_STARTER = `export default async function (input: Record<string, string>, ctx: { secret(name: string): string }) {
  return { ok: true }
}
`

/**
 * A body for a new node of `kind`; a job, cleanup or enqueue node runs `jobType` in the run's `cwd` input, and an
 * action node calls the hub tool named by the same argument.
 */
function bodyOf(kind: Kind, jobType: string, jt: CatalogJobTypeJson | undefined): NodeDoc {
  switch (kind) {
    case 'job': {
      // An agent's prompt inputs start as the run's inputs of the same name, so the plan has nothing missing to warn of.
      const inputs = jt?.inputs ?? []
      const input = Object.fromEntries(inputs.map((name) => [name, `{{input.${name}}}`]))
      return { kind, job_type: jobType, cwd: '{{input.cwd}}', ...(inputs.length > 0 ? { input } : {}) }
    }
    case 'cleanup':
    case 'enqueue':
      return { kind, job_type: jobType, cwd: '{{input.cwd}}' }
    // cx-env esteira-graph.ts defaultNode's values for the kinds ported from it.
    case 'code':
      return { kind, language: 'ts', cwd: '{{input.cwd}}', source: CODE_STARTER }
    case 'approval':
      return { kind, prompt: 'Aprovar?', deadline_s: 86_400 }
    case 'map':
      return { kind, items: '{{input.items}}', flow: 'outro-fluxo', concurrency: 1, deadline_s: 3_600 }
    case 'action':
      return { kind, action: jobType }
    case 'wait':
      return { kind, duration_s: 60 }
    case 'branch':
      return { kind, cases: [{ field: 'label', equals: 'done', label: 'ok' }] }
    case 'park':
      return { kind, reason: 'Needs a person.' }
    case 'join':
    case 'race':
      return { kind, branches: {} }
    case 'pull_request':
      return { kind, provider: '', repo: '{{input.repo}}', number: '{{data.number}}' }
    case 'measure':
      return { kind }
    case 'revert':
      return { kind, flow: 'revert' }
    case 'patrol':
      return { kind, patrol: '{{input.patrol}}' }
    default:
      return { kind: 'finish' }
  }
}

// Node ids follow NODE_ID (`^[a-z][a-z0-9_-]{0,63}$`).
function freeId(doc: Doc, base: string): string {
  const stem =
    base
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^[^a-z]+/, '') || 'node'
  if (!(stem in doc.nodes)) return stem.slice(0, 64)
  for (let i = 2; ; i++) {
    const id = `${stem.slice(0, 60)}-${i}`
    if (!(id in doc.nodes)) return id
  }
}

/** `doc` with a new node of `kind` (named after its job type for a job), and its id. */
export function addNode(doc: Doc, kind: Kind, jobType = '', jt?: CatalogJobTypeJson): { doc: Doc; id: string } {
  const id = freeId(doc, kind === 'job' && jobType ? jobType : kind)
  return { doc: { ...doc, nodes: { ...doc.nodes, [id]: bodyOf(kind, jobType, jt) } }, id }
}

const without = (map: Record<string, string> | undefined, target: string) =>
  map ? Object.fromEntries(Object.entries(map).filter(([, to]) => to !== target)) : map

// A node with an empty `next` or `branches` loses the key, so the document stays as a person would write it.
function tidy(node: NodeDoc): NodeDoc {
  const out = { ...node }
  if (out.next && Object.keys(out.next).length === 0) delete out.next
  return out
}

/** `doc` without node `id` and every edge to it; the start moves to another node when it was this one. */
export function removeNode(doc: Doc, id: string): Doc {
  const nodes: Record<string, NodeDoc> = {}
  for (const [other, node] of Object.entries(doc.nodes)) {
    if (other === id) continue
    const next = without(node.next, id)
    const branches = without(node.branches, id)
    nodes[other] = tidy({ ...node, ...(next ? { next } : {}), ...(branches ? { branches } : {}) })
  }
  const start = doc.start === id ? (Object.keys(nodes)[0] ?? '') : doc.start
  return { ...doc, start, nodes }
}

/** `doc` with node `from` named `to`, every edge, branch and the start following it. */
export function renameNode(doc: Doc, from: string, to: string): Doc {
  const swap = (map: Record<string, string> | undefined) =>
    map ? Object.fromEntries(Object.entries(map).map(([label, target]) => [label, target === from ? to : target])) : map
  const nodes: Record<string, NodeDoc> = {}
  for (const [id, node] of Object.entries(doc.nodes)) {
    const next = swap(node.next)
    const branches = swap(node.branches)
    nodes[id === from ? to : id] = { ...node, ...(next ? { next } : {}), ...(branches ? { branches } : {}) }
  }
  return { ...doc, start: doc.start === from ? to : doc.start, nodes }
}

/** `doc` with field `field` of node `id` set (undefined removes it). */
export function setField(doc: Doc, id: string, field: string, value: unknown): Doc {
  const node = { ...doc.nodes[id] }
  if (value === undefined) delete node[field]
  else node[field] = value
  return { ...doc, nodes: { ...doc.nodes, [id]: node } }
}

// An edge is a `next` entry (label → target) or a join/race branch (branch label → first node).
export type EdgeKind = 'next' | 'branch'
export type DocEdge = { id: string; kind: EdgeKind; from: string; label: string; to: string }

const edgeId = (kind: EdgeKind, from: string, label: string) => `${kind}:${from}:${label}`

export function edgesOf(doc: Doc): DocEdge[] {
  return Object.entries(doc.nodes).flatMap(([from, node]) => [
    ...Object.entries(node.branches ?? {}).map(([label, to]) => ({
      id: edgeId('branch', from, label),
      kind: 'branch' as const,
      from,
      label,
      to,
    })),
    ...Object.entries(node.next ?? {}).map(([label, to]) => ({
      id: edgeId('next', from, label),
      kind: 'next' as const,
      from,
      label,
      to,
    })),
  ])
}

export const findEdge = (doc: Doc, id: string): DocEdge | undefined => edgesOf(doc).find((e) => e.id === id)

/** `doc` with the edge `label` from `from` to `to` (replacing one of the same label). */
export function addEdge(doc: Doc, kind: EdgeKind, from: string, label: string, to: string): Doc {
  const node = doc.nodes[from]
  const field = kind === 'branch' ? 'branches' : 'next'
  return setField(doc, from, field, { ...(node[field] ?? {}), [label]: to })
}

export function removeEdge(doc: Doc, edge: DocEdge): Doc {
  const field = edge.kind === 'branch' ? 'branches' : 'next'
  const rest = Object.fromEntries(Object.entries(doc.nodes[edge.from][field] ?? {}).filter(([l]) => l !== edge.label))
  return setField(doc, edge.from, field, field === 'next' && Object.keys(rest).length === 0 ? undefined : rest)
}

export function relabelEdge(doc: Doc, edge: DocEdge, label: string): Doc {
  return addEdge(removeEdge(doc, edge), edge.kind, edge.from, label, edge.to)
}

const TEMPLATE_INPUT = /\{\{\s*input\.([A-Za-z0-9_]{1,64})\s*\}\}/g

/** The run inputs the document's templates read (`{{input.<name>}}`), which a start must give. */
export function inputNamesOf(doc: Doc): string[] {
  const names = new Set<string>()
  const visit = (value: unknown): void => {
    if (typeof value === 'string') for (const [, name] of value.matchAll(TEMPLATE_INPUT)) names.add(name)
    else if (Array.isArray(value)) value.forEach(visit)
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(visit)
  }
  visit(doc.nodes)
  return [...names].sort()
}

/**
 * The templates a field may read, offered as chips under it (flows/document.ts TEMPLATE_FIELDS): the inputs the
 * document already reads, the task's key and its link of the kind the flow requires, then data and the task's title
 * where the field takes them.
 */
export function templateHints(use: { data: boolean; title: boolean }, doc: Doc): string[] {
  const inputs = inputNamesOf(doc)
  return [
    ...(inputs.length > 0 ? inputs.map((name) => `{{input.${name}}}`) : ['{{input.name}}']),
    '{{task.key}}',
    ...(doc.requires_link ? [`{{task.link.${doc.requires_link}}}`] : []),
    ...(use.data ? ['{{data.name}}'] : []),
    ...(use.title ? ['{{task.title}}'] : []),
  ]
}

/** The node an issue path (`/nodes/<id>/...`) points at, and the field under it. */
export function issueTarget(path: string): { node: string | null; field: string | null } {
  const [, root, node, field] = path.split('/')
  return root === 'nodes' && node ? { node, field: field ?? null } : { node: null, field: null }
}

function detailOf(node: NodeDoc): string {
  const count = (v: unknown) => (v && typeof v === 'object' ? Object.keys(v).length : 0)
  switch (node.kind) {
    case 'job':
    case 'cleanup':
      return `${node.kind} · ${String(node.job_type || '?')}`
    case 'wait':
      return `wait · ${String(node.duration_s ?? '?')} s`
    case 'branch':
      return `branch · ${Array.isArray(node.cases) ? node.cases.length : 0} cases`
    case 'join':
    case 'race':
      return `${node.kind} · ${count(node.branches)} branches`
    case 'pull_request':
      return 'pull request'
    default:
      return node.kind
  }
}

// What a kind looks like while building: work in info, a stop for a person in warn, the end in ok.
const KIND_TONE: Record<string, Tone> = {
  job: 'info',
  cleanup: 'info',
  pull_request: 'info',
  measure: 'info',
  revert: 'info',
  patrol: 'info',
  wait: 'idle',
  park: 'warn',
  finish: 'ok',
}

/** The graph of the document to build: each node with its kind, the start marked, the node of the plan's issue flagged. */
export function buildGraph(doc: Doc, flaggedNode: string | null): { nodes: EditorNode[]; edges: EditorEdge[] } {
  const nodes = Object.entries(doc.nodes).map(([id, node]) => ({
    id,
    title: id,
    detail: detailOf(node),
    tone: KIND_TONE[node.kind] ?? 'neutral',
    badge: id === doc.start ? 'start' : undefined,
    flagged: id === flaggedNode,
  }))
  const ids = new Set(Object.keys(doc.nodes))
  // An edge to a node that does not exist is the plan's issue; it is not drawn (React Flow cannot draw it).
  const edges = edgesOf(doc)
    .filter((e) => ids.has(e.to))
    .map((e) => ({ id: e.id, from: e.from, to: e.to, label: e.label, dashed: e.kind === 'branch' }))
  return { nodes, edges }
}

const TROUBLE = new Set(['failed', 'stopped', 'cancelled', 'aborted'])

/** A node run's tone: open is info, a failed or stopped outcome danger, any other end ok. */
export const nodeRunTone = (n: FlowNodeRunJson): Tone =>
  n.endedAt === null ? 'info' : TROUBLE.has(n.outcome ?? '') ? 'danger' : 'ok'

const RUN_TONE: Record<string, Tone> = { running: 'info', done: 'ok', parked: 'warn', cancelled: 'idle' }
export const flowRunTone = (state: string): Tone => RUN_TONE[state] ?? 'neutral'

/** The node runs of `run`, newest last, by node. */
export function latestByNode(run: FlowRunJson): Map<string, FlowNodeRunJson> {
  const latest = new Map<string, FlowNodeRunJson>()
  for (const n of run.nodes) latest.set(n.node, n)
  return latest
}

/**
 * The run painted on the graph of its version: each reached node in the tone of its latest visit (the last one warn
 * when the run parked there), its visit count, the open ones live; an edge is lit when its node left by its label (or
 * by `default`, for a label with no edge of its own) and its target was reached. Nodes and edges never reached fade.
 */
export function observeGraph(doc: Doc, run: FlowRunJson): { nodes: EditorNode[]; edges: EditorEdge[] } {
  const latest = latestByNode(run)
  const last = run.nodes.at(-1)?.node
  const nodes = Object.entries(doc.nodes).map(([id, node]) => {
    const n = latest.get(id)
    const visits = run.visits[id] ?? 0
    const tone: Tone = !n ? 'neutral' : run.state === 'parked' && id === last ? 'warn' : nodeRunTone(n)
    return {
      id,
      title: id,
      detail: n ? `${detailOf(node)} · ${n.endedAt === null ? 'running' : (n.outcome ?? 'ended')}` : detailOf(node),
      tone,
      fill: n && n.endedAt !== null ? ('solid' as const) : ('soft' as const),
      dim: !n,
      live: n?.endedAt === null && run.state === 'running',
      badge: visits > 1 ? `×${visits}` : id === doc.start ? 'start' : undefined,
    }
  })
  const left = new Map<string, Set<string>>()
  for (const n of run.nodes) if (n.outcome !== null) left.set(n.node, (left.get(n.node) ?? new Set()).add(n.outcome))
  const ids = new Set(Object.keys(doc.nodes))
  const edges = edgesOf(doc)
    .filter((e) => ids.has(e.to))
    .map((e) => {
      const outcomes = left.get(e.from) ?? new Set<string>()
      const next = doc.nodes[e.from].next ?? {}
      const byLabel =
        e.kind === 'branch' ||
        outcomes.has(e.label) ||
        (e.label === 'default' && [...outcomes].some((o) => !(o in next)))
      const lit = latest.has(e.to) && latest.has(e.from) && byLabel
      return {
        id: e.id,
        from: e.from,
        to: e.to,
        label: e.label,
        dashed: e.kind === 'branch',
        lit,
        dim: !lit,
        live: lit && latest.get(e.to)?.endedAt === null && run.state === 'running',
      }
    })
  return { nodes, edges }
}

export type PaletteItem = { kind: Kind; jobType: string; label: string; help: string; agent: boolean }

// What a job type's palette entry says: what it runs, and what a job node of it may give (inputs, args, env).
function jobTypeHelp(jt: CatalogJobTypeJson): string {
  const parts = [jt.agent ? 'Agent job type.' : `Runs ${jt.program}.`]
  if (jt.inputs.length > 0) parts.push(`Prompt reads ${jt.inputs.map((i) => `{{input.${i}}}`).join(', ')}.`)
  if (jt.argsFromJob) parts.push('Takes job args.')
  if (jt.jobEnv.length > 0) parts.push(`A job may set ${jt.jobEnv.join(', ')}.`)
  if (jt.secrets.length > 0) parts.push(`Gets ${jt.secrets.join(', ')} from the vault.`)
  if (jt.reported) parts.push(`Leaves with ${[...jt.reported.done, ...jt.reported.park].join(', ')}.`)
  return parts.join(' ')
}

/** The palette, from the node catalog: one job entry per job type of the project, then the other kinds. */
export function paletteOf(catalog: FlowCatalogJson): PaletteItem[] {
  const jobs = catalog.jobTypes.map(
    (jt): PaletteItem => ({ kind: 'job', jobType: jt.key, label: jt.key, help: jobTypeHelp(jt), agent: jt.agent }),
  )
  const firstJobType = catalog.jobTypes[0]?.key ?? ''
  return catalog.kinds.flatMap((k): PaletteItem[] => {
    const item = { kind: k.kind, jobType: firstJobType, label: kindLabel(k.kind), help: k.help, agent: false }
    if (k.kind !== 'job') return [item]
    return jobs.length > 0 ? jobs : [{ ...item, jobType: '' }]
  })
}

/** The flows page's URL with `changes` applied (null removes a parameter): the open flow, mode and run are links. */
export function flowsHref(filters: URLSearchParams, changes: Record<string, string | null>): string {
  const query = new URLSearchParams(filters)
  for (const [name, value] of Object.entries(changes)) {
    if (value === null || value === '') query.delete(name)
    else query.set(name, value)
  }
  return `#/flows${query.size > 0 ? `?${query}` : ''}`
}

// A member pref name (prefs/service.ts PREF_NAME): `flows.layout.<key>` fits for any key up to 87 characters.
const PREF_NAME = /^[a-z][a-z0-9.-]{0,99}$/

/** The member pref that keeps where this member placed the nodes of flow `key`, or null when the key cannot name one. */
export function layoutPrefOf(key: string): string | null {
  const name = `flows.layout.${key}`
  return PREF_NAME.test(name) ? name : null
}
