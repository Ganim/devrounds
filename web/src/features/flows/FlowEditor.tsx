import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { FlowJson } from '../../data/contract.ts'
import { useFlowPlan } from '../../data/flows.ts'
import { useFlow, useFlowCatalog, useFlows, useMemberPref } from '../../data/resources.ts'
import { cx } from '../../ui/cx.ts'
import {
  Badge,
  Banner,
  Button,
  type EditorSelection,
  ErrorBox,
  GraphEditor,
  Icon,
  Input,
  Segmented,
  Text,
  Tooltip,
  type XY,
} from '../../ui/index.ts'
import { ConnectDialog, PlanDialog, VersionsDialog } from './FlowDialogs.tsx'

import {
  addEdge,
  addNode,
  asDoc,
  buildGraph,
  catalogOr,
  type Doc,
  type EdgeKind,
  findEdge,
  flowsHref,
  issueTarget,
  layoutPrefOf,
  newDoc,
  paletteOf,
  removeEdge,
  removeNode,
} from './flows.ts'
import { Inspector } from './Inspector.tsx'
import { ObserveView } from './ObserveView.tsx'

type Mode = 'build' | 'observe'
type Draft = { doc: Doc; loaded: Doc; sha: string | null; version: number | null }

// A draft of `flow` as stored (null: a new flow, nothing stored yet).
const draftOf = (flow: FlowJson | null): Draft => {
  const doc = flow ? asDoc(flow.document) : ({ key: '', start: '', nodes: {} } as Doc)
  return { doc, loaded: doc, sha: flow?.sha ?? null, version: flow?.version ?? null }
}

// Below this width the graph runs top to bottom and the panels stack under it (the shell's phone breakpoint).
const NARROW = '(max-width: 899px)'
const subscribeNarrow = (onChange: () => void) => {
  const query = matchMedia(NARROW)
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}
const useNarrow = () => useSyncExternalStore(subscribeNarrow, () => matchMedia(NARROW).matches)

// Two documents are the same when their JSON is, whatever the key order (the server compares by canonical sha).
const sameDoc = (a: unknown, b: unknown) => canonical(a) === canonical(b)
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * One flow open as a graph (cx-env canvas App.tsx): build mode edits a draft of the latest version with a palette and
 * an inspector, checked by the server's plan as it changes; apply stores the draft as the next version, and the
 * versions dialog rolls back to an older one. Observe mode paints a run of the flow on the graph of the version it
 * ran, live, and starts new runs. Node positions are this member's (pref `flows.layout.<key>`), not the document's,
 * so moving a node never makes a version.
 */
