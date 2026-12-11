import { type ReactNode, useState } from 'react'
import type { EsteiraPlanJson, FlowCatalogJson } from '../../../data/contract.ts'
import { type Kind, kindLabel, type NodeDoc } from '../flows.ts'
import { labelsOf, type MetaPatch } from './edit.ts'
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

// cx-env src/ui/canvas/Inspector.tsx (P5-T115 read-only, P5-T116 editing): what a node, an edge or the flow is, the
// forms that change it, the plan, and what a run did on a node. The forms are cx-env's, per DevRounds node kind
// (control-plane src/flows/document.ts): its fields replace cx-env's NodeDef ones; the JSON section edits the rest.

/* ---------- Small form fields: text commits on change; ids and JSON on blur ---------- */

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    // cx-env wraps the control in a <label>; a div keeps the same box without a label whose control lint cannot see.
    <div className="est-fld">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </div>
  )
}

function Text({
  value,
  onChange,
  mono,
  placeholder,
  disabled,
  label,
}: {
  value: string
  onChange: (v: string) => void
  mono?: boolean
  placeholder?: string
  disabled?: boolean
  label?: string
}) {
  return (
    <input
      className={`est-inp${mono ? ' mono' : ''}`}
      aria-label={label}
      value={value}
      placeholder={placeholder}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    />
  )
}

function Area({
  value,
  onChange,
  rows = 4,
  disabled,
}: {
  value: string
  onChange: (v: string) => void
  rows?: number
  disabled?: boolean
}) {
  return (
    <textarea
      className="est-inp"
      rows={rows}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    />
  )
}

function Num({
  value,
  onChange,
  disabled,
}: {
  value: number | undefined
  onChange: (v: number | undefined) => void
  disabled?: boolean
}) {
  return (
    <input
      className="est-inp mono"
      type="number"
      inputMode="numeric"
      disabled={disabled}
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
    />
  )
}

/** A JSON value edited as text: committed on blur when it parses; the error shows under the field until then. */
function Json({
  value,
  onChange,
  rows = 4,
  disabled,
}: {
  value: unknown
  onChange: (v: unknown) => void
  rows?: number
  disabled?: boolean
}) {
  const shown = JSON.stringify(value ?? null, null, 2)
  const [text, setText] = useState(shown)
  const [err, setErr] = useState<string | null>(null)
  const [textFor, setTextFor] = useState(shown)
  if (textFor !== shown) {
    setTextFor(shown)
    setText(shown)
    setErr(null)
  }
  return (
    <>
      <textarea
        className={`est-inp mono${err ? ' bad' : ''}`}
        rows={rows}
        value={text}
        disabled={disabled}
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          try {
            const v = JSON.parse(text)
            setErr(null)
            onChange(v)
          } catch (e) {
            setErr(`JSON inválido: ${(e as Error).message}`)
          }
        }}
      />
      {err && <small className="est-err">{err}</small>}
    </>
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

const str = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '')
const num = (v: unknown) => (typeof v === 'number' ? v : undefined)

// A branch case's literal as typed: a number, true, false or null when it reads as one, text otherwise.
function literal(text: string): unknown {
  if (/^(true|false|null|-?\d+(\.\d+)?)$/.test(text)) return JSON.parse(text)
  return text
}

/** Rows whose text may repeat (two cases of one label while typing) keyed by the text and its occurrence. */
function keyed<T>(items: readonly T[], textOf: (item: T) => string) {
  const seen = new Map<string, number>()
  return items.map((item, at) => {
    const text = textOf(item)
    const n = seen.get(text) ?? 0
    seen.set(text, n + 1)
    return { key: `${text}#${n}`, item, at }
  })
}

/* ---------- Node panel (build mode) ---------- */

type Case = { field?: unknown; equals?: unknown; label?: unknown }

