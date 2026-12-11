import {
  Background,
  BackgroundVariant,
  type Connection,
  Controls,
  type Edge,
  type EdgeMouseHandler,
  MarkerType,
  MiniMap,
  type NodeMouseHandler,
  type OnNodeDrag,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useReactFlow,
} from '@xyflow/react'
import { type DragEvent, type ReactElement, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import type { EsteiraPlanJson } from '../../../data/contract.ts'
import { useEsteiraWrites } from '../../../data/flows.ts'
import { ApiError } from '../../../data/http.ts'
import { useEsteiraFlow, useEsteiraFlows, useFlowCatalog } from '../../../data/resources.ts'
import { useToast } from '../../../ui/index.ts'
import { catalogOr, type Doc, type Kind, newDoc } from '../flows.ts'
import {
  addKind,
  changeKind,
  connect,
  disconnect,
  docToGraph,
  graphToDoc,
  removeNode,
  renameChecked,
  setMeta,
  setStart,
  updateNode,
} from './edit.ts'
import { ago, duration, RUN_STATUS, runRef, SOURCE_LABEL } from './format.ts'
import {
  type FlowGraph,
  type GraphEdge,
  isSynthetic,
  PARKED_ID,
  type RunOverlay,
  TYPE_LABEL,
  type XY,
} from './graph.ts'
import { EdgePanel, FlowPanel, NodePanel, PlanPanel, RunList, StepPanel } from './Inspector.tsx'
import { autoLayout } from './layout.ts'
import { type EsteiraNode, FamilyIcon, nodeTypes } from './nodes.tsx'

// The Esteira canvas (P5-T115 reading, P5-T116 editing): cx-env src/ui/canvas/App.tsx @7d69dd2, loaded lazily by
// Esteira.tsx. The reads are the data layer's polled resources (cx-env reads once and every 5 s while a run is live).
// Build mode edits the flow's DevRounds document (edit.ts) and stores it the way cx-env does: Validar stores a plan
// (its diff, errors and risks, valid 30 min), Aplicar applies that plan by id after a confirm, and a version is rolled
// back as a plan of its own (control-plane src/flows/esteira-plans.ts). A document has no layout, so dragged positions
// live on this canvas only.

export type EsteiraProps = { flow: string | null; run: string | null }

type Mode = 'build' | 'observe'
type Selection = { kind: 'node'; id: string } | { kind: 'edge'; id: string } | null
type PaletteItem = { kind: Kind; agent?: boolean; type: string; family: string; hint: string }

// cx-env's palette, item for item (F-0066): each type is a DevRounds kind (control-plane src/flows/document.ts); a job
// of an agent job type is cx-env's agent, any other job its shell. The DevRounds kinds cx-env has no node for (join,
// race, cleanup, pull_request, measure, revert, patrol, finish) are reached by the inspector's Tipo.
const PALETTE: { group: string; items: PaletteItem[] }[] = [
  {
    group: 'Agentes',
    items: [
      { kind: 'job', agent: true, type: 'agent', family: 'agent', hint: 'Claude / classificação' },
      { kind: 'job', agent: false, type: 'shell', family: 'shell', hint: 'script' },
      { kind: 'code', type: 'code', family: 'shell', hint: 'TypeScript em contêiner' },
    ],
  },
  {
    group: 'Lógica',
    items: [
      { kind: 'branch', type: 'branch', family: 'logic', hint: 'se / senão' },
      { kind: 'wait', type: 'wait', family: 'wait', hint: '+ prazo' },
      { kind: 'map', type: 'map', family: 'wait', hint: 'subfluxo × itens' },
    ],
  },
  { group: 'Pessoas', items: [{ kind: 'approval', type: 'approval', family: 'gate', hint: 'aprovar / recusar' }] },
  {
    group: 'Ações',
    items: [
      { kind: 'action', type: 'action', family: 'action', hint: 'Linear, aviso' },
      { kind: 'enqueue', type: 'enqueue', family: 'queue', hint: 'fila' },
      { kind: 'park', type: 'park', family: 'park', hint: 'parar com motivo' },
    ],
  },
]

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
// The flow key of control-plane src/flows/document.ts.
const NAME_RE = /^[a-z][a-z0-9-]{0,99}$/
// cx-env's NODE_W: a node added by a tap is centred on the canvas by it.
const NODE_W = 240

// Flows created here and not applied yet, kept for this page's life as cx-env's are.
const drafts = new Map<string, Doc>()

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
  const toast = useToast()
  const writes = useEsteiraWrites()
  const list = useEsteiraFlows()
  const read = useEsteiraFlow(flow ?? '', run)
  const catalog = catalogOr(useFlowCatalog().data)
  const flows = list.data?.flows ?? null
  const isDraft = flow !== null && read.error?.code === 'DR201' && drafts.has(flow)
  const view = isDraft ? null : (read.data ?? null)
  const loadErr = isDraft ? null : (read.error?.message ?? list.error?.message ?? null)
  const [mode, setMode] = useState<Mode>(run ? 'observe' : 'build')
  const [selected, setSelected] = useState<Selection>(null)
  const [sheet, setSheet] = useState<'none' | 'inspector' | 'palette'>('none')
  const [doc, setDoc] = useState<Doc | null>(null)
  const [baseKey, setBaseKey] = useState('')
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const [moved, setMoved] = useState<Record<string, XY>>({})
  const [plan, setPlan] = useState<{ plan: EsteiraPlanJson; key: string | null } | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [pendingEdge, setPendingEdge] = useState<{ source: string; target: string } | null>(null)
  const [confirm, setConfirm] = useState<{ force: boolean; needsForce: boolean } | null>(null)
  const [creating, setCreating] = useState(false)

  const dirty = doc !== null && JSON.stringify(doc) !== baseKey
  const editable = mode === 'build'
  const bad = (e: unknown) => toast({ text: (e as Error).message, tone: 'danger' })

  useEffect(() => {
    if (flow === null && flows && flows.length > 0)
      go(`#fluxo/esteira/${(flows.find((f) => f.name === 'task-to-pr') ?? flows[0]).name}`)
  }, [flow, flows])
  // Another flow starts over: nothing selected, no plan, its own document (set while rendering, React's way to reset
  // state on a prop); a run picked switches to observing it.
  const [selectedFor, setSelectedFor] = useState(flow)
  if (selectedFor !== flow) {
    setSelectedFor(flow)
    setSelected(null)
    setPlan(null)
    setDoc(null)
    setLoadedKey(null)
    setMoved({})
  }
  // The document follows the stored version (or the draft) as it is read; a newer version read while editing keeps the
  // edits, as cx-env's reload with keepEdits does, and the plan of them says it is stale when applied (DR325).
  const loadKey = view ? `${flow}@${view.flow.version}` : isDraft ? `${flow}@draft` : null
  if (loadKey !== null && loadKey !== loadedKey && flow !== null) {
    setLoadedKey(loadKey)
    if (doc === null || !dirty) {
      const loaded = view ? graphToDoc(view.graph) : (drafts.get(flow) as Doc)
      setDoc(loaded)
      setBaseKey(view ? JSON.stringify(loaded) : '')
    }
  }
  useEffect(() => {
    if (run !== null) setMode('observe')
  }, [run])

  /* ---------- What is drawn ---------- */
  const triggers = useMemo(() => (view ? view.graph.nodes.filter((n) => n.trigger) : []), [view])
  // Until it is edited, the canvas draws the graph the server read (its flowToGraph), so the read and the canvas never
  // disagree; an edited document or a draft is drawn by its client twin.
  const graph: FlowGraph | null = useMemo(() => {
    if (doc && (dirty || !view)) return docToGraph(doc, triggers, catalog)
    return view?.graph ?? null
  }, [doc, dirty, view, triggers, catalog])
  const shown: FlowGraph | null = mode === 'observe' && view?.run?.graph ? view.run.graph : graph
  const overlay: RunOverlay | null = mode === 'observe' && view?.run ? view.run.overlay : null
  const vertical = !wide
  const positions = useMemo(() => (shown ? autoLayout(shown, vertical ? 'TB' : 'LR') : {}), [shown, vertical])

  const derivedNodes: EsteiraNode[] = useMemo(() => {
    if (!shown) return []
    return shown.nodes.map((n) => ({
      id: n.id,
      type: 'esteira' as const,
      position: (editable ? moved[n.id] : undefined) ?? positions[n.id] ?? { x: 0, y: 0 },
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
  }, [shown, positions, moved, overlay, selected, vertical, editable])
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
        deletable: editable && e.kind === 'next',
        labelBgPadding: [6, 3] as [number, number],
        labelBgBorderRadius: 6,
        data: { kind: e.kind, outcome: e.label },
      }
    })
  }, [shown, overlay, selected, runStatus, editable])

  // Fit when another flow, mode or run is drawn (not on every read or edit).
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

  /* ---------- Editing ---------- */
  const edit = (change: (d: Doc) => Doc) => {
    if (!doc) return
    try {
      setDoc(change(doc))
    } catch (e) {
      bad(e)
    }
  }

  const onNodeDragStop: OnNodeDrag<EsteiraNode> = (_, node) => {
    if (editable) setMoved((m) => ({ ...m, [node.id]: node.position }))
  }
  const onNodeClick: NodeMouseHandler<EsteiraNode> = (_, node) => {
    setSelected({ kind: 'node', id: node.id })
    if (!wide) setSheet('inspector')
  }
  const onEdgeClick: EdgeMouseHandler = (_, edge) => {
    if ((edge.data as { kind?: string } | undefined)?.kind !== 'next') return
    setSelected({ kind: 'edge', id: edge.id })
    if (!wide) setSheet('inspector')
  }
  const onConnect = (c: Connection) => {
    if (!editable || !c.source || !c.target || isSynthetic(c.source) || isSynthetic(c.target)) return
    setPendingEdge({ source: c.source, target: c.target })
  }
  const addAt = (item: PaletteItem, at: XY) => {
    if (!doc) return
    const jobType =
      item.kind === 'job'
        ? (catalog.jobTypes.find((jt) => Boolean(jt.agent) === Boolean(item.agent))?.key ?? '')
        : item.kind === 'enqueue'
          ? (catalog.jobTypes[0]?.key ?? '')
          : ''
    try {
      const { doc: next, id } = addKind(doc, item.kind, jobType, catalog)
      setDoc(next)
      setMoved((m) => ({ ...m, [id]: at }))
      setSelected({ kind: 'node', id })
      if (!wide) setSheet('inspector')
    } catch (e) {
      bad(e)
    }
  }
  const wrapRef = useRef<HTMLDivElement>(null)
  const addCentered = (item: PaletteItem) => {
    const box = wrapRef.current?.getBoundingClientRect()
    const center = box
      ? rf.screenToFlowPosition({ x: box.left + box.width / 2, y: box.top + box.height / 2 })
      : { x: 0, y: 0 }
    addAt(item, { x: center.x - NODE_W / 2, y: center.y - 40 })
  }
  const onDrop = (e: DragEvent) => {
    const picked = e.dataTransfer.getData('application/x-esteira-node')
    const item = PALETTE.flatMap((g) => g.items).find((it) => it.type === picked)
    if (!item || !editable) return
    e.preventDefault()
    const at = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY })
    addAt(item, { x: at.x - NODE_W / 2, y: at.y - 40 })
  }

  /* ---------- Plan / apply / rollback ---------- */
  const name = flow ?? ''
  const validate = async () => {
    if (!doc) return
    setBusy(true)
    try {
      const res = await writes.plan({ flow: name, doc, reason: reason.trim() || 'editado na Esteira' })
      setPlan({ plan: res.plan, key: JSON.stringify(doc) })
      setSelected(null)
      if (!wide) setSheet('inspector')
    } catch (e) {
      bad(e)
    } finally {
      setBusy(false)
    }
  }
  const rollback = async (version: string) => {
    setBusy(true)
    try {
      const res = await writes.rollback({
        flow: name,
        version,
        reason: reason.trim() || `revertido na Esteira para ${version}`,
      })
      setPlan({ plan: res.plan, key: null })
      setSelected(null)
      if (!wide) setSheet('inspector')
    } catch (e) {
      bad(e)
    } finally {
      setBusy(false)
    }
  }
  // Excluir fluxo (F-0067): a plan with no document, applied as any plan (the server refuses it while a trigger,
  // schedule, patrol or another flow names the flow, DR343).
  const planDelete = async () => {
    setBusy(true)
    try {
      const res = await writes.plan({ flow: name, doc: null, reason: reason.trim() || 'excluído na Esteira' })
      setPlan({ plan: res.plan, key: null })
      setSelected(null)
      if (!wide) setSheet('inspector')
    } catch (e) {
      bad(e)
    } finally {
      setBusy(false)
    }
  }
  const doApply = async (force: boolean) => {
    if (!plan) return
    setBusy(true)
    try {
      const res = await writes.apply({ flow: name, plan: plan.plan.id, force })
      toast({
        text: res.version ? `Aplicado: ${name} agora está na versão ${res.version}.` : `${name} foi excluído.`,
        tone: 'ok',
      })
      setConfirm(null)
      setPlan(null)
      setReason('')
      drafts.delete(name)
      if (res.version === null) go('#fluxo/esteira')
      else {
        // The applied version is read again (the write refreshes the Esteira's reads) and becomes the document.
        setDoc(null)
        setLoadedKey(null)
      }
    } catch (e) {
      if (e instanceof ApiError && e.code === 'DR363') setConfirm({ force: false, needsForce: true })
      else bad(e)
    } finally {
      setBusy(false)
    }
  }
  const discard = () => {
    if (view) {
      const stored = graphToDoc(view.graph)
      setDoc(stored)
      setBaseKey(JSON.stringify(stored))
    } else if (drafts.has(name)) setDoc(drafts.get(name) as Doc)
    setPlan(null)
    setSelected(null)
  }
  const createFlow = (newName: string) => {
    drafts.set(newName, newDoc(newName))
    setCreating(false)
    setMode('build')
    go(`#fluxo/esteira/${newName}`)
  }

  /* ---------- Panels ---------- */
  const planStale = plan !== null && plan.key !== null && doc !== null && JSON.stringify(doc) !== plan.key
  const selNode = selected?.kind === 'node' ? (shown?.nodes.find((n) => n.id === selected.id) ?? null) : null
  const selEdge = selected?.kind === 'edge' ? (shown?.edges.find((e) => e.id === selected.id) ?? null) : null
  let panel: ReactElement | null = null
  if (plan && editable) {
    panel = (
      <PlanPanel
        plan={plan.plan}
        stale={planStale}
        busy={busy}
        onClose={() => setPlan(null)}
        onApply={() => setConfirm({ force: false, needsForce: plan.plan.risks.length > 0 })}
      />
    )
  } else if (mode === 'observe' && selNode) {
    panel = (
      <StepPanel
        node={selNode}
        overlay={overlay?.nodes[selNode.id] ?? null}
        steps={(view?.run?.steps ?? []).filter((s) => s.node === selNode.id)}
      />
    )
  } else if (selNode && graph) {
    panel = (
      <NodePanel
        key={selNode.id}
        graph={graph}
        node={selNode}
        catalog={catalog}
        editable={editable}
        onUpdate={(body) => edit((d) => updateNode(d, selNode.id, body))}
        onRename={(to) => {
          if (!doc) return
          setDoc(renameChecked(doc, selNode.id, to))
          setMoved((m) => ({ ...m, ...(m[selNode.id] ? { [to]: m[selNode.id] } : {}) }))
          setSelected({ kind: 'node', id: to })
        }}
        onDelete={() => {
          edit((d) => removeNode(d, selNode.id))
          setSelected(null)
        }}
        onKind={(kind) => edit((d) => changeKind(d, selNode.id, kind, catalog))}
        onStart={() => edit((d) => setStart(d, selNode.id))}
        onConnect={(outcome, target) => edit((d) => connect(d, selNode.id, target, outcome))}
        onDisconnect={(outcome) => edit((d) => disconnect(d, selNode.id, outcome))}
      />
    )
  } else if (selEdge && graph) {
    panel = (
      <EdgePanel
        source={selEdge.source}
        label={selEdge.label}
        target={selEdge.target}
        editable={editable}
        onRename={(to) => {
          edit((d) => connect(disconnect(d, selEdge.source, selEdge.label), selEdge.source, selEdge.target, to))
          setSelected({ kind: 'edge', id: `${selEdge.source}:${to}` })
        }}
        onDelete={() => {
          edit((d) => disconnect(d, selEdge.source, selEdge.label))
          setSelected(null)
        }}
      />
    )
  } else if (mode === 'observe' && view?.run) {
    const r = view.run.run
    const [label, cls] = RUN_STATUS[r.status] ?? [r.status, 'cancelled']
    const total = Object.values(view.run.overlay.nodes).reduce((s, n) => s + n.durationMs, 0)
    // A running run waiting on an approval node is answered here (F-0066; the server checks member and deadline).
    const waitingOn = r.status === 'running' ? shown?.nodes.find((n) => n.id === r.node && n.type === 'approval') : null
    const answer = async (signal: 'approve' | 'reject') => {
      setBusy(true)
      try {
        await writes.signal({ id: r.id, signal })
        toast({ text: signal === 'approve' ? 'Aprovado.' : 'Recusado.', tone: 'ok' })
      } catch (e) {
        bad(e)
      } finally {
        setBusy(false)
      }
    }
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
          {waitingOn && (
            <>
              <p className="est-hint">{waitingOn.subtitle}</p>
              <div className="est-opts">
                <button type="button" className="est-btn pri" disabled={busy} onClick={() => void answer('approve')}>
                  Aprovar
                </button>
                <button type="button" className="est-btn danger" disabled={busy} onClick={() => void answer('reject')}>
                  Recusar
                </button>
              </div>
            </>
          )}
          <a className="est-btn" href={`#fluxo/execucoes/${r.id}`}>
            Abrir a execução
          </a>
          <p className="est-hint">Toque num passo para ver tentativas, tempo e erro.</p>
        </section>
      </div>
    )
  } else if (graph && editable) {
    panel = (
      <FlowPanel
        view={view}
        graph={graph}
        editable={editable}
        onMeta={(patch) => edit((d) => setMeta(d, patch))}
        onRollback={(v) => void rollback(v)}
        onDelete={() => void planDelete()}
      />
    )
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
          onChange={(e) => (e.target.value === '__new' ? setCreating(true) : go(`#fluxo/esteira/${e.target.value}`))}
        >
          {flow && !current && (
            <option value={flow}>
              {flow}
              {isDraft ? ' (rascunho)' : ''}
            </option>
          )}
          {(flows ?? []).map((f) => (
            <option key={f.name} value={f.name}>
              {f.name}
              {f.builtin ? ' · embutido' : ''}
            </option>
          ))}
          <option value="__new">+ Novo fluxo…</option>
        </select>
        {view && (
          <span className="est-badge mono" title="versão em vigor">
            v {view.flow.version}
          </span>
        )}
        {view && <span className="est-badge">{SOURCE_LABEL[view.flow.source] ?? view.flow.source}</span>}
        {isDraft && <span className="est-badge warn">rascunho</span>}
        {dirty && editable && <span className="est-badge warn">não aplicado</span>}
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
          disabled={isDraft}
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
      {editable && (
        <div className="est-acts">
          {dirty && (
            <button type="button" className="est-btn" onClick={discard}>
              Descartar
            </button>
          )}
          <input
            className="est-inp est-reason"
            aria-label="Motivo da mudança"
            placeholder="motivo (vai para o registro)"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <button type="button" className="est-btn" disabled={busy || !doc} onClick={() => void validate()}>
            Validar
          </button>
          <button
            type="button"
            className="est-btn pri"
            disabled={busy || !plan || plan.plan.errors.length > 0 || planStale || plan.plan.diff.length === 0}
            onClick={() => plan && setConfirm({ force: false, needsForce: plan.plan.risks.length > 0 })}
          >
            Aplicar
          </button>
        </div>
      )}
    </header>
  )

  const palette = (
    <div className="est-palette">
      {PALETTE.map((g) => (
        <div key={g.group}>
          <div className="est-grp">{g.group}</div>
          {g.items.map((it) => (
            <button
              type="button"
              key={it.type}
              className="est-pi"
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData('application/x-esteira-node', it.type)
                e.dataTransfer.effectAllowed = 'move'
              }}
              onClick={() => {
                addCentered(it)
                if (!wide) setSheet('inspector')
              }}
            >
              <span className={`est-tile fam-${it.family}`}>
                <FamilyIcon family={it.family} />
              </span>
              {TYPE_LABEL[it.type]}
              <small>{it.hint}</small>
            </button>
          ))}
        </div>
      ))}
      <p className="est-hint est-palette-hint">
        Arraste para o canvas ou toque para adicionar. Ligue a saída (bolinha) de um passo à entrada de outro; Delete
        remove o selecionado.
      </p>
    </div>
  )

  const runsList = view ? (
    <RunList runs={view.runs} current={run} onPick={(id) => go(`#fluxo/esteira/${name}/${id}`)} />
  ) : null

  const canvas = (
    // The canvas takes a palette item dropped on it, as cx-env's does: an application region, keys and pointer are xyflow's.
    <div
      className="est-cv"
      ref={wrapRef}
      role="application"
      aria-label="Canvas do fluxo"
      onDragOver={(e) => {
        if (editable) {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'move'
        }
      }}
      onDrop={onDrop}
    >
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
            if (!wide && sheet === 'inspector' && !plan) setSheet('none')
          }}
          onNodeDragStop={onNodeDragStop}
          onConnect={onConnect}
          isValidConnection={(c) => editable && !isSynthetic(c.source ?? '') && c.source !== c.target}
          onNodesDelete={(ns) =>
            edit((d) => ns.reduce((acc, n) => (isSynthetic(n.id) ? acc : removeNode(acc, n.id)), d))
          }
          onEdgesDelete={(es) =>
            edit((d) =>
              es.reduce((acc, e) => {
                const data = e.data as { kind?: string; outcome?: string } | undefined
                return data?.kind === 'next' && e.target !== PARKED_ID
                  ? disconnect(acc, e.source, String(data.outcome))
                  : acc
              }, d),
            )
          }
          deleteKeyCode={editable ? ['Delete', 'Backspace'] : null}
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
      {editable && !wide && shown && (
        <button type="button" className="est-fab" aria-label="Adicionar passo" onClick={() => setSheet('palette')}>
          +
        </button>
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
            {editable ? (
              palette
            ) : (
              <>
                <div className="est-grp">Execuções recentes</div>
                {runsList}
              </>
            )}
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
          <div className="est-sheet" role="dialog" aria-label={sheet === 'palette' ? 'Adicionar passo' : 'Detalhes'}>
            <div className="est-handle" />
            <button type="button" className="est-sheet-x" aria-label="Fechar" onClick={() => setSheet('none')}>
              ×
            </button>
            <div className="est-sheet-body">{sheet === 'palette' ? palette : panel}</div>
          </div>
        </>
      )}
      {pendingEdge && graph && (
        <OutcomeDialog
          source={pendingEdge.source}
          target={pendingEdge.target}
          graph={graph}
          suggestions={(() => {
            const used = new Set(
              graph.edges.filter((e) => e.source === pendingEdge.source && e.kind === 'next').map((e) => e.label),
            )
            const node = doc?.nodes[pendingEdge.source]
            const own = node ? (catalog.kinds.find((k) => k.kind === node.kind)?.outcomes ?? []) : ['done']
            return [...new Set([...own, 'default'])].filter((o) => !used.has(o))
          })()}
          onCancel={() => setPendingEdge(null)}
          onPick={(outcome) => {
            edit((d) => connect(d, pendingEdge.source, pendingEdge.target, outcome))
            setPendingEdge(null)
          }}
        />
      )}
      {confirm && plan && (
        <Modal label="Confirmar" onClose={() => setConfirm(null)}>
          <h3>{plan.plan.toVersion ? `Aplicar a versão ${plan.plan.toVersion}?` : `Excluir o fluxo ${name}?`}</h3>
          {plan.plan.toVersion ? (
            <p>
              O fluxo <b className="mono">{name}</b> passa de{' '}
              <span className="mono">{plan.plan.fromVersion ?? 'sem versão'}</span> para{' '}
              <span className="mono">{plan.plan.toVersion}</span> ({plan.plan.diff.length}{' '}
              {plan.plan.diff.length === 1 ? 'mudança' : 'mudanças'}). Execuções em andamento seguem na versão que
              fixaram.
            </p>
          ) : (
            <p>O fluxo sai do registro; execuções em andamento terminam na versão delas.</p>
          )}
          {confirm.needsForce && (
            <label className="est-check">
              <input
                type="checkbox"
                checked={confirm.force}
                onChange={(e) => setConfirm({ ...confirm, force: e.target.checked })}
              />
              <span>
                Aplicar mesmo assim
                <br />
                <small>{plan.plan.risks.map((r) => r.detail).join(' · ') || 'o registro apontou riscos'}</small>
              </span>
            </label>
          )}
          <div className="est-modal-acts">
            <button type="button" className="est-btn" onClick={() => setConfirm(null)}>
              Cancelar
            </button>
            <button
              type="button"
              className={`est-btn ${plan.plan.toVersion ? 'pri' : 'danger'}`}
              disabled={busy || (confirm.needsForce && !confirm.force)}
              onClick={() => void doApply(confirm.force)}
            >
              {plan.plan.toVersion ? 'Aplicar' : 'Excluir'}
            </button>
          </div>
        </Modal>
      )}
      {creating && (
        <NewFlowDialog
          taken={new Set([...(flows ?? []).map((f) => f.name), ...drafts.keys()])}
          onCancel={() => setCreating(false)}
          onCreate={createFlow}
        />
      )}
    </div>
  )
}

