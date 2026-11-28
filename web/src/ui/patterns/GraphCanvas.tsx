import dagre from '@dagrejs/dagre'
import { Background, type Edge, MarkerType, type Node, Position, ReactFlow } from '@xyflow/react'
import { useMemo } from 'react'
import { cx } from '../cx.ts'
import type { GraphEdge, GraphNode } from './Graph.tsx'

// Loaded lazily by Graph.tsx; React Flow's own stylesheet is imported there, so it lands in the entry's CSS.

const SIZE = { width: 170, height: 46 }

function layout(graphNodes: GraphNode[], graphEdges: GraphEdge[]): { nodes: Node[]; edges: Edge[] } {
  const graph = new dagre.graphlib.Graph()
  graph.setGraph({ rankdir: 'LR', nodesep: 24, ranksep: 70 })
  graph.setDefaultEdgeLabel(() => ({}))
  // dagre writes x/y into the label it is given, so each node needs its own copy of the size.
  for (const n of graphNodes) graph.setNode(n.id, { ...SIZE })
  for (const e of graphEdges) graph.setEdge(e.from, e.to)
  dagre.layout(graph)
  const nodes: Node[] = graphNodes.map((n) => {
    const at = graph.node(n.id)
    return {
      id: n.id,
      position: { x: at.x - SIZE.width / 2, y: at.y - SIZE.height / 2 },
      data: { label: n.label },
      width: SIZE.width,
      height: SIZE.height,
      className: cx('dr-graph__node', `dr-graph__node--${n.fill ?? 'soft'}`, `dr-tone-${n.tone ?? 'neutral'}`),
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
      draggable: false,
    }
  })
  const edges: Edge[] = graphEdges.map((e) => ({
    id: `${e.from}->${e.to}`,
    source: e.from,
    target: e.to,
    markerEnd: { type: MarkerType.ArrowClosed },
  }))
  return { nodes, edges }
}

export default function GraphCanvas({ nodes, edges }: { nodes: GraphNode[]; edges: GraphEdge[] }) {
  const laid = useMemo(() => layout(nodes, edges), [nodes, edges])
  return (
    <ReactFlow
      nodes={laid.nodes}
      edges={laid.edges}
      fitView
      nodesConnectable={false}
      proOptions={{ hideAttribution: true }}
    >
      <Background />
    </ReactFlow>
  )
}
