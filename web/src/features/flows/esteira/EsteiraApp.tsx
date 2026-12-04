import {
  Background,
  BackgroundVariant,
  Controls,
  type Edge,
  type EdgeMouseHandler,
  MarkerType,
  MiniMap,
  type NodeMouseHandler,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useReactFlow,
} from '@xyflow/react'
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react'
import { useEsteiraFlow, useEsteiraFlows } from '../../../data/resources.ts'
import { ago, duration, RUN_STATUS, runRef, SOURCE_LABEL } from './format.ts'
import type { FlowGraph, GraphEdge, RunOverlay } from './graph.ts'
import { EdgePanel, FlowPanel, NodePanel, RunList, StepPanel } from './Inspector.tsx'
import { autoLayout } from './layout.ts'
import { type EsteiraNode, nodeTypes } from './nodes.tsx'

// The Esteira canvas (P5-T115): cx-env src/ui/canvas/App.tsx @7d69dd2, loaded lazily by Esteira.tsx. The reads are
// the data layer's polled resources (cx-env reads once and every 5 s while a run is live). Editing, the palette, the
// plan and apply are P5-T116: until then `editable` stays false and the build mode draws the flow as it is, with the
// runs on the side, as cx-env's own non-editable branch does.

export type EsteiraProps = { flow: string | null; run: string | null }

type Mode = 'build' | 'observe'
type Selection = { kind: 'node'; id: string } | { kind: 'edge'; id: string } | null

const MINIMAP_COLOR: Record<string, string> = {
  trigger: '#22D3EE',
  agent: '#A5B4FC',
  shell: '#8FB4FF',
  logic: '#C4C9E8',
  gate: '#FFB547',
  wait: '#C3B1FD',
  action: '#7EE0A1',
  queue: '#7FD4F5',
  end: '#34E3A4',
  park: '#FF6B81',
}

// xyflow 12 (cx-env) reads a numeric fitView padding as a share of the viewport, (v - v / (1 + p)) / 2 per side;
// xyflow 13 reads it as pixels, so the same share goes as a percentage.
const cxPadding = (p: number) => `${(1 - 1 / (1 + p)) * 50}%` as const

const go = (hash: string) => {
  location.hash = hash
}

function useWide(): boolean {
  const q = '(min-width: 900px)'
  const [wide, setWide] = useState(() => window.matchMedia(q).matches)
  useEffect(() => {
    const m = window.matchMedia(q)
    const on = () => setWide(m.matches)
    m.addEventListener('change', on)
    return () => m.removeEventListener('change', on)
  }, [])
  return wide
}

export default function EsteiraApp(props: EsteiraProps) {
  return (
    <ReactFlowProvider>
      <EsteiraInner {...props} />
    </ReactFlowProvider>
  )
}