/** cx-env's `.est-modal-back > .est-modal`; its backdrop div is a button behind the dialog here (V2Shell's way). */
function Modal({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="est-modal-back">
      <button type="button" className="est-modal-shade" aria-label="Fechar" tabIndex={-1} onClick={onClose} />
      <div className="est-modal" role="dialog" aria-modal="true" aria-label={label}>
        {children}
      </div>
    </div>
  )
}

function OutcomeDialog({
  source,
  target,
  suggestions,
  onPick,
  onCancel,
}: {
  source: string
  target: string
  graph: FlowGraph
  suggestions: string[]
  onPick: (o: string) => void
  onCancel: () => void
}) {
  const [custom, setCustom] = useState(suggestions[0] ?? '')
  return (
    <Modal label="Saída da ligação" onClose={onCancel}>
      <h3>
        Qual saída de <span className="mono">{source}</span> segue para <span className="mono">{target}</span>?
      </h3>
      <div className="est-opts">
        {suggestions.map((o) => (
          <button type="button" key={o} className="est-btn" onClick={() => onPick(o)}>
            {o}
          </button>
        ))}
      </div>
      <label className="est-fld">
        <span>Outra saída</span>
        <input className="est-inp mono" value={custom} onChange={(e) => setCustom(e.target.value)} />
      </label>
      <div className="est-modal-acts">
        <button type="button" className="est-btn" onClick={onCancel}>
          Cancelar
        </button>
        <button
          type="button"
          className="est-btn pri"
          disabled={custom.trim() === ''}
          onClick={() => onPick(custom.trim())}
        >
          Ligar
        </button>
      </div>
    </Modal>
  )
}

