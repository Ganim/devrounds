import type { FlowCatalogJson } from '../../../data/contract.ts'
import {
  addEdge,
  addNode,
  type Doc,
  edgesOf,
  type Kind,
  type NodeDoc,
  removeEdge,
  removeNode,
  renameNode,
} from '../flows.ts'
import { type FlowGraph, type GraphEdge, type GraphNode, isSynthetic, PARKED_ID } from './graph.ts'

// The Esteira's build mode (P5-T116): the document being edited is a DevRounds flow document (flows.ts Doc, the old
// editor's model and ops) and the canvas draws it through docToGraph, the client twin of control-plane
// src/flows/esteira.ts flowToGraph (web/ only imports server types, so the few rules live in both; keep them equal).
// cx-env edits its graph and turns it back into a definition (esteira-graph.ts graphToFlow); a DevRounds document has
// no layout, so the graph is always derived and positions a person drags stay on the canvas until reload.

type Family = GraphNode['family']

function short(text: string, max = 60): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '')
const keysOf = (v: unknown) => (v && typeof v === 'object' ? Object.keys(v) : [])
const casesOf = (n: NodeDoc) => (Array.isArray(n.cases) ? (n.cases as { label?: unknown }[]) : [])

export const isAgentJob = (catalog: FlowCatalogJson, jobType: unknown) =>
  catalog.jobTypes.some((jt) => jt.key === jobType && jt.agent)

export function familyOf(n: NodeDoc, catalog: FlowCatalogJson): Family {
  switch (n.kind) {
    case 'job':
      return isAgentJob(catalog, n.job_type) ? 'agent' : 'shell'
    case 'cleanup':
    case 'code':
      return 'shell'
    case 'branch':
    case 'join':
    case 'race':
      return 'logic'
    case 'wait':
    case 'map':
      return 'wait'
    case 'approval':
      return 'gate'
    case 'enqueue':
      return 'queue'
    case 'park':
      return 'park'
    case 'finish':
      return 'end'
    default:
      return 'action'
  }
}

function subtitleOf(n: NodeDoc): string {
  switch (n.kind) {
    case 'job':
      return short(`${str(n.job_type)} · ${str(n.cwd)}`)
    case 'cleanup':
      return short(`${str(n.job_type)}${n.branch ? ` · ${str(n.branch)}` : ''}`)
    case 'wait':
      return `${str(n.duration_s)}s`
    case 'branch':
      return short(
        casesOf(n)
          .map((c) => str(c.label))
          .join(' · '),
      )
    case 'join':
    case 'race':
      return short(keysOf(n.branches).join(' · '))
    case 'park':
      return short(str(n.reason))
    case 'finish':
      return 'a execução termina'
    case 'pull_request':
      return short(`${str(n.repo)} #${str(n.number)}${n.flow ? ` → ${str(n.flow)}` : ''}`)
    case 'measure':
      return short(str(n.indicator) || 'o indicador da tarefa')
    case 'revert':
      return short(`fluxo ${str(n.flow)}`)
    case 'patrol':
      return short(`patrulha ${str(n.patrol)}`)
    case 'approval':
      return short(str(n.prompt) || 'aprovação humana')
    case 'map':
      return short(`${str(n.flow)} × ${str(n.items)}`)
    case 'action':
      return str(n.action)
    case 'enqueue':
      return short(`fila ${str(n.queue) || str(n.job_type)}`)
    case 'code':
      return short(`código ${str(n.language)} · ${n.network === 'egress' ? 'com rede' : 'sem rede'}`)
    default:
      return ''
  }
}

/** The labels a node leaves with that its kind names first (flows/esteira.ts namedLabels). */
function namedLabels(n: NodeDoc, catalog: FlowCatalogJson): string[] {
  if (n.kind === 'park' || n.kind === 'finish') return []
  if (n.kind === 'branch') return [...new Set(casesOf(n).map((c) => str(c.label)))]
  if (n.kind === 'race') return keysOf(n.branches)
  return (catalog.kinds.find((k) => k.kind === n.kind)?.outcomes ?? []).slice(0, 1)
}