export function FlowEditor({ flowKey, filters }: { flowKey: string; filters: URLSearchParams }) {
  const mode: Mode = filters.get('mode') === 'observe' ? 'observe' : 'build'
  const flowRead = useFlow(flowKey)
  const isNew = flowRead.error?.code === 'DR201'
  const base: FlowJson | null = flowRead.data
  const catalogRead = useFlowCatalog()
  const catalog = catalogOr(catalogRead.data)
  const flowKeys = (useFlows().data ?? []).map((f) => f.key)
  const [filter, setFilter] = useState('')
  const needle = filter.trim().toLowerCase()
  const palette = paletteOf(catalog).filter(
    (item) => needle === '' || `${item.label} ${item.help}`.toLowerCase().includes(needle),
  )
  const narrow = useNarrow()

  // The draft follows the latest version until it is edited; an edited draft stays as it is when a version lands, and
  // a banner says the apply will be refused (DR325) until it is discarded. `version` is the one it was loaded from.
  const [draft, setDraft] = useState<Draft | null>(null)
  useEffect(() => {
    setDraft((current) => {
      if (base) {
        const pristine = current === null || sameDoc(current.doc, current.loaded)
        return pristine && current?.sha !== base.sha ? draftOf(base) : current
      }
      return isNew && current === null ? { ...draftOf(null), doc: newDoc(flowKey) } : current
    })
  }, [base, isNew, flowKey])
  const doc = draft?.doc ?? null
  const dirty = draft !== null && (draft.version === null || !sameDoc(draft.doc, draft.loaded))
  const behind = draft !== null && base !== null && draft.sha !== base.sha
  const edit = (change: (d: Doc) => Doc) =>
    setDraft((current) => (current ? { ...current, doc: change(current.doc) } : current))

  const { plan, stale } = useFlowPlan(flowKey, mode === 'build' ? doc : null)
  const issue = plan && !stale ? plan.issue : (plan?.issue ?? null)
  const flagged = issue ? issueTarget(issue.path).node : null

  const prefName = layoutPrefOf(flowKey)
  const layout = useMemberPref<Record<string, XY>>(prefName ?? 'flows.layout', {})
  const positions = prefName ? layout.value : {}

  const [selected, setSelected] = useState<EditorSelection>(null)
  const [connecting, setConnecting] = useState<{ from: string; to: string } | null>(null)
  const [planning, setPlanning] = useState(false)
  const [versions, setVersions] = useState(false)

  const graph = useMemo(() => (doc ? buildGraph(doc, flagged) : { nodes: [], edges: [] }), [doc, flagged])
  const go = (changes: Record<string, string | null>) => {
    location.hash = flowsHref(filters, changes)
  }

  const remove = (selection: NonNullable<EditorSelection>) => {
    if (!doc) return
    if (selection.kind === 'node') edit((d) => removeNode(d, selection.id))
    else {
      const e = findEdge(doc, selection.id)
      if (e) edit((d) => removeEdge(d, e))
    }
    setSelected(null)
  }
  const add = (kind: Parameters<typeof addNode>[1], jobType: string) => {
    if (!doc) return
    const added = addNode(
      doc,
      kind,
      jobType,
      catalog.jobTypes.find((jt) => jt.key === jobType),
    )
    edit(() => added.doc)
    setSelected({ kind: 'node', id: added.id })
  }
  const connect = (kind: EdgeKind, label: string) => {
    if (!connecting) return
    edit((d) => addEdge(d, kind, connecting.from, label, connecting.to))
    setConnecting(null)
  }

  const title = (
    <div className="flows-bar__title">
      <a className="flows-back" href={flowsHref(new URLSearchParams(), {})} aria-label="All flows">
        <Icon name="arrow-left" />
      </a>
      <h2>{flowKey}</h2>
      {base ? <Badge mono>v{base.version}</Badge> : isNew ? <Badge tone="info">new</Badge> : null}
      {mode === 'build' && dirty ? <Badge tone="warn">edited</Badge> : null}
    </div>
  )
  const modes = (
    <Segmented<Mode>
      label="Mode"
      value={mode}
      onChange={(next) => {
        // A node picked in one mode means nothing in the other (build edits it, observe filters the run's steps).
        setSelected(null)
        go({ mode: next === 'observe' ? 'observe' : null })
      }}
      options={[
        { value: 'build', label: 'Build' },
        { value: 'observe', label: 'Observe' },
      ]}
    />
  )

  if (flowRead.error && !isNew) return <ErrorBox error={flowRead.error} />

  if (mode === 'observe') {
    return (
      <div className="flows-editor">
        <header className="flows-bar">
          {title}
          {modes}
        </header>
        {isNew ? (
          <Banner tone="info">This flow has no version yet: build it and apply, then its runs show here.</Banner>
        ) : (
          <ObserveView
            flowKey={flowKey}
            filters={filters}
            positions={positions}
            vertical={narrow}
            selected={selected}
            onSelect={setSelected}
          />
        )}
      </div>
    )
  }

  const canPlan = doc !== null && dirty
  return (
    <div className="flows-editor">
      <header className="flows-bar">
        {title}
        {modes}
        <div className="flows-bar__actions">
          {base ? (
            <Button icon="history" variant="ghost" onClick={() => setVersions(true)}>
              Versions
            </Button>
          ) : null}
          <Button
            icon="undo-2"
            variant="ghost"
            disabled={!dirty || !base}
            onClick={() => {
              if (base) setDraft(draftOf(base))
              setSelected(null)
            }}
          >
            Discard
          </Button>
          <Button icon="check" variant="primary" disabled={!canPlan} onClick={() => setPlanning(true)}>
            Plan and apply
          </Button>
        </div>
      </header>
      {isNew ? <Banner tone="info">New flow: nothing is stored until the first apply makes version 1.</Banner> : null}
      {behind ? (
        <Banner tone="warn">
          Version {base?.version} was saved while you edited version {draft?.version ?? '(none)'}. Apply will be refused
          so it is not overwritten: discard your edits to load it.
        </Banner>
      ) : null}
      <div className="flows-body">
        <aside className="flows-palette" aria-label="Add a node">
          <h3 className="flows-label">Add</h3>
          {catalogRead.error ? <ErrorBox error={catalogRead.error} /> : null}
          <Input
            aria-label="Filter the palette"
            placeholder="Filter"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
          {(['Job types', 'Nodes'] as const).map((group) => {
            const items = palette.filter(
              (item) => (item.kind === 'job' && item.jobType !== '') === (group === 'Job types'),
            )
            return items.length === 0 ? null : (
              <div key={group} className="flows-palette__group">
                <h4 className="flows-label">{group}</h4>
                <div className="flows-palette__items">
                  {items.map((item) => (
                    <Tooltip key={`${item.kind}:${item.jobType}:${item.label}`} text={item.help}>
                      <button
                        type="button"
                        className={cx('flows-palette__item', `flows-palette__item--${item.kind}`)}
                        onClick={() => add(item.kind, item.jobType)}
                      >
                        <Icon name="plus" />
                        <span className="flows-palette__text">
                          <span className="flows-palette__name">{item.label}</span>
                          <small className="flows-palette__help">{item.help}</small>
                        </span>
                        {item.agent ? (
                          <Text as="span" small muted>
                            agent
                          </Text>
                        ) : null}
                      </button>
                    </Tooltip>
                  ))}
                </div>
              </div>
            )
          })}
          <Text small muted>
            Drag from a node's right dot to another node to connect them. Delete removes the selection.
          </Text>
        </aside>
        <div className="flows-canvas">
          {doc ? (
            <GraphEditor
              label={`Flow ${flowKey}`}
              nodes={graph.nodes}
              edges={graph.edges}
              positions={positions}
              editable
              selected={selected}
              onSelect={setSelected}
              onMove={prefName ? (moved) => void layout.set(moved) : undefined}
              onConnect={(from, to) => setConnecting({ from, to })}
              onDelete={remove}
              fitKey={`${flowKey}:build:${narrow}`}
              vertical={narrow}
            />
          ) : null}
        </div>
        <aside className="flows-side" aria-label="Inspector">
          {doc ? (
            <Inspector
              doc={doc}
              selected={selected}
              catalog={catalog}
              flows={flowKeys}
              plan={plan}
              planStale={stale}
              onEdit={edit}
              onSelect={setSelected}
              onDelete={remove}
            />
          ) : null}
        </aside>
      </div>
      {connecting && doc ? (
        <ConnectDialog
          doc={doc}
          catalog={catalog}
          from={connecting.from}
          to={connecting.to}
          onClose={() => setConnecting(null)}
          onConnect={connect}
        />
      ) : null}
      {planning && doc ? (
        <PlanDialog
          flowKey={flowKey}
          document={doc}
          baseVersion={draft?.version ?? null}
          title={`Plan ${flowKey}`}
          onClose={() => setPlanning(false)}
          onApplied={(saved) => {
            setPlanning(false)
            setDraft(draftOf(saved))
          }}
        />
      ) : null}
      {versions && base ? (
        <VersionsDialog
          flowKey={flowKey}
          latest={base}
          onClose={() => setVersions(false)}
          onRolledBack={(saved) => {
            setVersions(false)
            setDraft(draftOf(saved))
          }}
        />
      ) : null}
    </div>
  )
}
