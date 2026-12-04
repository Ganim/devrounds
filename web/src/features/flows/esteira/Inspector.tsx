import type { ReactNode } from 'react'
import { actorLabel, ago, duration, RUN_STATUS, runRef, SOURCE_LABEL } from './format.ts'
import {
  type AuditEntry,
  type EsteiraView,
  type FlowGraph,
  type GraphNode,
  isSynthetic,
  type NodeOverlay,
  PARKED_ID,
  type RunSummary,
  TYPE_LABEL,
} from './graph.ts'

// cx-env src/ui/canvas/Inspector.tsx, read-only (P5-T115): what a node, an edge or the flow is, and what a run did
// on a node. Editing (cx-env's forms, plan, apply, rollback) is P5-T116.

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control comes in `children`, inside the label.
    <label className="est-fld">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  )
}

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="est-sec">
      <h3 className="est-sh">
        <span>{title}</span>
        {aside}
      </h3>
      {children}
    </section>
  )
}

const scalar = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v))

/* ---------- Node panel ---------- */

export function NodePanel({ graph, node }: { graph: FlowGraph; node: GraphNode }) {
  if (node.trigger) {
    return (
      <div className="est-panel">
        <Section title="Gatilho">
          <p className="est-hint">
            Gatilhos são definições à parte: este dispara o fluxo quando a condição dele acontece.
          </p>
          <dl className="est-kv">
            <dt>Nome</dt>
            <dd className="mono">{node.trigger.name}</dd>
            <dt>Tipo</dt>
            <dd>{node.trigger.type}</dd>
            <dt>Quando</dt>
            <dd className="mono">{node.trigger.detail}</dd>
            {node.trigger.filter && (
              <>
                <dt>Filtro</dt>
                <dd className="mono">{node.trigger.filter}</dd>
              </>
            )}
          </dl>
          <a className="est-btn" href={`#gatilhos/${encodeURIComponent(node.trigger.name)}`}>
            Abrir em Gatilhos
          </a>
        </Section>
      </div>
    )
  }
  if (isSynthetic(node.id)) {
    return (
      <div className="est-panel">
        <Section title="Parada">
          <p className="est-hint">Uma saída sem ligação para a execução e pede atenção.</p>
        </Section>
      </div>
    )
  }
  const def = node.def ?? {}
  const out = graph.edges.filter((e) => e.source === node.id && (e.kind === 'next' || e.kind === 'branch'))
  return (
    <div className="est-panel">
      <Section
        title={TYPE_LABEL[node.type] ?? node.type}
        aside={node.start ? <span className="est-badge ok">início</span> : null}
      >
        <Field label="Id do passo">
          <input className="est-inp mono" value={node.id} disabled readOnly />
        </Field>
      </Section>
      <Section title="Configuração">
        <dl className="est-kv">
          {Object.entries(def).map(([k, v]) => (
            <Pair key={k} name={k} value={scalar(v)} />
          ))}
        </dl>
      </Section>
      {node.type !== 'park' && node.type !== 'finish' && (
        <Section title="Saídas" aside={<small className="mono">{out.length}</small>}>
          {out.length === 0 && <p className="est-hint">Sem ligações: qualquer saída para a execução.</p>}
          {out.map((e) => (
            <div className="est-out" key={e.id}>
              <span className="mono est-ol">{e.label}</span>
              <span className="est-arr">→</span>
              <select className="est-inp mono" value={e.target} disabled>
                <option value={e.target}>{e.target === PARKED_ID ? 'Parada' : e.target}</option>
              </select>
            </div>
          ))}
        </Section>
      )}
      <Section title="Avançado (JSON do passo)">
        <textarea
          className="est-inp mono"
          rows={8}
          value={JSON.stringify(def, null, 2)}
          disabled
          readOnly
          spellCheck={false}
        />
      </Section>
    </div>
  )
}

function Pair({ name, value }: { name: string; value: string }) {
  return (
    <>
      <dt>{name}</dt>
      <dd className="mono">{value}</dd>
    </>
  )
}

/* ---------- Edge panel ---------- */

export function EdgePanel({ source, label, target }: { source: string; label: string; target: string }) {
  return (
    <div className="est-panel">
      <Section title="Ligação">
        <p className="est-hint mono">
          {source} → {target === PARKED_ID ? 'Parada' : target}
        </p>
        <Field label="Saída" hint="o resultado do passo que segue por aqui; default pega o resto">
          <input className="est-inp mono" value={label} disabled readOnly />
        </Field>
      </Section>
    </div>
  )
}

/* ---------- Flow panel (nothing selected) ---------- */