export type NodePanelProps = {
  graph: FlowGraph
  node: GraphNode
  catalog: FlowCatalogJson
  editable: boolean
  onUpdate: (body: Record<string, unknown>) => void
  /** Throws the reason (renameChecked) when the id cannot be used. */
  onRename: (to: string) => void
  onDelete: () => void
  /** The node becomes a fresh node of another kind (edit.ts changeKind). */
  onKind: (kind: Kind) => void
  onStart: () => void
  onConnect: (outcome: string, target: string) => void
  onDisconnect: (outcome: string) => void
}

export function NodePanel({
  graph,
  node,
  catalog,
  editable,
  onUpdate,
  onRename,
  onDelete,
  onKind,
  onStart,
  onConnect,
  onDisconnect,
}: NodePanelProps) {
  const [id, setId] = useState(node.id)
  const [idErr, setIdErr] = useState<string | null>(null)
  const [idFor, setIdFor] = useState(node.id)
  if (idFor !== node.id) {
    setIdFor(node.id)
    setId(node.id)
    setIdErr(null)
  }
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
          <p className="est-hint">
            Uma saída sem ligação para a execução e pede atenção. Ligue a saída a um passo (um Fim termina a execução).
          </p>
        </Section>
      </div>
    )
  }
  const def = (node.def ?? { kind: node.type }) as NodeDoc
  const kind = def.kind
  const set = (patch: Record<string, unknown>) => {
    const next: Record<string, unknown> = { ...def, ...patch }
    for (const [k, v] of Object.entries(patch)) if (v === undefined || v === '') delete next[k]
    onUpdate(next)
  }
  const out = graph.edges.filter((e) => e.source === node.id && e.kind === 'next')
  const suggestions = labelsOf(def, catalog).filter((o) => !out.some((e) => e.label === o))
  const targets = graph.nodes.filter((n) => !isSynthetic(n.id))
  const ro = !editable
  const cases: Case[] = Array.isArray(def.cases) ? (def.cases as Case[]) : []
  const setCase = (at: number, patch: Case) => set({ cases: cases.map((c, j) => (j === at ? { ...c, ...patch } : c)) })
  const jobTypes = catalog.jobTypes.filter((jt) => kind !== 'cleanup' || !jt.agent)
  const runsJob = kind === 'job' || kind === 'cleanup' || kind === 'enqueue'
  return (
    <div className="est-panel">
      <Section
        title={TYPE_LABEL[node.type] ?? node.type}
        aside={
          node.start ? (
            <span className="est-badge ok">início</span>
          ) : editable ? (
            <button type="button" className="est-link" onClick={onStart}>
              Definir como início
            </button>
          ) : null
        }
      >
        <Field label="Id do passo" hint={idErr ?? 'o passo seguinte lê o resultado dele por este id'}>
          <input
            className={`est-inp mono${idErr ? ' bad' : ''}`}
            value={id}
            disabled={ro}
            onChange={(e) => setId(e.target.value)}
            onBlur={() => {
              if (id === node.id) return
              try {
                onRename(id)
                setIdErr(null)
              } catch (e) {
                setIdErr((e as Error).message)
              }
            }}
          />
        </Field>
        {/* cx-env's "Rótulo no canvas" place (a DevRounds node has no label): every kind, the palette's and the
            DevRounds ones cx-env has no node for. */}
        <Field label="Tipo" hint="trocar o tipo recomeça a configuração do passo">
          <select
            className="est-inp"
            aria-label="Tipo"
            value={kind}
            disabled={ro}
            onChange={(e) => onKind(e.target.value as Kind)}
          >
            {catalog.kinds.map((k) => (
              <option key={k.kind} value={k.kind}>
                {TYPE_LABEL[k.kind] ?? kindLabel(k.kind)}
              </option>
            ))}
          </select>
        </Field>
      </Section>
      <Section title="Configuração">
        {runsJob && (
          <>
            <div className="est-row2">
              <Field label="Tipo de job">
                <select
                  className="est-inp mono"
                  value={str(def.job_type)}
                  disabled={ro}
                  onChange={(e) => set({ job_type: e.target.value })}
                >
                  {!jobTypes.some((jt) => jt.key === def.job_type) && (
                    <option value={str(def.job_type)}>{str(def.job_type) || '—'}</option>
                  )}
                  {jobTypes.map((jt) => (
                    <option key={jt.key} value={jt.key}>
                      {jt.key}
                      {jt.agent ? ' · agente' : ''}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Pasta (cwd)">
                <Text mono value={str(def.cwd)} disabled={ro} onChange={(v) => set({ cwd: v })} />
              </Field>
            </div>
            {kind === 'cleanup' && (
              <Field label="Branch" hint="a que o job apaga; vazio = a da execução">
                <Text mono value={str(def.branch)} disabled={ro} onChange={(v) => set({ branch: v })} />
              </Field>
            )}
            {kind !== 'cleanup' && (
              <Field label="Entrada do prompt" hint="o que o prompt do agente lê em {{input.<nome>}}">
                <Json rows={3} value={def.input ?? {}} disabled={ro} onChange={(v) => set({ input: v ?? undefined })} />
              </Field>
            )}
            <div className="est-row2">
              <Field label="Fila">
                <Text
                  mono
                  value={str(def.queue)}
                  disabled={ro}
                  placeholder="a do tipo"
                  onChange={(v) => set({ queue: v })}
                />
              </Field>
              {kind !== 'cleanup' && (
                <Field label="Máquina">
                  <Text
                    mono
                    value={str(def.machine)}
                    disabled={ro}
                    placeholder="qualquer"
                    onChange={(v) => set({ machine: v })}
                  />
                </Field>
              )}
            </div>
          </>
        )}
        {kind === 'code' && (
          <>
            <div className="est-row2">
              <Field label="Linguagem">
                <select
                  className="est-inp"
                  aria-label="Linguagem"
                  value={str(def.language) || 'ts'}
                  disabled={ro}
                  onChange={(e) => set({ language: e.target.value })}
                >
                  <option value="ts">TypeScript</option>
                  <option value="js">JavaScript</option>
                </select>
              </Field>
              <Field label="Rede" hint="com rede, segredos só salvos por uma pessoa">
                <select
                  className="est-inp"
                  aria-label="Rede"
                  value={str(def.network) || 'none'}
                  disabled={ro}
                  onChange={(e) => set({ network: e.target.value === 'none' ? undefined : e.target.value })}
                >
                  <option value="none">sem rede</option>
                  <option value="egress">com rede (saída)</option>
                </select>
              </Field>
            </div>
            <Field label="Código" hint="export default async function (input, ctx); só imports node:">
              <textarea
                className="est-inp mono"
                aria-label="Código"
                rows={12}
                spellCheck={false}
                value={str(def.source)}
                disabled={ro}
                onChange={(e) => set({ source: e.target.value })}
              />
            </Field>
            <Field label="Pasta (cwd)">
              <Text mono value={str(def.cwd)} disabled={ro} onChange={(v) => set({ cwd: v })} />
            </Field>
            <Field label="Entrada" hint="o que a função recebe; lê {{input.<nome>}} e {{data.<nome>}}">
              <Json rows={3} value={def.input ?? {}} disabled={ro} onChange={(v) => set({ input: v ?? undefined })} />
            </Field>
            <div className="est-row2">
              <Field label="Tempo máximo (s)" hint="padrão 60, até 900">
                <Num value={num(def.timeout_s)} disabled={ro} onChange={(v) => set({ timeout_s: v })} />
              </Field>
              <Field label="Memória (MB)" hint="padrão 256, até 2048">
                <Num value={num(def.memory_mb)} disabled={ro} onChange={(v) => set({ memory_mb: v })} />
              </Field>
            </div>
            <Field label="Segredos" hint="nomes separados por vírgula; cada um precisa de concessão a este passo">
              <Text
                mono
                value={Array.isArray(def.secrets) ? (def.secrets as string[]).join(', ') : ''}
                disabled={ro}
                onChange={(v) => {
                  const names = v
                    .split(',')
                    .map((name) => name.trim())
                    .filter(Boolean)
                  set({ secrets: names.length > 0 ? names : undefined })
                }}
              />
            </Field>
            <Field label="Schema da saída" hint="o resultado que não bate falha o passo (output_invalid)">
              <Json
                rows={4}
                value={def.output_schema ?? {}}
                disabled={ro}
                onChange={(v) => set({ output_schema: v && Object.keys(v as object).length > 0 ? v : undefined })}
              />
            </Field>
          </>
        )}
        {kind === 'approval' && (
          <Field label="Pergunta">
            <Area rows={3} value={str(def.prompt)} disabled={ro} onChange={(v) => set({ prompt: v })} />
          </Field>
        )}
        {kind === 'map' && (
          <>
            <Field label="Itens">
              <Text mono value={str(def.items)} disabled={ro} onChange={(v) => set({ items: v })} />
            </Field>
            <div className="est-row2">
              <Field label="Subfluxo">
                <Text mono value={str(def.flow)} disabled={ro} onChange={(v) => set({ flow: v })} />
              </Field>
              <Field label="Em paralelo">
                <Num value={num(def.concurrency)} disabled={ro} onChange={(v) => set({ concurrency: v ?? 1 })} />
              </Field>
            </div>
            <Field label="Entrada de cada item">
              <Json value={def.input ?? {}} disabled={ro} onChange={(v) => set({ input: v ?? undefined })} />
            </Field>
          </>
        )}
        {kind === 'action' && (
          <>
            <Field label="Ação">
              <input
                className="est-inp mono"
                list="est-actions"
                aria-label="Ação"
                value={str(def.action)}
                disabled={ro}
                onChange={(e) => set({ action: e.target.value })}
              />
              <datalist id="est-actions">
                {catalog.actions.map((a) => (
                  <option key={a} value={a} />
                ))}
              </datalist>
            </Field>
            <Field label="Parâmetros (with)">
              <Json rows={5} value={def.with ?? {}} disabled={ro} onChange={(v) => set({ with: v ?? undefined })} />
            </Field>
          </>
        )}
        {kind === 'wait' && (
          <Field label="Esperar (segundos)">
            <Num value={num(def.duration_s)} disabled={ro} onChange={(v) => set({ duration_s: v ?? 0 })} />
          </Field>
        )}
        {kind === 'branch' && (
          <div className="est-cases">
            {keyed(cases, (c) => str(c.label)).map(({ key, item: c, at }) => (
              <div className="est-case" key={key}>
                <Text
                  mono
                  label="Campo"
                  value={str(c.field)}
                  disabled={ro}
                  onChange={(v) => setCase(at, { field: v })}
                />
                <Text
                  mono
                  label="Igual a"
                  value={
                    c.equals === undefined ? '' : typeof c.equals === 'string' ? c.equals : JSON.stringify(c.equals)
                  }
                  disabled={ro}
                  onChange={(v) => setCase(at, { equals: literal(v) })}
                />
                <span className="est-arr">→</span>
                <Text
                  mono
                  label="Saída"
                  value={str(c.label)}
                  disabled={ro}
                  onChange={(v) => setCase(at, { label: v })}
                />
                {editable && (
                  <button
                    type="button"
                    className="est-x"
                    aria-label="Remover caso"
                    onClick={() => set({ cases: cases.filter((_, j) => j !== at) })}
                  >
                    ×
                  </button>
                )}
              </div>
            ))}
            {editable && (
              <button
                type="button"
                className="est-link"
                onClick={() =>
                  set({ cases: [...cases, { field: 'label', equals: 'done', label: `caso${cases.length + 1}` }] })
                }
              >
                + caso
              </button>
            )}
            <small className="est-hint">O primeiro caso em que o campo é igual vence; a saída é o rótulo dele.</small>
          </div>
        )}
        {kind === 'park' && (
          <>
            <Field label="Motivo da parada">
              <Area rows={2} value={str(def.reason)} disabled={ro} onChange={(v) => set({ reason: v })} />
            </Field>
            <Field label="Pergunta (JSON Schema)" hint="o que a pessoa responde para a execução seguir">
              <Json rows={4} value={def.ask ?? null} disabled={ro} onChange={(v) => set({ ask: v ?? undefined })} />
            </Field>
          </>
        )}
        {(kind === 'join' || kind === 'race') && (
          <Field
            label="Ramos"
            hint={
              kind === 'join' ? 'rótulo → primeiro passo; espera todos' : 'rótulo → primeiro passo; o primeiro vence'
            }
          >
            <Json rows={4} value={def.branches ?? {}} disabled={ro} onChange={(v) => set({ branches: v ?? {} })} />
          </Field>
        )}
        {kind === 'pull_request' && (
          <>
            <div className="est-row2">
              <Field label="Provedor">
                <Text mono value={str(def.provider)} disabled={ro} onChange={(v) => set({ provider: v })} />
              </Field>
              <Field label="Número">
                <Text mono value={str(def.number)} disabled={ro} onChange={(v) => set({ number: v })} />
              </Field>
            </div>
            <Field label="Repositório">
              <Text mono value={str(def.repo)} disabled={ro} onChange={(v) => set({ repo: v })} />
            </Field>
            <Field label="Fluxo de cada rodada">
              <Text mono value={str(def.flow)} disabled={ro} onChange={(v) => set({ flow: v })} />
            </Field>
          </>
        )}
        {kind === 'measure' && (
          <Field label="Indicador" hint="vazio = o da tarefa">
            <Text mono value={str(def.indicator)} disabled={ro} onChange={(v) => set({ indicator: v })} />
          </Field>
        )}
        {kind === 'revert' && (
          <>
            <Field label="Fluxo da reversão">
              <Text mono value={str(def.flow)} disabled={ro} onChange={(v) => set({ flow: v })} />
            </Field>
            <Field label="Entrada">
              <Json rows={3} value={def.input ?? {}} disabled={ro} onChange={(v) => set({ input: v ?? undefined })} />
            </Field>
          </>
        )}
        {kind === 'patrol' && (
          <Field label="Patrulha">
            <Text mono value={str(def.patrol)} disabled={ro} onChange={(v) => set({ patrol: v })} />
          </Field>
        )}
        {kind === 'finish' && <p className="est-hint">A execução termina aqui.</p>}
        {kind !== 'finish' && (
          <div className="est-row2">
            {(kind === 'approval' || kind === 'map') && (
              <Field label="Prazo (s)" hint="obrigatório, com saída timeout">
                <Num value={num(def.deadline_s)} disabled={ro} onChange={(v) => set({ deadline_s: v })} />
              </Field>
            )}
            <Field label="Máx. de voltas" hint="limita um laço">
              <Num value={num(def.max_visits)} disabled={ro} onChange={(v) => set({ max_visits: v })} />
            </Field>
          </div>
        )}
      </Section>
      {kind !== 'finish' && (
        <Section title="Saídas" aside={<small className="mono">{out.length}</small>}>
          {out.length === 0 && <p className="est-hint">Sem ligações: qualquer saída para a execução.</p>}
          {out.map((e) => (
            <div className="est-out" key={e.id}>
              <span className="mono est-ol">{e.label}</span>
              <span className="est-arr">→</span>
              <select
                className="est-inp mono"
                aria-label={`Destino da saída ${e.label}`}
                value={e.target}
                disabled={ro}
                onChange={(ev) => onConnect(e.label, ev.target.value)}
              >
                {targets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.id}
                  </option>
                ))}
              </select>
              {editable && (
                <button
                  type="button"
                  className="est-x"
                  aria-label={`Remover a saída ${e.label}`}
                  onClick={() => onDisconnect(e.label)}
                >
                  ×
                </button>
              )}
            </div>
          ))}
          {editable && <AddOutcome suggestions={suggestions} targets={targets} onAdd={onConnect} />}
        </Section>
      )}
      <Section title="Avançado (JSON do passo)">
        <Json
          rows={8}
          value={def}
          disabled={ro}
          onChange={(v) => {
            if (v && typeof v === 'object') onUpdate(v as Record<string, unknown>)
          }}
        />
        {editable && (
          <button type="button" className="est-btn danger" onClick={onDelete}>
            Excluir passo
          </button>
        )}
      </Section>
    </div>
  )
}