function EsteiraInner({ flow, run }: EsteiraProps) {
  const wide = useWide()
  const rf = useReactFlow<EsteiraNode, Edge>()
  const list = useEsteiraFlows()
  const read = useEsteiraFlow(flow ?? '', run)
  const flows = list.data?.flows ?? null
  const view = read.data ?? null
  const loadErr = read.error?.message ?? list.error?.message ?? null
  const [mode, setMode] = useState<Mode>(run ? 'observe' : 'build')
  const [selected, setSelected] = useState<Selection>(null)
  const [sheet, setSheet] = useState<'none' | 'inspector'>('none')
  const editable = false

  useEffect(() => {
    if (flow === null && flows && flows.length > 0)
      go(`#fluxo/esteira/${(flows.find((f) => f.name === 'task-to-pr') ?? flows[0]).name}`)
  }, [flow, flows])
  // Another flow starts with nothing selected (set while rendering, React's way to reset state on a prop); a run
  // picked switches to observing it.
  const [selectedFor, setSelectedFor] = useState(flow)
  if (selectedFor !== flow) {
    setSelectedFor(flow)
    setSelected(null)
  }
  useEffect(() => {
    if (run !== null) setMode('observe')
  }, [run])

  /* ---------- What is drawn ---------- */
  const graph: FlowGraph | null = view?.graph ?? null
  const shown: FlowGraph | null = mode === 'observe' && view?.run?.graph ? view.run.graph : graph
  const overlay: RunOverlay | null = mode === 'observe' && view?.run ? view.run.overlay : null
  const vertical = !wide
  const positions = useMemo(() => (shown ? autoLayout(shown, vertical ? 'TB' : 'LR') : {}), [shown, vertical])

  const derivedNodes: EsteiraNode[] = useMemo(() => {
    if (!shown) return []
    return shown.nodes.map((n) => ({
      id: n.id,
      type: 'esteira' as const,
      position: positions[n.id] ?? { x: 0, y: 0 },
      selected: selected?.kind === 'node' && selected.id === n.id,
      draggable: editable,
      data: {
        node: n,
        overlay: overlay?.nodes[n.id] ?? null,
        vertical,
        editable,
        dim:
          overlay !== null &&
          !overlay.nodes[n.id] &&
          overlay.terminal !== n.id &&
          !overlay.edges.some((e) => e.startsWith(`${n.id}->`) || e.startsWith(`${n.id}:`)),
        lit: overlay?.terminal === n.id,
      },
    }))
  }, [shown, positions, overlay, selected, vertical])
  const [nodes, setNodes, onNodesChange] = useNodesState<EsteiraNode>(derivedNodes)
  useEffect(() => setNodes(derivedNodes), [derivedNodes, setNodes])

  const runStatus = view?.run?.run.status
  const edges: Edge[] = useMemo(() => {
    if (!shown) return []
    const taken = new Set(overlay?.edges ?? [])
    return shown.edges.map((e: GraphEdge) => {
      const on = taken.has(e.id)
      const cls = [
        `e-${e.kind}`,
        on ? 'taken' : '',
        overlay && !on ? 'dim' : '',
        selected?.kind === 'edge' && selected.id === e.id ? 'sel' : '',
      ]
        .filter(Boolean)
        .join(' ')
      return {
        id: e.id,
        source: e.source,
        target: e.target,
        label: e.label || undefined,
        type: 'smoothstep',
        className: cls,
        animated: on && runStatus === 'running',
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
        selectable: e.kind === 'next',
        deletable: false,
        labelBgPadding: [6, 3] as [number, number],
        labelBgBorderRadius: 6,
        data: { kind: e.kind, outcome: e.label },
      }
    })
  }, [shown, overlay, selected, runStatus])

  // Fit when another flow, mode or run is drawn (not on every read).
  const fitKey = `${flow}:${mode}:${run}:${shown ? 'y' : 'n'}:${vertical}`
  const fitted = useRef<string | null>(null)
  useEffect(() => {
    if (!shown || fitted.current === fitKey) return
    // A run frames the part of the graph it walked (plus its trigger); a whole flow is framed but never below a readable
    // zoom (a wide flow is centred and panned/minimapped rather than shrunk to unreadable cards).
    const walked = overlay
      ? [
          ...Object.keys(overlay.nodes),
          ...(overlay.terminal ? [overlay.terminal] : []),
          ...shown.nodes.filter((n) => n.family === 'trigger').map((n) => n.id),
        ]
      : []
    const t = setTimeout(() => {
      fitted.current = fitKey
      void rf.fitView(
        walked.length > 1
          ? { nodes: walked.map((id) => ({ id })), padding: cxPadding(0.2), maxZoom: 1.1, duration: 0 }
          : { padding: cxPadding(0.12), minZoom: vertical ? 0.4 : 0.5, maxZoom: 1.1, duration: 0 },
      )
    }, 30)
    return () => clearTimeout(t)
  }, [fitKey, shown, overlay, vertical, rf])

  const onNodeClick: NodeMouseHandler<EsteiraNode> = (_, node) => {
    setSelected({ kind: 'node', id: node.id })
    if (!wide) setSheet('inspector')
  }
  const onEdgeClick: EdgeMouseHandler = (_, edge) => {
    if ((edge.data as { kind?: string } | undefined)?.kind !== 'next') return
    setSelected({ kind: 'edge', id: edge.id })
    if (!wide) setSheet('inspector')
  }

  /* ---------- Panels ---------- */
  const name = flow ?? ''
  const selNode = selected?.kind === 'node' ? (shown?.nodes.find((n) => n.id === selected.id) ?? null) : null
  const selEdge = selected?.kind === 'edge' ? (shown?.edges.find((e) => e.id === selected.id) ?? null) : null
  let panel: ReactElement | null = null
  if (mode === 'observe' && selNode) {
    panel = (
      <StepPanel
        node={selNode}
        overlay={overlay?.nodes[selNode.id] ?? null}
        steps={(view?.run?.steps ?? []).filter((s) => s.node === selNode.id)}
      />
    )
  } else if (selNode && shown) {
    panel = <NodePanel key={selNode.id} graph={shown} node={selNode} />
  } else if (selEdge) {
    panel = <EdgePanel source={selEdge.source} label={selEdge.label} target={selEdge.target} />
  } else if (mode === 'observe' && view?.run) {
    const r = view.run.run
    const [label, cls] = RUN_STATUS[r.status] ?? [r.status, 'cancelled']
    const total = Object.values(view.run.overlay.nodes).reduce((s, n) => s + n.durationMs, 0)
    panel = (
      <div className="est-panel">
        <section className="est-sec">
          <h3 className="est-sh">
            <span>Execução {runRef(r.id)}</span>
            <span className={`est-chip st-${cls}`}>
              <i />
              {label}
            </span>
          </h3>
          <dl className="est-kv">
            {r.subject && (
              <>
                <dt>Assunto</dt>
                <dd className="mono">{r.subject}</dd>
              </>
            )}
            <dt>Começou</dt>
            <dd>{ago(r.createdAt)}</dd>
            <dt>Terminou</dt>
            <dd>{r.endedAt ? ago(r.endedAt) : '–'}</dd>
            <dt>Passo atual</dt>
            <dd className="mono">{r.node ?? '–'}</dd>
            <dt>Tempo nos passos</dt>
            <dd>{duration(total)}</dd>
            <dt>Versão</dt>
            <dd className="mono">
              {r.flowVersion}
              {view.run.graph ? ' (anterior à em vigor)' : ''}
            </dd>
          </dl>
          {r.error && <p className="est-warn">{r.error}</p>}
          <a className="est-btn" href={`#fluxo/execucoes/${r.id}`}>
            Abrir a execução
          </a>
          <p className="est-hint">Toque num passo para ver tentativas, tempo e erro.</p>
        </section>
      </div>
    )
  } else if (graph && mode === 'build') {
    panel = <FlowPanel view={view} graph={graph} />
  }

  /* ---------- Render ---------- */
  const current = flows?.find((f) => f.name === flow) ?? null
  const header = (
    <header className="est-top">
      <div className="est-crumb">
        <span className="est-logo">cx</span>
        <span className="est-ov">Esteira</span>
        <select
          className="est-inp est-flowpick"
          aria-label="Fluxo"
          value={flow ?? ''}
          onChange={(e) => go(`#fluxo/esteira/${e.target.value}`)}
        >
          {flow && !current && <option value={flow}>{flow}</option>}
          {(flows ?? []).map((f) => (
            <option key={f.name} value={f.name}>
              {f.name}
              {f.builtin ? ' · embutido' : ''}
            </option>
          ))}
        </select>
        {view && (
          <span className="est-badge mono" title="versão em vigor">
            v {view.flow.version}
          </span>
        )}
        {view && <span className="est-badge">{SOURCE_LABEL[view.flow.source] ?? view.flow.source}</span>}
      </div>
      <nav className="est-tog" aria-label="Modo">
        <button
          type="button"
          className={mode === 'build' ? 'on' : ''}
          onClick={() => {
            setMode('build')
            setSelected(null)
            if (run) go(`#fluxo/esteira/${name}`)
          }}
        >
          Construir
        </button>
        <button
          type="button"
          className={mode === 'observe' ? 'on' : ''}
          onClick={() => {
            setMode('observe')
            setSelected(null)
            const latest = view?.runs[0]
            if (!run && latest) go(`#fluxo/esteira/${name}/${latest.id}`)
          }}
        >
          Observar
        </button>
      </nav>
    </header>
  )

  const runsList = view ? (
    <RunList runs={view.runs} current={run} onPick={(id) => go(`#fluxo/esteira/${name}/${id}`)} />
  ) : null

  const canvas = (
    <div className="est-cv">
      {!shown && (
        <div className="est-empty">
          {loadErr ? `sem leitura agora: ${loadErr}` : flows && flows.length === 0 ? 'Nenhum fluxo.' : 'lendo…'}
        </div>
      )}
      {shown && (
        <ReactFlow<EsteiraNode, Edge>
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onNodeClick={onNodeClick}
          onEdgeClick={onEdgeClick}
          onPaneClick={() => {
            setSelected(null)
            if (!wide && sheet === 'inspector') setSheet('none')
          }}
          deleteKeyCode={null}
          nodesConnectable={editable}
          nodesDraggable={editable}
          elementsSelectable
          minZoom={0.2}
          maxZoom={2}
          fitView
          proOptions={{ hideAttribution: true }}
          // cx-env (xyflow 12) passes colorMode="dark"; xyflow 13 names it forceColorMode.
          forceColorMode="dark"
        >
          <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="rgba(255,255,255,.09)" />
          <Controls showInteractive={false} position="bottom-left" />
          {wide && (
            <MiniMap
              pannable
              zoomable
              nodeColor={(n) => MINIMAP_COLOR[(n.data as { node: { family: string } }).node.family] ?? '#888'}
              maskColor="rgba(11,12,20,.7)"
            />
          )}
        </ReactFlow>
      )}
    </div>
  )

  return (
    <div className={`est-app${wide ? ' wide' : ' narrow'}`}>
      {header}
      {!wide && mode === 'observe' && view && <div className="est-runstrip">{runsList}</div>}
      <div className="est-shell">
        {wide && (
          <aside className="est-side">
            <div className="est-grp">Execuções recentes</div>
            {runsList}
          </aside>
        )}
        {canvas}
        {wide && <aside className="est-insp">{panel}</aside>}
      </div>
      {!wide && sheet !== 'none' && (
        <>
          {/* cx-env's backdrop is a div; a button here (out of the tab order, as V2Shell's) keeps the click a control. */}
          <button
            type="button"
            className="est-sheet-back"
            aria-label="Fechar"
            tabIndex={-1}
            onClick={() => setSheet('none')}
          />
          <div className="est-sheet" role="dialog" aria-label="Detalhes">
            <div className="est-handle" />
            <button type="button" className="est-sheet-x" aria-label="Fechar" onClick={() => setSheet('none')}>
              ×
            </button>
            <div className="est-sheet-body">{panel}</div>
          </div>
        </>
      )}
    </div>
  )
}