// A DevRounds document has no description, priority, dedup or input schema (control-plane src/flows/document.ts),
// so the flow's section holds its start and the link it requires.
export function FlowPanel({ view, graph }: { view: EsteiraView | null; graph: FlowGraph }) {
  const versions = view?.history.versions ?? []
  return (
    <div className="est-panel">
      <Section
        title="Fluxo"
        aside={
          view ? (
            <span className="est-badge">{SOURCE_LABEL[view.flow.source] ?? view.flow.source}</span>
          ) : (
            <span className="est-badge warn">rascunho</span>
          )
        }
      >
        <div className="est-row2">
          <Field label="Início">
            <select className="est-inp mono" value={graph.start} disabled>
              {graph.nodes
                .filter((n) => !isSynthetic(n.id))
                .map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.id}
                  </option>
                ))}
            </select>
          </Field>
          <Field label="Vínculo exigido" hint="a tarefa precisa dele para rodar">
            <input className="est-inp mono" value={graph.meta.requires_link ?? ''} disabled readOnly />
          </Field>
        </div>
      </Section>
      {view && (
        <Section title="Versões" aside={<small className="mono">{versions.length}</small>}>
          {view.flow.errors.length > 0 && (
            <div className="est-errors">
              {view.flow.errors.map((e) => (
                <div key={e}>{e}</div>
              ))}
            </div>
          )}
          <div className="est-versions">
            {versions.slice(0, 12).map((v) => (
              <div className={`est-ver${v.active ? ' on' : ''}`} key={v.version}>
                <span className="mono">{v.version}</span>
                <span>{ago(v.createdAt)}</span>
                {v.version === view.flow.version && <span className="est-badge ok">em vigor</span>}
              </div>
            ))}
          </div>
          <AuditList audit={view.history.audit} />
        </Section>
      )}
    </div>
  )
}

function AuditList({ audit }: { audit: AuditEntry[] }) {
  if (audit.length === 0) return null
  return (
    <div className="est-audit">
      {audit.slice(0, 6).map((a) => (
        <div key={a.id}>
          <b>{a.action}</b> {actorLabel(a.actor)} · {ago(a.at)} ·{' '}
          <span className="mono">
            {a.fromVersion ?? '∅'} → {a.toVersion ?? '∅'}
          </span>
          {a.reason && <div className="est-hint">{a.reason}</div>}
        </div>
      ))}
    </div>
  )
}

/* ---------- Observe mode ---------- */

export function RunList({
  runs,
  current,
  onPick,
}: {
  runs: RunSummary[]
  current: string | null
  onPick: (id: string) => void
}) {
  if (runs.length === 0) return <p className="est-hint est-noruns">Nenhuma execução deste fluxo ainda.</p>
  return (
    // biome-ignore lint/a11y/useSemanticElements: cx-env's markup (a list of buttons), copied as is.
    <div className="est-runs" role="list">
      {runs.map((r) => {
        const [label, cls] = RUN_STATUS[r.status] ?? [r.status, 'cancelled']
        return (
          // biome-ignore lint/a11y/useSemanticElements: cx-env's markup (a button per list item), copied as is.
          // biome-ignore lint/a11y/noInteractiveElementToNoninteractiveRole: same markup.
          <button
            type="button"
            role="listitem"
            key={r.id}
            className={`est-run${current === r.id ? ' on' : ''}`}
            onClick={() => onPick(r.id)}
          >
            <span className="est-r1">
              <b className="mono">{runRef(r.id)}</b>
              {r.subject && <span className="mono">{r.subject}</span>}
            </span>
            <span className="est-r2">
              <span className={`est-chip st-${cls}`}>
                <i />
                {label}
              </span>
              <span>{ago(r.updatedAt)}</span>
            </span>
          </button>
        )
      })}
    </div>
  )
}

type StepRow = {
  seq: number
  status: string
  attempt: number
  outcome: string | null
  error: string | null
  startedAt: number | null
  endedAt: number | null
}

export function StepPanel({
  node,
  overlay,
  steps,
}: {
  node: GraphNode
  overlay: NodeOverlay | null
  steps: StepRow[]
}) {
  return (
    <div className="est-panel">
      <Section title={node.title} aside={<span className="est-badge">{TYPE_LABEL[node.type] ?? node.type}</span>}>
        {!overlay && <p className="est-hint">Esta execução não passou por este passo.</p>}
        {overlay && (
          <dl className="est-kv">
            <dt>Estado</dt>
            <dd>{overlay.status}</dd>
            <dt>Tempo</dt>
            <dd>{duration(overlay.durationMs)}</dd>
            <dt>Tentativas</dt>
            <dd>{overlay.attempts}</dd>
            {overlay.outcome && (
              <>
                <dt>Saída</dt>
                <dd className="mono">{overlay.outcome}</dd>
              </>
            )}
            {overlay.deadlineAt && (
              <>
                <dt>Prazo</dt>
                <dd>{new Date(overlay.deadlineAt).toLocaleString('pt-BR')}</dd>
              </>
            )}
          </dl>
        )}
        {steps.map((s) => (
          <div className="est-step" key={s.seq}>
            <div>
              <b className="mono">{s.seq}.</b> {s.status}
              {s.attempt > 1 ? ` · tentativa ${s.attempt}` : ''}
              {s.outcome ? ` · ${s.outcome}` : ''} ·{' '}
              {s.startedAt ? duration((s.endedAt ?? Date.now()) - s.startedAt) : '–'}
            </div>
            {s.error && <div className="est-hint">{s.error}</div>}
          </div>
        ))}
      </Section>
    </div>
  )
}
