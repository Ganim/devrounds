import type { FlowDocumentJson, FlowNodeRunJson, FlowRunJson, JobTypeSummaryJson } from '../../data/contract.ts'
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
export type Doc = { key: string; start: string; requires_link?: string; nodes: Record<string, NodeDoc> }

export const asDoc = (document: FlowDocumentJson): Doc => structuredClone(document) as unknown as Doc

/** A new flow: one finish node, so the first plan is valid and only says what applying would create. */
export const newDoc = (key: string): Doc => ({ key, start: 'end', nodes: { end: { kind: 'finish' } } })

// The node kinds the engine runs today (NODE_SCHEMAS of flows/document.ts), in palette order; P5-T04 adds a catalog.
export type Kind = 'job' | 'wait' | 'branch' | 'park' | 'finish' | 'join' | 'race' | 'pull_request' | 'cleanup'

export const KINDS: { kind: Kind; label: string; help: string }[] = [
  { kind: 'job', label: 'Job', help: 'Runs a job type; leaves with done, failed or stopped.' },
  { kind: 'wait', label: 'Wait', help: 'Waits a while; leaves with done (or fired).' },
  { kind: 'branch', label: 'Branch', help: 'Picks a label from the last outcome, data or input.' },
  { kind: 'park', label: 'Park', help: 'Stops for a person; resumes on resumed.' },
  { kind: 'finish', label: 'Finish', help: 'Ends the run as done.' },
  { kind: 'join', label: 'Join', help: 'Runs branches at once; leaves when all come back.' },
  { kind: 'race', label: 'Race', help: 'Runs branches at once; the first back wins.' },
  { kind: 'pull_request', label: 'Pull request', help: 'Links a pull request to the task, may start a flow.' },
  { kind: 'cleanup', label: 'Cleanup', help: 'Removes a checkout of the task with a job type.' },
]

// The labels a node of each kind leaves with (flows/document.ts), offered when an edge is drawn from it.
const LABELS: Record<string, string[]> = {
  job: ['done', 'failed', 'stopped', 'default'],
  wait: ['done', 'fired', 'default'],
  park: ['resumed', 'default'],
  join: ['done', 'default'],
  pull_request: ['linked', 'started', 'running', 'default'],
  cleanup: ['done', 'failed', 'stopped', 'none', 'busy', 'default'],
}

/** The labels to offer for an edge out of `node`: its kind's, a branch's case labels, a race's branch labels. */
export function labelsOf(node: NodeDoc | undefined): string[] {
  if (!node) return ['default']
  if (node.kind === 'branch') {
    const cases = Array.isArray(node.cases) ? (node.cases as { label?: unknown }[]) : []
    return [...new Set([...cases.map((c) => String(c.label ?? '')).filter(Boolean), 'default'])]
  }
  if (node.kind === 'race') return [...Object.keys(node.branches ?? {}), 'default']
  return LABELS[node.kind] ?? ['default']
}

/** A body for a new node of `kind`; a job or cleanup node runs `jobType` in the run's `cwd` input. */
function bodyOf(kind: Kind, jobType: string): NodeDoc {
  switch (kind) {
    case 'job':
      return { kind, job_type: jobType, cwd: '{{input.cwd}}' }
    case 'cleanup':
      return { kind, job_type: jobType, cwd: '{{input.cwd}}' }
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
export function addNode(doc: Doc, kind: Kind, jobType = ''): { doc: Doc; id: string } {
  const id = freeId(doc, kind === 'job' && jobType ? jobType : kind)
  return { doc: { ...doc, nodes: { ...doc.nodes, [id]: bodyOf(kind, jobType) } }, id }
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

/** The palette: one job entry per job type of the project, then the other kinds. */
export function paletteOf(
  jobTypes: JobTypeSummaryJson[],
): { kind: Kind; jobType: string; label: string; help: string }[] {
  const jobs = jobTypes.map((jt) => ({
    kind: 'job' as const,
    jobType: jt.key,
    label: jt.key,
    help: jt.agent ? 'Agent job type.' : `Runs ${jt.program}.`,
  }))
  const job = KINDS.find((k) => k.kind === 'job')
  const rest = KINDS.filter((k) => k.kind !== 'job').map((k) => ({ ...k, jobType: jobTypes[0]?.key ?? '' }))
  return [...(jobs.length > 0 ? jobs : job ? [{ ...job, jobType: '' }] : []), ...rest]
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
