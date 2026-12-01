import { useState } from 'react'
import type { FlowCatalogJson, FlowPlanJson } from '../../data/contract.ts'
import { Badge, Banner, Button, type EditorSelection, Field, Input, Mono, Stack, Text } from '../../ui/index.ts'
import { CatalogField, type FieldContext, hasControl } from './CatalogFields.tsx'
import {
  type Doc,
  type DocEdge,
  edgesOf,
  findEdge,
  issueTarget,
  kindLabel,
  labelsOf,
  type NodeDoc,
  relabelEdge,
  renameNode,
  setField,
} from './flows.ts'

const NODE_ID = /^[a-z][a-z0-9_-]{0,63}$/
const LABEL = /^[a-z][a-z0-9_-]{0,63}$/

type Props = {
  doc: Doc
  selected: EditorSelection
  // The node catalog (control-plane flows/catalog.ts): every field below is drawn from it.
  catalog: FlowCatalogJson
  flows: string[]
  plan: FlowPlanJson | null
  planStale: boolean
  onEdit: (change: (d: Doc) => Doc) => void
  onSelect: (selection: EditorSelection) => void
  onDelete: (selection: NonNullable<EditorSelection>) => void
}

/**
 * The build mode's side panel: the selected node's fields, the selected edge's label, or the document's own fields
 * when nothing is selected. The plan's issue and warnings show at the node they name; the plan itself is the server's.
 */
export function Inspector(props: Props) {
  const { doc, selected } = props
  const node = selected?.kind === 'node' ? doc.nodes[selected.id] : undefined
  const edge = selected?.kind === 'edge' ? findEdge(doc, selected.id) : undefined
  return (
    <Stack gap="md">
      <PlanState
        plan={props.plan}
        stale={props.planStale}
        onSelect={props.onSelect}
        doc={doc}
        listWarnings={selected === null || selected === undefined}
      />
      {node && selected ? (
        <NodePanel key={selected.id} id={selected.id} node={node} {...props} />
      ) : edge ? (
        <EdgePanel key={edge.id} edge={edge} {...props} />
      ) : (
        <DocumentPanel {...props} />
      )}
    </Stack>
  )
}

function ShowButton({
  path,
  doc,
  onSelect,
}: {
  path: string
  doc: Doc
  onSelect: (selection: EditorSelection) => void
}) {
  const target = issueTarget(path).node
  if (!target || !(target in doc.nodes)) return null
  return (
    <>
      {' '}
      <Button size="sm" variant="ghost" onClick={() => onSelect({ kind: 'node', id: target })}>
        Show
      </Button>
    </>
  )
}

function PlanState({
  plan,
  stale,
  doc,
  onSelect,
  listWarnings,
}: {
  plan: FlowPlanJson | null
  stale: boolean
  doc: Doc
  listWarnings: boolean
  onSelect: (selection: EditorSelection) => void
}) {
  if (!plan) return <Text muted>Checking…</Text>
  return (
    <div className="flows-plan-state" aria-live="polite">
      {plan.issue ? (
        <Banner tone="danger">
          <Mono>{plan.issue.path}</Mono> {plan.issue.reason}
          <ShowButton path={plan.issue.path} doc={doc} onSelect={onSelect} />
        </Banner>
      ) : (
        <Badge tone={plan.unchanged ? 'idle' : 'ok'} dot>
          {plan.unchanged
            ? 'Valid, no change'
            : `Valid, ${plan.changes.length} change${plan.changes.length === 1 ? '' : 's'}`}
        </Badge>
      )}
      {plan.warnings.length > 0 ? (
        <Text small muted>
          {plan.warnings.length} warning{plan.warnings.length === 1 ? '' : 's'}: apply still stores the flow; each says
          what a run would do there.
        </Text>
      ) : null}
      {/* With a selection the panel below lists that node's own warnings; all of them here would push it off screen. */}
      {listWarnings
        ? plan.warnings.map((w) => (
            <Banner key={`${w.path} ${w.reason}`} tone="warn">
              <Mono>{w.path}</Mono> {w.reason}
              <ShowButton path={w.path} doc={doc} onSelect={onSelect} />
            </Banner>
          ))
        : null}
      {stale ? (
        <Text small muted>
          Checking the latest edit…
        </Text>
      ) : null}
    </div>
  )
}

