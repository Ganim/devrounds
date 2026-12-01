import dagre from '@dagrejs/dagre'
import {
  Background,
  type Edge,
  Handle,
  MarkerType,
  type Node,
  NodeChangeset,
  type NodeProps,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useNodesInitialized,
  useNodesState,
  useReactFlow,
} from '@xyflow/react'
import { type KeyboardEvent, useEffect, useMemo, useRef } from 'react'
import { cx } from '../cx.ts'
import type { EditorNode, GraphEditorProps, XY } from './GraphEditor.tsx'

// Loaded lazily by GraphEditor.tsx, which imports the styles (a lazy chunk's CSS would never load, build.ts).

const SIZE = { width: 180, height: 54 }

type CanvasNode = Node<{ node: EditorNode; vertical: boolean }, 'editor'>

function NodeView({ data, selected }: NodeProps<CanvasNode>) {
  const { node, vertical } = data
  return (
    <div
      className={cx(
        'dr-graph-editor__node',
        `dr-graph-editor__node--${node.fill ?? 'soft'}`,
        `dr-tone-${node.tone ?? 'neutral'}`,
        node.dim && 'is-dim',
        node.live && 'is-live',
        node.flagged && 'is-flagged',
        selected && 'is-selected',
      )}
    >
      <Handle type="target" position={vertical ? Position.Top : Position.Left} />
      <span className="dr-graph-editor__title">{node.title}</span>
      {node.detail ? <span className="dr-graph-editor__detail">{node.detail}</span> : null}
      {node.badge ? <span className="dr-graph-editor__badge">{node.badge}</span> : null}
      <Handle type="source" position={vertical ? Position.Bottom : Position.Right} />
    </div>
  )
}

const NODE_TYPES = { editor: NodeView }

// dagre for the nodes nobody placed; a placed node keeps its position.
function placed(
  nodes: EditorNode[],
  edges: GraphEditorProps['edges'],
  positions: Record<string, XY>,
  vertical: boolean,
): Record<string, XY> {
  const graph = new dagre.graphlib.Graph({ multigraph: true })
  graph.setGraph({ rankdir: vertical ? 'TB' : 'LR', nodesep: 36, ranksep: 90 })
  graph.setDefaultEdgeLabel(() => ({}))
  for (const n of nodes) graph.setNode(n.id, { ...SIZE })
  for (const e of edges) if (e.from !== e.to) graph.setEdge(e.from, e.to, {}, e.id)
  dagre.layout(graph)
  const at: Record<string, XY> = {}
  for (const n of nodes) {
    const auto = graph.node(n.id)
    at[n.id] = positions[n.id] ?? { x: auto.x - SIZE.width / 2, y: auto.y - SIZE.height / 2 }
  }
  return at
}

function Canvas({
  nodes,
  edges,
  positions,
  editable,
  selected,
  onSelect,
  onMove,
  onConnect,
  onDelete,
  fitKey,
  vertical = false,
}: GraphEditorProps) {
  const flow = useReactFlow<CanvasNode>()
  const at = useMemo(() => placed(nodes, edges, positions, vertical), [nodes, edges, positions, vertical])
  const derived: CanvasNode[] = useMemo(
    () =>
      nodes.map((n) => ({
        id: n.id,
        type: 'editor' as const,
        position: at[n.id],
        data: { node: n, vertical },
        width: SIZE.width,
        height: SIZE.height,
        selected: selected?.kind === 'node' && selected.id === n.id,
        draggable: editable,
        connectable: editable,
      })),
    [nodes, at, selected, editable, vertical],
  )
  // The canvas moves a dragged node itself; the parent hears of it once the drag stops.
  const [shown, setShown, onNodesChange] = useNodesState<CanvasNode>(derived)
  useEffect(() => setShown(derived), [derived, setShown])
  const shownEdges: Edge[] = useMemo(
    () =>
      edges.map((e) => ({
        id: e.id,
        source: e.from,
        target: e.to,
        label: e.label,
        type: 'smoothstep',
        animated: e.live,
        selected: selected?.kind === 'edge' && selected.id === e.id,
        className: cx(e.dashed && 'is-dashed', e.lit && 'is-lit', e.dim && 'is-dim'),
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
        labelBgPadding: [6, 3] as [number, number],
        labelBgBorderRadius: 6,
      })),
    [edges, selected],
  )
  // Framed once per fitKey, so an edit never jumps the view.
  const framed = useRef<string | null>(null)
  // Fitting before the nodes are measured frames nothing and leaves the graph cut at the edges.
  const measured = useNodesInitialized()
  useEffect(() => {
    if (!measured || framed.current === fitKey) return
    framed.current = fitKey
    void flow.fitView({ padding: '10%', maxZoom: 1.1, duration: 0 })
  }, [fitKey, flow, measured])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!editable || !selected || !onDelete) return
    if (event.key !== 'Delete' && event.key !== 'Backspace') return
    if ((event.target as HTMLElement).closest('input, textarea, select, [contenteditable]')) return
    event.preventDefault()
    onDelete(selected)
  }
  return (
    // Delete or Backspace on a focused node or edge removes the selection; typing in a field never does.
    <div className="dr-graph-editor__frame" onKeyDown={onKeyDown} role="application" tabIndex={-1}>
      <ReactFlow
        nodes={shown}
        edges={shownEdges}
        nodeTypes={NODE_TYPES}
        onNodesChange={(changes) =>
          // Selection is the page's (`selected`), and nodes are only removed by editing the document.
          onNodesChange(
            new NodeChangeset(changes.toArray().filter((c) => c.type === 'position' || c.type === 'dimensions')),
          )
        }
        onNodeDragStop={() => {
          if (!onMove) return
          // Every node's position, read after the drag: pinning all keeps a later automatic layout from moving them.
          onMove(Object.fromEntries(flow.getNodes().map((n) => [n.id, n.position])))
        }}
        onNodeClick={(_, node) => onSelect({ kind: 'node', id: node.id })}
        onEdgeClick={(_, edge) => onSelect({ kind: 'edge', id: edge.id })}
        onPaneClick={() => onSelect(null)}
        onConnect={(c) => {
          if (editable && onConnect && c.source && c.target) onConnect(c.source, c.target)
        }}
        nodesConnectable={editable}
        nodesDraggable={editable}
        deleteKeyCode={null}
        minZoom={0.2}
        proOptions={{ hideAttribution: true }}
      >
        <Background />
      </ReactFlow>
    </div>
  )
}

export default function GraphEditorCanvas(props: GraphEditorProps) {
  return (
    <ReactFlowProvider>
      <Canvas {...props} />
    </ReactFlowProvider>
  )
}
