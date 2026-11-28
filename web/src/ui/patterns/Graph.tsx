import { lazy, Suspense } from 'react'
import type { Tone } from '../../lib/tones.ts'
import { Spinner } from '../primitives/Spinner.tsx'
import '@xyflow/react/dist/style.css'
import '../primitives/tone.css'
import './Graph.css'

/**
 * A node of a Graph. `fill`: `solid` paints the node in its tone (work that moved), `soft` tints it (work not started,
 * cancelled), `ghost` is a dashed outline for a node that belongs elsewhere (a blocker from another phase).
 */
export type GraphNode = { id: string; label: string; tone?: Tone; fill?: 'solid' | 'soft' | 'ghost' }
export type GraphEdge = { from: string; to: string }

// React Flow and dagre are most of the bundle and only the phase page draws a graph, so they load on first use
// (P5 design §3 call 1 and 13; esbuild splitting in web/build.ts).
const GraphCanvas = lazy(() => import('./GraphCanvas.tsx'))

/** A directed graph laid out left to right (dagre), read-only: pan and zoom, no dragging or connecting. */
export function Graph({ nodes, edges, label }: { nodes: GraphNode[]; edges: GraphEdge[]; label: string }) {
  return (
    <div className="dr-graph" role="img" aria-label={label}>
      <Suspense fallback={<Spinner label="Loading the graph..." showLabel />}>
        <GraphCanvas nodes={nodes} edges={edges} />
      </Suspense>
    </div>
  )
}