function DocumentPanel({ doc, plan, catalog, flows, onEdit }: Props) {
  const issue = plan?.issue && !plan.issue.path.startsWith('/nodes/') ? plan.issue : null
  const ctx: FieldContext = { doc, catalog, flows, jobType: undefined }
  return (
    <Stack gap="sm">
      <h3 className="flows-label">Flow</h3>
      <Text small muted>
        Select a node or an edge to edit it.
      </Text>
      {catalog.document
        .filter((f) => f.name !== 'key')
        .map((f) => (
          <CatalogField
            key={f.name}
            field={f}
            value={doc[f.name as keyof Doc]}
            ctx={ctx}
            error={issue?.path === `/${f.name}` ? issue.reason : null}
            onChange={(value) =>
              onEdit((d) => {
                const out: Record<string, unknown> = { ...d }
                if (value === undefined || value === '') delete out[f.name]
                else out[f.name] = value
                return out as Doc
              })
            }
          />
        ))}
    </Stack>
  )
}

function NodePanel({
  id,
  node,
  doc,
  catalog,
  flows,
  plan,
  onEdit,
  onSelect,
  onDelete,
}: Props & { id: string; node: NodeDoc }) {
  const target = plan?.issue ? issueTarget(plan.issue.path) : null
  const issueHere = target?.node === id ? plan?.issue : null
  const errorAt = (field: string) => (issueHere && target?.field === field ? issueHere.reason : null)
  const kind = catalog.kinds.find((k) => k.kind === node.kind)
  const fields = (kind?.fields ?? []).filter(hasControl)
  const ctx: FieldContext = {
    doc,
    catalog,
    flows,
    jobType: typeof node.job_type === 'string' ? catalog.jobTypes.find((jt) => jt.key === node.job_type) : undefined,
  }
  const outgoing = edgesOf(doc).filter((e) => e.from === id)
  // An issue on the node itself, or on a field the inspector does not show (next, branches), shows above the fields.
  const shown = new Set(fields.map((f) => f.name))
  const nodeIssue = issueHere && !(target?.field && shown.has(target.field)) ? issueHere : null
  const warnings = (plan?.warnings ?? []).filter((w) => issueTarget(w.path).node === id)
  return (
    <Stack gap="sm">
      <div className="flows-panel-head">
        <h3 className="flows-label">Node</h3>
        <Badge mono>{node.kind}</Badge>
        {doc.start === id ? <Badge tone="info">start</Badge> : null}
      </div>
      {kind ? (
        <Text small muted>
          {kind.help}
        </Text>
      ) : (
        <Banner tone="danger">{kindLabel(node.kind)} is not a node kind this server runs.</Banner>
      )}
      {nodeIssue ? (
        <Banner tone="danger">
          <Mono>{nodeIssue.path}</Mono> {nodeIssue.reason}
        </Banner>
      ) : null}
      {warnings.map((w) => (
        <Banner key={`${w.path} ${w.reason}`} tone="warn">
          <Mono>{w.path.slice(`/nodes/${id}`.length) || '/'}</Mono> {w.reason}
        </Banner>
      ))}
      <RenameField id={id} doc={doc} onEdit={onEdit} onSelect={onSelect} />
      {fields.map((f) => (
        <CatalogField
          key={f.name}
          field={f}
          value={node[f.name]}
          ctx={ctx}
          siblings={node}
          error={errorAt(f.name)}
          onChange={(value) => onEdit((d) => setField(d, id, f.name, value))}
        />
      ))}
      <div className="flows-panel-actions">
        {doc.start !== id ? (
          <Button size="sm" icon="flag" onClick={() => onEdit((d) => ({ ...d, start: id }))}>
            Set as start
          </Button>
        ) : null}
        <Button size="sm" icon="trash-2" variant="danger" onClick={() => onDelete({ kind: 'node', id })}>
          Delete node
        </Button>
      </div>
      <h3 className="flows-label">Leaves by</h3>
      {outgoing.length === 0 ? (
        <Text small muted>
          {node.kind === 'finish' ? 'A finish node ends the run.' : 'No edge yet: drag from its dot to the next node.'}
        </Text>
      ) : (
        <ul className="flows-edges">
          {outgoing.map((e) => (
            <li key={e.id}>
              <button type="button" className="flows-edge-link" onClick={() => onSelect({ kind: 'edge', id: e.id })}>
                <Mono>{e.label}</Mono> → {e.to}
                {e.kind === 'branch' ? ' (branch)' : ''}
              </button>
            </li>
          ))}
        </ul>
      )}
      {node.kind !== 'finish' ? (
        <Text small muted>
          It can leave by {labelsOf(node, catalog).join(', ')}.
        </Text>
      ) : null}
    </Stack>
  )
}