function NewFlowDialog({
  taken,
  onCreate,
  onCancel,
}: {
  taken: Set<string>
  onCreate: (name: string) => void
  onCancel: () => void
}) {
  const [value, setValue] = useState('')
  const err =
    value === ''
      ? null
      : !NAME_RE.test(value)
        ? 'minúsculas, dígitos e hífen; começa com letra'
        : taken.has(value)
          ? 'já existe um fluxo com esse nome'
          : null
  return (
    <Modal label="Novo fluxo" onClose={onCancel}>
      <h3>Novo fluxo</h3>
      <p>Começa como rascunho nesta página; vira definição quando você validar e aplicar.</p>
      <label className="est-fld">
        <span>Nome</span>
        <input
          className={`est-inp mono${err ? ' bad' : ''}`}
          value={value}
          onChange={(e) => setValue(e.target.value.trim())}
          placeholder="triagem-linear"
        />
        {err && <small className="est-err">{err}</small>}
      </label>
      <div className="est-modal-acts">
        <button type="button" className="est-btn" onClick={onCancel}>
          Cancelar
        </button>
        <button
          type="button"
          className="est-btn pri"
          disabled={value === '' || err !== null}
          onClick={() => onCreate(value)}
        >
          Criar
        </button>
      </div>
    </Modal>
  )
}
