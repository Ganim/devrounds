import { Handle, type Node, type NodeProps, Position } from '@xyflow/react'
import { memo } from 'react'
import { duration } from './format.ts'
import { type GraphNode, type NodeOverlay, TYPE_LABEL } from './graph.ts'
import { NODE_W } from './layout.ts'

// cx-env src/ui/canvas/nodes.tsx. The pill of a node at rest is its DevRounds loop limit, `max_visits` (cx-env's
// resource requests and deadlines have no DevRounds field).

export type EsteiraNodeData = {
  node: GraphNode
  overlay: NodeOverlay | null
  /** Observe mode with a run picked: nodes the run never reached are dimmed. */
  dim: boolean
  /** The terminal the run ended in (end/parked node lit). */
  lit: boolean
  vertical: boolean
  editable: boolean
}
export type EsteiraNode = Node<EsteiraNodeData, 'esteira'>

/** 16px stroke icons, one per family (no icon font, no network). */
const ICON: Record<string, string> = {
  trigger: 'M8 1.5 3 9h4l-1 5.5L11 7H7z',
  agent: 'M8 2l1.4 4.6L14 8l-4.6 1.4L8 14l-1.4-4.6L2 8l4.6-1.4z',
  shell: 'M3 4.5 6 8l-3 3.5M8 12h5',
  logic: 'M4 2.5v11M4 6c4 0 8 0 8 3.5M12 9.5V13.5',
  gate: 'M8 1.8 13.5 4v4c0 3.2-2.4 5.4-5.5 6.2C4.9 13.4 2.5 11.2 2.5 8V4zM5.5 8l1.8 1.8L10.8 6.3',
  wait: 'M4.5 2h7M4.5 14h7M5 2.5c0 3.5 6 3.5 6 5.5s-6 2-6 5.5M11 2.5c0 3.5-6 3.5-6 5.5s6 2 6 5.5',
  action: 'M2.5 8h8M8 4.5 11.5 8 8 11.5M13.5 3v10',
  queue: 'M2.5 4h11M2.5 8h11M2.5 12h7',
  end: 'M3 8.5 6.5 12 13 4.5',
  park: 'M5 3v10M11 3v10',
}

export function FamilyIcon({ family }: { family: string }) {
  return (
    <svg className="est-ic" viewBox="0 0 16 16" aria-hidden="true">
      <path d={ICON[family] ?? ICON.logic} />
    </svg>
  )
}

export const STATUS_LABEL: Record<string, string> = {
  ok: 'ok',
  running: 'rodando',
  waiting: 'esperando',
  failed: 'falhou',
  cancelled: 'cancelado',
  pending: 'na espera',
}

function pillsOf(node: GraphNode): string[] {
  const def = node.def
  if (!def) return []
  const pills: string[] = []
  if (typeof def.max_visits === 'number') pills.push(`≤ ${def.max_visits} voltas`)
  return pills
}

function EsteiraNodeView({ data, selected }: NodeProps<EsteiraNode>) {
  const { node, overlay, dim, lit, vertical } = data
  const synthetic = node.type === 'end' || node.type === 'parked'
  const cls = [
    'est-node',
    `fam-${node.family}`,
    overlay ? `st-${overlay.status}` : '',
    selected ? 'sel' : '',
    dim ? 'dim' : '',
    lit ? 'lit' : '',
    synthetic ? 'syn' : '',
  ]
    .filter(Boolean)
    .join(' ')
  const pills = pillsOf(node)
  return (
    <div
      className={cls}
      style={{ width: synthetic ? 150 : NODE_W }}
      title={`${TYPE_LABEL[node.type] ?? node.type} · ${node.id}`}
    >
      {node.family !== 'trigger' && (
        <Handle type="target" position={vertical ? Position.Top : Position.Left} isConnectable={data.editable} />
      )}
      <div className="est-nh">
        <span className="est-tile">
          <FamilyIcon family={node.family} />
        </span>
        <span className="est-nx">
          <span className="est-nt">
            {TYPE_LABEL[node.type] ?? node.type}
            {node.start && <b className="est-start">início</b>}
          </span>
          <span className="est-nn">{node.title}</span>
        </span>
        {overlay && (
          <span className={`est-st st-${overlay.status}`} title={STATUS_LABEL[overlay.status]}>
            <i />
          </span>
        )}
      </div>
      {!synthetic && <div className="est-sub">{node.subtitle}</div>}
      {overlay ? (
        <div className="est-pills">
          <span className={`est-pill st-${overlay.status}`}>{STATUS_LABEL[overlay.status]}</span>
          {overlay.durationMs > 0 && <span className="est-pill">{duration(overlay.durationMs)}</span>}
          {overlay.attempts > 1 && <span className="est-pill">{overlay.attempts} tentativas</span>}
          {overlay.visits > 1 && <span className="est-pill">{overlay.visits} voltas</span>}
        </div>
      ) : (
        pills.length > 0 && (
          <div className="est-pills">
            {pills.slice(0, 3).map((p) => (
              <span key={p} className="est-pill">
                {p}
              </span>
            ))}
          </div>
        )
      )}
      {node.family !== 'end' && node.type !== 'parked' && node.type !== 'park' && (
        <Handle
          type="source"
          position={vertical ? Position.Bottom : Position.Right}
          isConnectable={data.editable && node.family !== 'trigger'}
        />
      )}
    </div>
  )
}

export const nodeTypes = { esteira: memo(EsteiraNodeView) }
