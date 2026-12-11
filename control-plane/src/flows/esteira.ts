import { sql } from 'kysely'
import { fail } from '../errors/error.ts'
import { findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { isUuid } from '../runs/view.ts'
import { type FlowDocument, type FlowNode, nodeOutcomes } from './document.ts'
import { diffDocuments } from './editor.ts'
import { fluxoRun } from './fluxo.ts'
import { listFlowRuns, listFlows } from './service.ts'

// The Esteira's read model (P5-T114): a flow document as cx-env's canvas graph (cx-env src/ui/esteira-graph.ts
// @7d69dd2) and the answers of its `GET /api/flow/esteira[/<flow>]` (esteira-routes.ts esteiraGet), so the canvas
// copied in web/ draws a DevRounds flow unchanged. The graph is built here because web/ only imports server types.
//
// Mapping onto DevRounds semantics (flows/document.ts):
// - every node is a graph node and every `next[label] = target` an edge labelled `label`; a join or race also has one
//   `branch` edge per branch to its first node;
// - a label with no edge parks the run (DevRounds has no implicit end: `finish` ends it), drawn as an implicit edge to
//   the synthetic `__parked` node, for a branch's case labels, a race's branch labels and every other node's first
//   label (done for a job), as cx-env draws only the labels a definition names;
// - a job node is typed `agent` when its job type runs an agent, `shell` otherwise, so the canvas's cx-env labels and
//   families fit; the other kinds keep their own name;
// - webhook triggers that start the flow are nodes in front of `start`;
// - DevRounds documents carry no layout: every position is null and the canvas lays the graph out.

export const PARKED_ID = '__parked'
export const TRIGGER_PREFIX = 'trigger:'

export type GraphFamily =
  | 'trigger'
  | 'agent'
  | 'shell'
  | 'logic'
  | 'gate'
  | 'wait'
  | 'action'
  | 'queue'
  | 'end'
  | 'park'
export type XY = { x: number; y: number }
export type TriggerSummary = { name: string; type: string; detail: string; filter: string | null }
export type GraphNode = {
  id: string
  family: GraphFamily
  type: string
  title: string
  subtitle: string
  start: boolean
  // The node's document without `next` (edges carry it); absent on synthetic nodes.
  def?: Record<string, unknown>
  trigger?: TriggerSummary
  position: XY | null
}
export type EdgeKind = 'next' | 'branch' | 'implicit-end' | 'implicit-park' | 'trigger'
export type GraphEdge = { id: string; source: string; target: string; label: string; kind: EdgeKind }
export type FlowGraph = {
  // Everything of the document but `start` and `nodes` (cx-env: the FlowDef but start, nodes and layout).
  meta: Omit<FlowDocument, 'start' | 'nodes'>
  start: string
  layoutExtra: Record<string, never>
  nodes: GraphNode[]
  edges: GraphEdge[]
}

export type OverlayStatus = 'ok' | 'running' | 'waiting' | 'failed' | 'cancelled' | 'pending'
export type StepLike = {
  id: string
  seq: number
  node: string
  type: string
  status: 'pending' | 'running' | 'done' | 'failed' | 'cancelled'
  outcome: string | null
  error: string | null
  attempt: number
  startedAt: number | null
  endedAt: number | null
  deadlineAt: number | null
}
export type NodeOverlay = {
  status: OverlayStatus
  visits: number
  attempts: number
  durationMs: number
  outcome: string | null
  error: string | null
  deadlineAt: number | null
}
export type RunOverlay = { nodes: Record<string, NodeOverlay>; edges: string[]; terminal: string | null }

export type EsteiraRunSummary = {
  id: string
  flow: string
  flowVersion: string
  status: string
  node: string | null
  outcome: string | null
  error: string | null
  createdAt: number
  updatedAt: number
  endedAt: number | null
  subject: string | null
}
export type EsteiraAudit = {
  id: number
  at: number
  actor: string
  action: string
  fromVersion: string | null
  toVersion: string | null
  reason: string | null
  changes: number
}
export type EsteiraFlowItem = {
  name: string
  version: string
  source: string
  builtin: boolean
  errors: string[]
  description: string | null
  nodes: number
  triggers: string[]
}
export type EsteiraFlow = {
  flow: { name: string; version: string; source: string; builtin: boolean; errors: string[] }
  doc: FlowDocument
  graph: FlowGraph
  history: { versions: Array<{ version: string; createdAt: number; active: boolean }>; audit: EsteiraAudit[] }
  runs: EsteiraRunSummary[]
  run: { run: EsteiraRunSummary; steps: StepLike[]; overlay: RunOverlay; graph?: FlowGraph } | null
}

// cx-env's `source` words; a DevRounds flow is always a stored version (flow set or the editor).
const SOURCE = 'stored'
const HISTORY = 15
const RUNS = 30

// A run shows its version as `v<n>` (cx-env run rows); the flow and its history print plain numbers (cx renders `v {version}`).
const version = (n: number) => `v${n}`
const at = (d: Date) => d.getTime()

function short(text: string, max = 60): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

function familyOf(node: FlowNode, agent: boolean): GraphFamily {
  switch (node.kind) {
    case 'job':
      return agent ? 'agent' : 'shell'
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

/** The second line of a node card: what it runs, in one line. */
function subtitleOf(node: FlowNode): string {
  switch (node.kind) {
    case 'job':
      return short(`${node.job_type} · ${node.cwd}`)
    case 'cleanup':
      return short(`${node.job_type}${node.branch ? ` · ${node.branch}` : ''}`)
    case 'wait':
      return `${node.duration_s}s`
    case 'branch':
      return short(node.cases.map((c) => c.label).join(' · '))
    case 'join':
    case 'race':
      return short(Object.keys(node.branches).join(' · '))
    case 'park':
      return short(node.reason)
    case 'finish':
      return 'a execução termina'
    case 'pull_request':
      return short(`${node.repo} #${node.number}${node.flow ? ` → ${node.flow}` : ''}`)
    case 'measure':
      return short(node.indicator ?? 'o indicador da tarefa')
    case 'revert':
      return short(`fluxo ${node.flow}`)
    case 'patrol':
      return short(`patrulha ${node.patrol}`)
    case 'approval':
      return short(node.prompt ?? 'aprovação humana')
    case 'map':
      return short(`${node.flow} × ${node.items}`)
    case 'action':
      return node.action
    case 'enqueue':
      return short(`fila ${node.queue ?? node.job_type}`)
    case 'code':
      return short(`código ${node.language} · ${node.network === 'egress' ? 'com rede' : 'sem rede'}`)
  }
}

/** The labels drawn to `__parked` when they have no edge: the ones the definition names, as cx-env draws. */
function namedLabels(node: FlowNode): string[] {
  if (node.kind === 'park' || node.kind === 'finish') return []
  if (node.kind === 'branch') return [...new Set(node.cases.map((c) => c.label))]
  if (node.kind === 'race') return Object.keys(node.branches)
  return nodeOutcomes(node).slice(0, 1)
}

type TriggerRow = { key: string; provider: string; event: string; actions: string[]; filter: unknown }

function summarizeTrigger(t: TriggerRow): TriggerSummary {
  const detail = `${t.provider} ${t.event}${t.actions.length > 0 ? ` (${t.actions.join(', ')})` : ''}`
  const filter = t.filter === null || t.filter === undefined ? null : short(JSON.stringify(t.filter))
  return { name: t.key, type: 'event', detail: short(detail), filter }
}

/** A flow document (and the triggers that start it) as cx-env's canvas graph. `agents` = job types that run an agent. */
export function flowToGraph(
  doc: FlowDocument,
  triggers: readonly TriggerRow[],
  agents: ReadonlySet<string>,
): FlowGraph {
  const nodes: GraphNode[] = []
  const edges: GraphEdge[] = []
  let needParked = false
  for (const t of triggers) {
    const summary = summarizeTrigger(t)
    const id = `${TRIGGER_PREFIX}${t.key}`
    nodes.push({
      id,
      family: 'trigger',
      type: 'trigger',
      title: t.key,
      subtitle: summary.detail,
      start: false,
      trigger: summary,
      position: null,
    })
    edges.push({
      id: `${id}->${doc.start}`,
      source: id,
      target: doc.start,
      label: summary.filter ? 'se filtro' : '',
      kind: 'trigger',
    })
  }
  for (const [id, node] of Object.entries(doc.nodes)) {
    const { next, ...body } = node as FlowNode & { next?: Record<string, string> }
    const agent = node.kind === 'job' && agents.has(node.job_type)
    nodes.push({
      id,
      family: familyOf(node, agent),
      type: node.kind === 'job' ? (agent ? 'agent' : 'shell') : node.kind,
      title: id,
      subtitle: subtitleOf(node),
      start: id === doc.start,
      def: body,
      position: null,
    })
    for (const [label, target] of Object.entries(next ?? {}))
      edges.push({ id: `${id}:${label}`, source: id, target, label, kind: 'next' })
    if (node.kind === 'join' || node.kind === 'race')
      for (const [label, target] of Object.entries(node.branches))
        edges.push({ id: `${id}>${label}`, source: id, target, label, kind: 'branch' })
    const routed = next ?? {}
    if (routed.default !== undefined) continue
    for (const label of namedLabels(node).filter((l) => routed[l] === undefined)) {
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
  return { meta, start: doc.start, layoutExtra: {}, nodes, edges }
}

const WAITING_TYPES = new Set(['wait'])

/** A run's steps (journal order) → per-node status and the edges taken (cx-env `runOverlay`). */
export function runOverlay(graph: FlowGraph, steps: readonly StepLike[], runStatus: string, now: number): RunOverlay {
  const nodes: Record<string, NodeOverlay> = {}
  const ordered = [...steps].sort((a, b) => a.seq - b.seq)
  for (const s of ordered) {
    const prev = nodes[s.node]
    const status: OverlayStatus =
      s.status === 'done'
        ? 'ok'
        : s.status === 'failed'
          ? 'failed'
          : s.status === 'cancelled'
            ? 'cancelled'
            : s.status === 'pending'
              ? 'pending'
              : WAITING_TYPES.has(s.type)
                ? 'waiting'
                : 'running'
    const dur = s.startedAt === null ? 0 : Math.max(0, (s.endedAt ?? now) - s.startedAt)
    nodes[s.node] = {
      status,
      visits: 0,
      attempts: (prev?.attempts ?? 0) + 1,
      durationMs: (prev?.durationMs ?? 0) + dur,
      outcome: s.outcome,
      error: s.error,
      deadlineAt: s.deadlineAt,
    }
  }
  // A visit = the attempts of one pass (attempt 1 starts a pass).
  for (const id of Object.keys(nodes))
    nodes[id].visits = ordered.filter((s) => s.node === id && s.attempt === 1).length || 1
  const byLabel = new Map(graph.edges.map((e) => [`${e.source}|${e.label}`, e]))
  const taken: string[] = []
  for (let i = 0; i < ordered.length; i += 1) {
    const s = ordered[i]
    const following = ordered[i + 1]
    if (following && following.node === s.node && following.attempt > 1) continue
    if (s.outcome === null) continue
    const edge =
      byLabel.get(`${s.node}|${s.outcome}`) ??
      (following
        ? graph.edges.find((e) => e.source === s.node && e.target === following.node && e.label === 'default')
        : undefined)
    if (edge && (following === undefined || edge.target === following.node || edge.target === PARKED_ID))
      taken.push(edge.id)
  }
  const first = ordered[0]
  if (first) for (const e of graph.edges) if (e.kind === 'trigger' && e.target === first.node) taken.unshift(e.id)
  const lastEdge = taken.length > 0 ? graph.edges.find((e) => e.id === taken[taken.length - 1]) : undefined
  const last = ordered.at(-1)
  const terminal =
    runStatus === 'done' && last
      ? last.node
      : lastEdge?.target === PARKED_ID && runStatus === 'parked'
        ? PARKED_ID
        : null
  return { nodes, edges: taken, terminal }
}

async function agentJobTypes(trx: Trx, projectId: string): Promise<Set<string>> {
  const rows = await trx
    .selectFrom('job_types')
    .select('key')
    .where('project_id', '=', projectId)
    .where(sql<boolean>`agent is not null`)
    .execute()
  return new Set(rows.map((r) => r.key))
}

function triggerRows(trx: Trx, projectId: string, flow?: string) {
  let q = trx
    .selectFrom('triggers')
    .select(['key', 'provider', 'event', 'actions', 'filter', 'flow_key'])
    .where('project_id', '=', projectId)
    .orderBy('key')
  if (flow !== undefined) q = q.where('flow_key', '=', flow)
  return q.execute()
}

/** `GET /fluxo/esteira`: every flow of the project with its size and the triggers that start it. */
export async function esteiraFlows(ctx: TenantCtx, projectKey: string): Promise<{ flows: EsteiraFlowItem[] }> {
  const flows = await listFlows(ctx, projectKey)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const [docs, triggers] = await Promise.all([
      flows.length === 0
        ? []
        : trx
            .selectFrom('flows')
            .select(['key', 'version', 'document'])
            .where('project_id', '=', project.id)
            .where(
              'key',
              'in',
              flows.map((f) => f.key),
            )
            .execute(),
      triggerRows(trx, project.id),
    ])
    const docOf = new Map(docs.map((d) => [`${d.key}@${d.version}`, d.document as FlowDocument]))
    return {
      flows: flows.map((f) => ({
        name: f.key,
        version: String(f.version),
        source: SOURCE,
        builtin: false,
        errors: [],
        description: docOf.get(`${f.key}@${f.version}`)?.description ?? null,
        nodes: Object.keys(docOf.get(`${f.key}@${f.version}`)?.nodes ?? {}).length,
        triggers: triggers.filter((t) => t.flow_key === f.key).map((t) => t.key),
      })),
    }
  })
}

/**
 * `GET /fluxo/esteira/:flow[?run=]`: the latest version as a graph, its history, its last runs and, with `run`, that
 * run's steps lit on the graph of the version it ran (the latest's unless it ran an older one). DR201: no such flow or
 * run (a run of another flow is none of this one).
 */
export async function esteiraFlow(
  ctx: TenantCtx,
  projectKey: string,
  flow: string,
  runId: string | null,
  now: () => number = Date.now,
): Promise<EsteiraFlow> {
  if (runId !== null && !isUuid(runId)) fail('DR201', { kind: 'flow run', key: runId })
  const [base, runs, detail] = await Promise.all([
    run(ctx, async (trx) => {
      const project = await findProject(trx, projectKey)
      const versions = await trx
        .selectFrom('flows as f')
        .innerJoin('members as m', 'm.id', 'f.created_by')
        // The Esteira plan that stored the version (P5-T116) gives its action and reason; `flow set` stores none.
        .leftJoin('flow_plans as p', (j) =>
          j
            .onRef('p.project_id', '=', 'f.project_id')
            .onRef('p.flow_key', '=', 'f.key')
            .onRef('p.applied_version', '=', 'f.version'),
        )
        .select(['f.version', 'f.document', 'f.created_at', 'm.kind', 'm.name', 'p.action', 'p.reason'])
        .where('f.project_id', '=', project.id)
        .where('f.key', '=', flow)
        .where('f.deleted_at', 'is', null)
        .orderBy('f.version', 'desc')
        .limit(HISTORY + 1)
        .execute()
      if (versions.length === 0) return fail('DR201', { kind: 'flow', key: flow })
      const [agents, triggers] = await Promise.all([agentJobTypes(trx, project.id), triggerRows(trx, project.id, flow)])
      return { project, versions, agents, triggers }
    }),
    listFlowRuns(ctx, projectKey, { flow, limit: RUNS }),
    runId === null ? null : fluxoRun(ctx, projectKey, runId),
  ])
  const latest = base.versions[0]
  const doc = latest.document as FlowDocument
  const graph = flowToGraph(doc, base.triggers, base.agents)
  let shown: EsteiraFlow['run'] = null
  if (detail !== null) {
    if (detail.run.flow !== flow) fail('DR201', { kind: 'flow run', key: `${flow}/${detail.run.id}` })
    const ranVersion = Number(detail.run.flowVersion.slice(1))
    const pinned =
      ranVersion !== latest.version
        ? await run(ctx, async (trx) => {
            const row = await trx
              .selectFrom('flows')
              .select('document')
              .where('project_id', '=', base.project.id)
              .where('key', '=', flow)
              .where('version', '=', ranVersion)
              .executeTakeFirst()
            return row ? flowToGraph(row.document as FlowDocument, base.triggers, base.agents) : null
          })
        : null
    const steps: StepLike[] = detail.steps.map((s) => ({
      id: s.id,
      seq: s.seq,
      node: s.node,
      type: s.type,
      status: s.status as StepLike['status'],
      outcome: s.outcome,
      error: s.error === null ? null : s.error.slice(0, 600),
      attempt: s.attempt,
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      deadlineAt: null,
    }))
    const r = detail.run
    shown = {
      run: {
        id: r.id,
        flow: r.flow,
        flowVersion: r.flowVersion,
        status: r.status,
        node: r.node,
        outcome: r.outcome,
        error: r.error,
        createdAt: r.createdAt,
        updatedAt: r.endedAt ?? r.createdAt,
        endedAt: r.endedAt,
        subject: typeof r.input.tag === 'string' ? r.input.tag : null,
      },
      steps,
      overlay: runOverlay(pinned ?? graph, steps, r.status, now()),
      ...(pinned ? { graph: pinned } : {}),
    }
  }
  const shownVersions = base.versions.slice(0, HISTORY)
  return {
    flow: { name: flow, version: String(latest.version), source: SOURCE, builtin: false, errors: [] },
    doc,
    graph,
    history: {
      versions: shownVersions.map((v, i) => ({
        version: String(v.version),
        createdAt: at(v.created_at),
        active: i === 0,
      })),
      audit: shownVersions.map((v, i) => {
        const before = base.versions[i + 1]
        return {
          id: v.version,
          at: at(v.created_at),
          actor: v.kind === 'human' ? 'human' : `agent:${v.name}`,
          action: v.action ?? 'apply',
          fromVersion: before ? String(before.version) : null,
          toVersion: String(v.version),
          reason: v.reason,
          changes: diffDocuments(before?.document ?? null, v.document).length,
        }
      }),
    },
    runs: runs.map((r) => ({
      id: r.id,
      flow: r.flow,
      flowVersion: version(r.version),
      status: r.state,
      node: r.node,
      outcome: null,
      error: r.reason,
      createdAt: at(r.startedAt),
      updatedAt: at(r.endedAt ?? r.startedAt),
      endedAt: r.endedAt ? at(r.endedAt) : null,
      subject: r.task,
    })),
    run: shown,
  }
}
