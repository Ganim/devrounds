import dagre from '@dagrejs/dagre'
import type { FlowGraph, XY } from './graph.ts'

/** Card size the layout reserves (EsteiraNode draws at this width; the height is the tallest card). */
export const NODE_W = 236
export const NODE_H = 96

export type Direction = 'LR' | 'TB'

/**
 * Positions for every node: the stored ones win; the rest come from dagre's layered layout (edges of the run's
 * routing order, crossings minimised). cx-env src/ui/canvas/layout.ts; a DevRounds document stores none, so dagre
 * places them all.
 */
export function autoLayout(graph: FlowGraph, dir: Direction): Record<string, XY> {
  const stored: Record<string, XY> = {}
  for (const n of graph.nodes) if (n.position) stored[n.id] = n.position
  if (graph.nodes.every((n) => n.position)) return stored
  const g = new dagre.graphlib.Graph({ multigraph: true })
  g.setGraph({
    rankdir: dir,
    nodesep: dir === 'LR' ? 36 : 28,
    ranksep: dir === 'LR' ? 80 : 60,
    marginx: 20,
    marginy: 20,
  })
  g.setDefaultEdgeLabel(() => ({}))
  for (const n of graph.nodes) g.setNode(n.id, { width: NODE_W, height: NODE_H })
  for (const e of graph.edges) if (g.hasNode(e.source) && g.hasNode(e.target)) g.setEdge(e.source, e.target, {}, e.id)
  dagre.layout(g)
  const out: Record<string, XY> = {}
  for (const n of graph.nodes) {
    const p = g.node(n.id) as { x: number; y: number } | undefined
    out[n.id] =
      stored[n.id] ?? (p ? { x: Math.round(p.x - NODE_W / 2), y: Math.round(p.y - NODE_H / 2) } : { x: 0, y: 0 })
  }
  return out
}