function AddOutcome({
  suggestions,
  targets,
  onAdd,
}: {
  suggestions: string[]
  targets: GraphNode[]
  onAdd: (outcome: string, target: string) => void
}) {
  const first = suggestions[0] ?? ''
  const [label, setLabel] = useState(first)
  const [labelFor, setLabelFor] = useState(first)
  const [target, setTarget] = useState(targets[0]?.id ?? '')
  if (labelFor !== first) {
    setLabelFor(first)
    setLabel(first)
  }
  return (
    <div className="est-out add">
      <input
        className="est-inp mono"
        list="est-outcomes"
        aria-label="Nova saída"
        value={label}
        onChange={(e) => setLabel(e.target.value)}
        placeholder="saída"
      />
      <datalist id="est-outcomes">
        {suggestions.map((s) => (
          <option key={s} value={s} />
        ))}
      </datalist>
      <span className="est-arr">→</span>
      <select
        className="est-inp mono"
        aria-label="Passo seguinte"
        value={target}
        onChange={(e) => setTarget(e.target.value)}
      >
        {targets.map((t) => (
          <option key={t.id} value={t.id}>
            {t.id}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="est-btn sm"
        disabled={label.trim() === '' || target === ''}
        onClick={() => onAdd(label.trim(), target)}
      >
        Ligar
      </button>
    </div>
  )
}

/* ---------- Edge panel ---------- */

export function EdgePanel({
  source,
  label,
  target,
  editable,
  onRename,
  onDelete,
}: {
  source: string
  label: string
  target: string
  editable: boolean
  onRename: (to: string) => void
  onDelete: () => void
}) {
  const [text, setText] = useState(label)
  const [textFor, setTextFor] = useState(label)
  if (textFor !== label) {
    setTextFor(label)
    setText(label)
  }
  return (
    <div className="est-panel">
      <Section title="Ligação">
        <p className="est-hint mono">
          {source} → {target === PARKED_ID ? 'Parada' : target}
        </p>
        <Field label="Saída" hint="o resultado do passo que segue por aqui; default pega o resto">
          <input
            className="est-inp mono"
            value={text}
            disabled={!editable}
            onChange={(e) => setText(e.target.value)}
            onBlur={() => {
              if (text.trim() && text !== label) onRename(text.trim())
            }}
          />
        </Field>
        {editable && (
          <button type="button" className="est-btn danger" onClick={onDelete}>
            Remover ligação
          </button>
        )}
      </Section>
    </div>
  )
}

/* ---------- Flow panel (nothing selected) ---------- */

// cx-env's flow section (F-0067: description, priority, dedup and input schema are fields of a DevRounds document,
// control-plane src/flows/document.ts) and its "Excluir fluxo", which stores a plan with no document (a DevRounds
// flow has no built-in, so the button is always there). The link a task must have, a DevRounds field cx-env has
// not, comes after it.
export function FlowPanel({
  view,
  graph,
  editable,
  onMeta,
  onRollback,
  onDelete,
}: {
  view: EsteiraView | null
  graph: FlowGraph
  editable: boolean
  onMeta: (patch: MetaPatch) => void
  onRollback: (version: string) => void
  onDelete: () => void
}) {
  const meta = graph.meta
  const versions = view?.history.versions ?? []
  const link = (
    <Field label="Vínculo exigido" hint="a tarefa precisa dele para rodar">
      <Text
        mono
        value={meta.requires_link ?? ''}
        disabled={!editable}
        placeholder="nenhum"
        onChange={(v) => onMeta({ requires_link: v })}
      />
    </Field>
  )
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
        <Field label="Descrição">
          <Area
            rows={3}
            value={meta.description ?? ''}
            disabled={!editable}
            onChange={(v) => onMeta({ description: v })}
          />
        </Field>
        <div className="est-row2">
          <Field label="Início">
            <select
              className="est-inp mono"
              value={graph.start}
              disabled={!editable}
              onChange={(e) => onMeta({ start: e.target.value })}
            >
              {graph.nodes
                .filter((n) => !isSynthetic(n.id))
                .map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.id}
                  </option>
                ))}
            </select>
          </Field>
          <Field label="Prioridade" hint="0 a 50">
            <Num value={meta.priority} disabled={!editable} onChange={(v) => onMeta({ priority: v })} />
          </Field>
        </div>
        <Field label="Deduplicação" hint="uma execução viva por chave (ex.: {{input.tag}})">
          <Text mono value={meta.dedup ?? ''} disabled={!editable} onChange={(v) => onMeta({ dedup: v })} />
        </Field>
        <Field label="Entrada (JSON Schema)">
          <Json
            rows={5}
            value={meta.input ?? null}
            disabled={!editable}
            onChange={(v) => onMeta({ input: (v ?? undefined) as MetaPatch['input'] })}
          />
        </Field>
        {!view && link}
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
                {v.version === view.flow.version ? (
                  <span className="est-badge ok">em vigor</span>
                ) : (
                  editable && (
                    <button type="button" className="est-btn sm" onClick={() => onRollback(v.version)}>
                      Reverter
                    </button>
                  )
                )}
              </div>
            ))}
          </div>
          <AuditList audit={view.history.audit} />
          {editable && (
            <button type="button" className="est-btn danger" onClick={onDelete}>
              Excluir fluxo
            </button>
          )}
          {link}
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

