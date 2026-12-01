import { lazy, Suspense } from 'react'
import type { Tone } from '../../lib/tones.ts'
import { Spinner } from '../primitives/Spinner.tsx'
import '@xyflow/react/dist/style.css'
import '../primitives/tone.css'
import './GraphEditor.css'

/**
 * A node of a GraphEditor. `detail` is a second muted line, `badge` a short mark in the corner (a visit count, `start`).
 * `fill` as Graph's; `dim` fades a node a run did not reach, `live` pulses one that works now, `flagged` outlines one
 * that has a problem.
 */
export type EditorNode = {
  id: string
  title: string
  detail?: string
  badge?: string
  tone?: Tone
  fill?: 'solid' | 'soft' | 'ghost'
  dim?: boolean
  live?: boolean
  flagged?: boolean
}
/** An edge with an optional label; `dashed` for a second kind of edge, `lit` for a path taken, `live` animates it. */
export type EditorEdge = {
  id: string
  from: string
  to: string
  label?: string
  dashed?: boolean
  lit?: boolean
  dim?: boolean
  live?: boolean
}
export type XY = { x: number; y: number }
export type EditorSelection = { kind: 'node' | 'edge'; id: string } | null

export type GraphEditorProps = {
  nodes: EditorNode[]
  edges: EditorEdge[]
  /** Where nodes were placed by hand; any other node is laid out automatically (dagre). */
  positions: Record<string, XY>
  /** Dragging, connecting and deleting; off, the graph only pans, zooms and selects. */
  editable: boolean
  selected: EditorSelection
  onSelect: (selection: EditorSelection) => void
  /** After a drag: where every node is now, so a later automatic layout never moves the others. */
  onMove?: (positions: Record<string, XY>) => void
  onConnect?: (from: string, to: string) => void
  /** Delete or Backspace on the selection (editable only). */
  onDelete?: (selection: NonNullable<EditorSelection>) => void
  /** The graph is framed again when this changes (another document, mode or run), not on every edit. */
  fitKey: string
  /** Top to bottom instead of left to right (narrow screens). */
  vertical?: boolean
  label: string
}

// React Flow and dagre load on first use, as for Graph (P5 design §3 call 1 and 13; esbuild splitting in build.ts).
const GraphEditorCanvas = lazy(() => import('./GraphEditorCanvas.tsx'))

/** A directed graph to build and to watch: select, drag, connect and delete when editable (cx-env canvas App.tsx). */
export function GraphEditor(props: GraphEditorProps) {
  return (
    <section className="dr-graph-editor" aria-label={props.label}>
      <Suspense fallback={<Spinner label="Loading the graph..." showLabel />}>
        <GraphEditorCanvas {...props} />
      </Suspense>
    </section>
  )
}
