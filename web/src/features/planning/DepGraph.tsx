import { useId } from 'react'
import type { TaskView } from '../../data/contract.ts'
import { cssVar } from '../../ui/v2/css-var.ts'
import { STATE_COLOR, TASK_STATE } from './plan-kit.tsx'

// The dependency graph of the Plano modals (P5-T121, P5 IA spec "dependencies (a small graph)"): blockers on the left,
// what they hold on the right. Laid out here in layered columns instead of the old React Flow + dagre canvas (P5-T59
// removed its page): a modal shows a handful of nodes, and plain HTML nodes take the V2 chip, dot and glass classes,
// so light and dark come from v2.css like the rest of the modal.

const NODE_W = 184
const NODE_H = 50
const COL_GAP = 44
const ROW_GAP = 10

export type DepNode = {
  key: string
  // null: a blocker from another phase (or a key the plan no longer has), drawn as a dashed ghost.
  task: TaskView | null
  self?: boolean
}
export type DepEdge = { from: string; to: string }

type Placed = DepNode & { col: number; row: number }

/**
 * Each node's column is its longest chain of blockers inside the graph (so every edge points right); rows inside a
 * column follow the mean row of their blockers, which keeps most edges flat. A cycle (the server refuses one, but an
 * old plan may hold it) stops at the nodes already on the path.
 */
function layout(nodes: DepNode[], edges: DepEdge[]): Placed[] {
  const blockers = new Map<string, string[]>()
  for (const e of edges) blockers.set(e.to, [...(blockers.get(e.to) ?? []), e.from])
  const col = new Map<string, number>()
  const depth = (key: string, path: Set<string>): number => {
    const known = col.get(key)
    if (known !== undefined) return known
    path.add(key)
    const ins = (blockers.get(key) ?? []).filter((b) => !path.has(b))
    const d = ins.length === 0 ? 0 : 1 + Math.max(...ins.map((b) => depth(b, path)))
    path.delete(key)
    col.set(key, d)
    return d
  }
  for (const n of nodes) depth(n.key, new Set())
  const columns = new Map<number, DepNode[]>()
  for (const n of nodes) {
    const c = col.get(n.key) ?? 0
    columns.set(c, [...(columns.get(c) ?? []), n])
  }
  const row = new Map<string, number>()
  const placed: Placed[] = []
  for (const c of [...columns.keys()].sort((a, b) => a - b)) {
    const mean = (n: DepNode) => {
      const rows = (blockers.get(n.key) ?? []).map((b) => row.get(b)).filter((r) => r !== undefined)
      return rows.length === 0 ? Number.POSITIVE_INFINITY : rows.reduce((s, r) => s + r, 0) / rows.length
    }
    const list = (columns.get(c) ?? []).sort((a, b) => mean(a) - mean(b) || a.key.localeCompare(b.key))
    list.forEach((n, i) => {
      row.set(n.key, i)
      placed.push({ ...n, col: c, row: i })
    })
  }
  return placed
}

const open = (t: TaskView | null) => t !== null && t.state !== 'done' && t.state !== 'cancelled'

/** The graph, or nothing when no edge is left to draw. Each node opens its task's modal. */
export function DepGraph({ nodes, edges, label }: { nodes: DepNode[]; edges: DepEdge[]; label: string }) {
  const marker = useId()
  if (edges.length === 0) return null
  const placed = layout(nodes, edges)
  const at = new Map(placed.map((p) => [p.key, p]))
  const cols = Math.max(...placed.map((p) => p.col)) + 1
  const rows = Math.max(...placed.map((p) => p.row)) + 1
  const width = cols * NODE_W + (cols - 1) * COL_GAP
  const height = rows * NODE_H + (rows - 1) * ROW_GAP
  const x = (p: Placed) => p.col * (NODE_W + COL_GAP)
  const y = (p: Placed) => p.row * (NODE_H + ROW_GAP)
  return (
    <figure className="pl-graph scroll" aria-label={label}>
      <div className="pl-g-canvas" style={{ width, height }}>
        <svg className="pl-g-edges" width={width} height={height} aria-hidden="true">
          <defs>
            <marker id={marker} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
              <path d="M0 0 L8 4 L0 8 z" />
            </marker>
          </defs>
          {edges.map((e) => {
            const a = at.get(e.from)
            const b = at.get(e.to)
            if (!a || !b) return null
            const x1 = x(a) + NODE_W
            const y1 = y(a) + NODE_H / 2
            const x2 = x(b) - 2
            const y2 = y(b) + NODE_H / 2
            const bend = Math.max(18, (x2 - x1) / 2)
            // An edge from a blocker still open is what holds the work; a finished one fades.
            return (
              <path
                key={`${e.from}>${e.to}`}
                className={open(a.task) || a.task === null ? 'hold' : ''}
                d={`M${x1} ${y1} C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`}
                markerEnd={`url(#${CSS.escape(marker)})`}
              />
            )
          })}
        </svg>
        {placed.map((p) => (
          <a
            key={p.key}
            className={`pl-gn${p.task ? '' : ' ghost'}${p.self ? ' self' : ''}`}
            href={`#plano/quadro/${encodeURIComponent(p.key)}`}
            title={p.task ? `${p.key} · ${p.task.title} · ${TASK_STATE[p.task.state]}` : `${p.key} · outra fase`}
            style={{ left: x(p), top: y(p), width: NODE_W, height: NODE_H }}
            ref={cssVar('--kc', p.task ? STATE_COLOR[p.task.state] : 'var(--v2-hair)')}
          >
            <span className="pl-gn-top">
              <i className="kb-dot" />
              <span className="mono">{p.key}</span>
              <span className="pl-gn-st">{p.task ? TASK_STATE[p.task.state] : 'outra fase'}</span>
            </span>
            <span className="pl-gn-title">{p.task?.title ?? 'Fora desta fase'}</span>
          </a>
        ))}
      </div>
    </figure>
  )
}

/** A task's graph: its direct blockers, itself, and the tasks it holds. */
export function taskGraph(task: TaskView, byKey: Map<string, TaskView>, holds: TaskView[]) {
  const nodes: DepNode[] = [
    ...task.blockedBy.map((k) => ({ key: k, task: byKey.get(k) ?? null })),
    { key: task.key, task, self: true },
    ...holds.map((t) => ({ key: t.key, task: t })),
  ]
  const edges: DepEdge[] = [
    ...task.blockedBy.map((k) => ({ from: k, to: task.key })),
    ...holds.map((t) => ({ from: task.key, to: t.key })),
  ]
  return { nodes, edges }
}

/**
 * A phase's graph: the shown tasks that wait on or hold another, edges blocker -> blocked. A blocker outside the
 * phase is a ghost; one inside it that the list hides (done, folded) still draws, so the edge has its source.
 */
export function phaseGraph(shown: TaskView[], phaseTasks: TaskView[]) {
  const inPhase = new Map(phaseTasks.map((t) => [t.key, t]))
  const edges: DepEdge[] = shown.flatMap((t) => t.blockedBy.map((b) => ({ from: b, to: t.key })))
  // Only tasks on an edge: a phase of a hundred tasks would bury its few dependencies among loose nodes.
  const keys = new Set(edges.flatMap((e) => [e.from, e.to]))
  const nodes: DepNode[] = [...keys].map((k) => ({ key: k, task: inPhase.get(k) ?? null }))
  return { nodes, edges }
}