function RenameField({
  id,
  doc,
  onEdit,
  onSelect,
}: {
  id: string
  doc: Doc
  onEdit: Props['onEdit']
  onSelect: Props['onSelect']
}) {
  const [name, setName] = useState(id)
  const error =
    name === id
      ? null
      : !NODE_ID.test(name)
        ? 'Lowercase letters, digits, _ and -, starting with a letter (64 at most).'
        : name in doc.nodes
          ? `${name} is taken.`
          : null
  const rename = () => {
    if (name === id || error) return
    onEdit((d) => renameNode(d, id, name))
    onSelect({ kind: 'node', id: name })
  }
  return (
    <Field label="Id" hint="Edges and the start follow a rename." error={error}>
      {({ id: inputId, describedBy }) => (
        <div className="flows-inline">
          <Input
            id={inputId}
            aria-describedby={describedBy}
            value={name}
            invalid={error !== null}
            onChange={(event) => setName(event.target.value.trim())}
            onKeyDown={(event) => {
              if (event.key === 'Enter') rename()
            }}
          />
          <Button size="sm" disabled={name === id || error !== null} onClick={rename}>
            Rename
          </Button>
        </div>
      )}
    </Field>
  )
}

function EdgePanel({ edge, doc, catalog, onEdit, onSelect, onDelete }: Props & { edge: DocEdge }) {
  const offered = edge.kind === 'branch' ? [edge.label] : labelsOf(doc.nodes[edge.from], catalog)
  const [label, setLabel] = useState(edge.label)
  const taken =
    edge.kind === 'next'
      ? Object.keys(doc.nodes[edge.from]?.next ?? {})
      : Object.keys(doc.nodes[edge.from]?.branches ?? {})
  const error =
    label === edge.label
      ? null
      : !LABEL.test(label)
        ? 'Lowercase letters, digits, _ and -, starting with a letter.'
        : taken.includes(label)
          ? `${edge.from} already leaves by ${label}.`
          : null
  const relabel = () => {
    if (label === edge.label || error) return
    onEdit((d) => relabelEdge(d, edge, label))
    onSelect({ kind: 'edge', id: `${edge.kind}:${edge.from}:${label}` })
  }
  return (
    <Stack gap="sm">
      <div className="flows-panel-head">
        <h3 className="flows-label">{edge.kind === 'branch' ? 'Branch' : 'Edge'}</h3>
      </div>
      <Text>
        <Mono>{edge.from}</Mono> → <Mono>{edge.to}</Mono>
      </Text>
      <Field
        label="Label"
        hint={
          edge.kind === 'branch'
            ? 'The branch name; its path must come back to the node by an edge.'
            : `The outcome it follows. ${edge.from} leaves by ${offered.join(', ')}; default catches the rest.`
        }
        error={error}
      >
        {({ id, describedBy }) => (
          <div className="flows-inline">
            <Input
              id={id}
              aria-describedby={describedBy}
              value={label}
              list={`labels-${edge.id}`}
              invalid={error !== null}
              onChange={(event) => setLabel(event.target.value.trim())}
              onKeyDown={(event) => {
                if (event.key === 'Enter') relabel()
              }}
            />
            <datalist id={`labels-${edge.id}`}>
              {offered.map((l) => (
                <option key={l} value={l} />
              ))}
            </datalist>
            <Button size="sm" disabled={label === edge.label || error !== null} onClick={relabel}>
              Save
            </Button>
          </div>
        )}
      </Field>
      <div className="flows-panel-actions">
        <Button size="sm" variant="ghost" onClick={() => onSelect({ kind: 'node', id: edge.from })}>
          Select {edge.from}
        </Button>
        <Button size="sm" icon="trash-2" variant="danger" onClick={() => onDelete({ kind: 'edge', id: edge.id })}>
          Delete edge
        </Button>
      </div>
    </Stack>
  )
}