/** `doc` as the canvas's graph, with the trigger nodes of the stored flow in front of its start. */
export function docToGraph(doc: Doc, triggers: readonly GraphNode[], catalog: FlowCatalogJson): FlowGraph {
  const nodes: GraphNode[] = []
  const edges: GraphEdge[] = []
  for (const t of triggers) {
    nodes.push(t)
    const label = t.trigger?.filter ? 'se filtro' : ''
    edges.push({ id: `${t.id}->${doc.start}`, source: t.id, target: doc.start, label, kind: 'trigger' })
  }
  let needParked = false
  for (const [id, node] of Object.entries(doc.nodes)) {
    const { next, ...body } = node
    const family = familyOf(node, catalog)
    nodes.push({
      id,
      family,
      type: node.kind === 'job' ? family : node.kind,
      title: id,
      subtitle: subtitleOf(node),
      start: id === doc.start,
      def: body,
      position: null,
    })
    for (const [label, target] of Object.entries(next ?? {}))
      edges.push({ id: `${id}:${label}`, source: id, target, label, kind: 'next' })
    if (node.kind === 'join' || node.kind === 'race')
      for (const [label, target] of Object.entries(node.branches ?? {}))
        edges.push({ id: `${id}>${label}`, source: id, target, label, kind: 'branch' })
    const routed = next ?? {}
    if (routed.default !== undefined) continue
    for (const label of namedLabels(node, catalog).filter((l) => routed[l] === undefined)) {
      needParked = true
      edges.push({ id: `${id}:${label}:park`, source: id, target: PARKED_ID, label, kind: 'implicit-park' })
    }
  }
  if (needParked)
    nodes.push({
      id: PARKED_ID,
      family: 'park',
      type: 'parked',
      title: 'Parada',
      subtitle: 'saída sem ligação: a execução para',
      start: false,
      position: null,
    })
  const { start: _start, nodes: _nodes, ...meta } = doc
  return { meta: meta as FlowGraph['meta'], start: doc.start, layoutExtra: {}, nodes, edges }
}

/** The document a graph from the server draws (the inverse of docToGraph; the read carries the graph, not the doc). */
export function graphToDoc(graph: FlowGraph): Doc {
  const nodes: Record<string, NodeDoc> = {}
  for (const n of graph.nodes) {
    if (isSynthetic(n.id) || !n.def) continue
    const out = graph.edges.filter((e) => e.source === n.id && e.kind === 'next')
    const next = Object.fromEntries(out.map((e) => [e.label, e.target]))
    nodes[n.id] = { ...(n.def as NodeDoc), ...(out.length > 0 ? { next } : {}) }
  }
  return { ...(graph.meta as Omit<Doc, 'start' | 'nodes'>), start: graph.start, nodes }
}

/** The flow's own fields as FlowPanel edits them (cx-env onMeta); undefined or an empty text removes a field. */
export type MetaPatch = Partial<Omit<Doc, 'key' | 'nodes'>>

export function setMeta(doc: Doc, patch: MetaPatch): Doc {
  const next: Record<string, unknown> = { ...doc, ...patch }
  for (const [k, v] of Object.entries(patch)) if (v === undefined || v === '' || v === null) delete next[k]
  return next as Doc
}

// NODE_ID of flows/document.ts.
const NODE_ID = /^[a-z][a-z0-9_-]{0,63}$/

/** cx-env renameNode's checks, in its words. */
export function renameChecked(doc: Doc, from: string, to: string): Doc {
  if (!NODE_ID.test(to)) throw new Error('id: minúsculas, dígitos, _ e -; começa com letra')
  if (to !== from && to in doc.nodes) throw new Error(`já existe um passo ${to}`)
  return renameNode(doc, from, to)
}

/** The node's body replaced (from the inspector's form or JSON), keeping its edges. */
export function updateNode(doc: Doc, id: string, body: Record<string, unknown>): Doc {
  if (typeof body.kind !== 'string') throw new Error('o passo precisa de um kind')
  const { next: _next, ...rest } = body
  const next = doc.nodes[id]?.next
  return { ...doc, nodes: { ...doc.nodes, [id]: { ...rest, kind: body.kind, ...(next ? { next } : {}) } } }
}

/** Edge `outcome` from `source` to `target`, replacing one of the same outcome (cx-env connect). */
export const connect = (doc: Doc, source: string, target: string, outcome: string) =>
  addEdge(doc, 'next', source, outcome, target)

/** No edge `outcome` from `source` (cx-env disconnect). */
export function disconnect(doc: Doc, source: string, outcome: string): Doc {
  const edge = edgesOf(doc).find((e) => e.kind === 'next' && e.from === source && e.label === outcome)
  return edge ? removeEdge(doc, edge) : doc
}

export const setStart = (doc: Doc, id: string): Doc => ({ ...doc, start: id })

/** A new node of `kind` (a job of `jobType`; an action calls the catalog's first tool), and its id. */
export function addKind(doc: Doc, kind: Kind, jobType: string, catalog: FlowCatalogJson) {
  return addNode(
    doc,
    kind,
    kind === 'action' ? (catalog.actions[0] ?? '') : jobType,
    catalog.jobTypes.find((jt) => jt.key === jobType),
  )
}

/**
 * Node `id` as a fresh node of `kind` (the inspector's Tipo, which reaches the DevRounds kinds the palette, cx-env's,
 * has no item for), keeping its id and edges. A job, cleanup or enqueue keeps the node's job type when it had one.
 */
export function changeKind(doc: Doc, id: string, kind: Kind, catalog: FlowCatalogJson): Doc {
  const old = doc.nodes[id]
  if (!old || old.kind === kind) return doc
  const jobType = str(old.job_type) || (catalog.jobTypes[0]?.key ?? '')
  const { doc: added, id: tmp } = addKind(doc, kind, jobType, catalog)
  return updateNode(doc, id, added.nodes[tmp])
}

/** The outcomes to offer for an edge out of `node` (the catalog's labels, flows.ts labelsOf). */
export { labelsOf } from '../flows.ts'
export { removeNode }