/* ---------- Plan panel ---------- */

const DIFF_SHOWN = 200

export function PlanPanel({
  plan,
  stale,
  busy,
  onApply,
  onClose,
}: {
  plan: EsteiraPlanJson
  stale: boolean
  busy: boolean
  onApply: () => void
  onClose: () => void
}) {
  const ok = plan.errors.length === 0
  return (
    <div className="est-panel">
      <Section
        title={
          plan.action === 'rollback'
            ? 'Reversão planejada'
            : plan.toVersion === null
              ? 'Exclusão planejada'
              : 'Mudança planejada'
        }
        aside={
          <button type="button" className="est-link" onClick={onClose}>
            fechar
          </button>
        }
      >
        <div className="est-vers mono">
          <span>{plan.fromVersion ?? 'sem versão gravada'}</span>
          <span className="est-arr">→</span>
          <b>{plan.toVersion ?? 'excluído'}</b>
        </div>
        {plan.errors.length > 0 && (
          <div className="est-errors" role="alert">
            <b>O registro recusou ({plan.errors.length})</b>
            {plan.errors.map((e) => (
              <div key={e}>{e}</div>
            ))}
          </div>
        )}
        {plan.risks.length > 0 && (
          <div className="est-risks">
            <b>Riscos</b>
            {plan.risks.map((r) => (
              <div key={r.code}>
                <span className="mono">{r.code}</span>: {r.detail}
              </div>
            ))}
          </div>
        )}
        <div className="est-diff mono">
          {plan.diff.length === 0 && <div className="est-hint">Nada mudou em relação à versão em vigor.</div>}
          {keyed(plan.diff.slice(0, DIFF_SHOWN), (l) => l).map(({ key, item: l }) => (
            <div key={key} className={l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : 'chg'}>
              {l}
            </div>
          ))}
          {plan.diff.length > DIFF_SHOWN && (
            <div className="est-hint">… mais {plan.diff.length - DIFF_SHOWN} linhas</div>
          )}
        </div>
        <p className="est-hint">
          Motivo no registro: {plan.reason}. Válido até{' '}
          {new Date(plan.expiresAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}.
        </p>
        {stale && <p className="est-warn">O canvas mudou depois desta validação: valide de novo antes de aplicar.</p>}
        <button
          type="button"
          className="est-btn pri"
          disabled={busy || !ok || stale || plan.diff.length === 0}
          onClick={onApply}
        >
          {plan.action === 'rollback' ? 'Aplicar reversão' : 'Aplicar'}
          {plan.toVersion ? ` v ${plan.toVersion}` : ''}
        </button>
      </Section>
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
    <div className="est-runs">
      {runs.map((r) => {
        const [label, cls] = RUN_STATUS[r.status] ?? [r.status, 'cancelled']
        return (
          <button
            type="button"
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
