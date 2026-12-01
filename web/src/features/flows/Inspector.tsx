import { useState } from 'react'
import type { FlowPlanJson, JobTypeSummaryJson } from '../../data/contract.ts'
import {
  Badge,
  Banner,
  Button,
  type EditorSelection,
  Field,
  Input,
  Mono,
  Select,
  Stack,
  Text,
  Textarea,
  Toggle,
} from '../../ui/index.ts'
import {
  type Doc,
  type DocEdge,
  edgesOf,
  findEdge,
  issueTarget,
  labelsOf,
  type NodeDoc,
  relabelEdge,
  renameNode,
  setField,
} from './flows.ts'

// How the inspector edits each field of a node kind (flows/document.ts NODE_SCHEMAS). `next` and join/race `branches`
// are edges, drawn on the canvas, so they are not fields here.
type FieldKind = 'text' | 'number' | 'bool' | 'jobType' | 'lines' | 'pairs' | 'json'
type FieldSpec = { name: string; kind: FieldKind; hint?: string }

const MAX_VISITS: FieldSpec = { name: 'max_visits', kind: 'number', hint: 'Required on a node of a cycle.' }
const FIELDS: Record<string, FieldSpec[]> = {
  job: [
    { name: 'job_type', kind: 'jobType' },
    { name: 'cwd', kind: 'text', hint: 'Where the job runs; templates like {{input.cwd}} work.' },
    { name: 'args', kind: 'lines', hint: 'One argument per line.' },
    { name: 'env', kind: 'pairs', hint: 'NAME=value, one per line.' },
    { name: 'input', kind: 'pairs', hint: "An agent job type's prompt input: name=value, one per line." },
    { name: 'queue', kind: 'text' },
    { name: 'machine', kind: 'text' },
    MAX_VISITS,
  ],
  wait: [{ name: 'duration_s', kind: 'number', hint: 'Seconds.' }, { name: 'wake_on_fire', kind: 'bool' }, MAX_VISITS],
  branch: [
    { name: 'cases', kind: 'json', hint: 'A list of { field, equals, label }: the first match gives the label.' },
    MAX_VISITS,
  ],
  park: [
    { name: 'reason', kind: 'text' },
    { name: 'ask', kind: 'json', hint: 'Optional: what a person answers to resume (an object schema).' },
    MAX_VISITS,
  ],
  finish: [],
  join: [MAX_VISITS],
  race: [MAX_VISITS],
  pull_request: [
    { name: 'provider', kind: 'text', hint: 'The webhook source id of the code host.' },
    { name: 'repo', kind: 'text' },
    { name: 'number', kind: 'text' },
    { name: 'flow', kind: 'text', hint: 'Optional: a flow to start for the pull request.' },
    MAX_VISITS,
  ],
  cleanup: [
    { name: 'job_type', kind: 'jobType' },
    { name: 'cwd', kind: 'text' },
    { name: 'branch', kind: 'text' },
    { name: 'queue', kind: 'text' },
    MAX_VISITS,
  ],
}

const NODE_ID = /^[a-z][a-z0-9_-]{0,63}$/
const LABEL = /^[a-z][a-z0-9_-]{0,63}$/

type Props = {
  doc: Doc
  selected: EditorSelection
  jobTypes: JobTypeSummaryJson[]
  plan: FlowPlanJson | null
  planStale: boolean
  onEdit: (change: (d: Doc) => Doc) => void
  onSelect: (selection: EditorSelection) => void
  onDelete: (selection: NonNullable<EditorSelection>) => void
}

/**
 * The build mode's side panel: the selected node's fields, the selected edge's label, or the document's own fields
 * when nothing is selected. The plan's issue shows at the field it names; the plan itself is the server's.
 */
export function Inspector(props: Props) {
  const { doc, selected } = props
  const node = selected?.kind === 'node' ? doc.nodes[selected.id] : undefined
  const edge = selected?.kind === 'edge' ? findEdge(doc, selected.id) : undefined
  return (
    <Stack gap="md">
      <PlanState plan={props.plan} stale={props.planStale} onSelect={props.onSelect} doc={doc} />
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

function PlanState({
  plan,
  stale,
  doc,
  onSelect,
}: {
  plan: FlowPlanJson | null
  stale: boolean
  doc: Doc
  onSelect: (selection: EditorSelection) => void
}) {
  if (!plan) return <Text muted>Checking…</Text>
  const target = plan.issue ? issueTarget(plan.issue.path).node : null
  return (
    <div className="flows-plan-state" aria-live="polite">
      {plan.issue ? (
        <Banner tone="danger">
          <Mono>{plan.issue.path}</Mono> {plan.issue.reason}
          {target && target in doc.nodes ? (
            <>
              {' '}
              <Button size="sm" variant="ghost" onClick={() => onSelect({ kind: 'node', id: target })}>
                Show
              </Button>
            </>
          ) : null}
        </Banner>
      ) : (
        <Badge tone={plan.unchanged ? 'idle' : 'ok'} dot>
          {plan.unchanged
            ? 'Valid, no change'
            : `Valid, ${plan.changes.length} change${plan.changes.length === 1 ? '' : 's'}`}
        </Badge>
      )}
      {plan.warnings.map((w) => (
        <Banner key={w.path} tone="warn">
          <Mono>{w.path}</Mono> {w.reason}
        </Banner>
      ))}
      {stale ? (
        <Text small muted>
          Checking the latest edit…
        </Text>
      ) : null}
    </div>
  )
}

function DocumentPanel({ doc, plan, onEdit }: Props) {
  const nodes = Object.keys(doc.nodes)
  const issue = plan?.issue && !plan.issue.path.startsWith('/nodes/') ? plan.issue : null
  const errorAt = (path: string) => (issue?.path === path ? issue.reason : null)
  return (
    <Stack gap="sm">
      <h3 className="flows-label">Flow</h3>
      <Text small muted>
        Select a node or an edge to edit it.
      </Text>
      <Field label="Start" hint="The node a run begins at." error={errorAt('/start')}>
        {({ id, describedBy }) => (
          <Select
            id={id}
            aria-describedby={describedBy}
            value={doc.start}
            options={nodes.map((n) => ({ value: n, label: n }))}
            onChange={(event) => onEdit((d) => ({ ...d, start: event.target.value }))}
          />
        )}
      </Field>
      <Field
        label="Requires link"
        hint="Optional: a link kind the task must have before a run starts."
        error={errorAt('/requires_link')}
      >
        {({ id, describedBy }) => (
          <Input
            id={id}
            aria-describedby={describedBy}
            value={doc.requires_link ?? ''}
            onChange={(event) => {
              const value = event.target.value.trim()
              onEdit((d) => {
                const { requires_link: _, ...rest } = d
                return value === '' ? rest : { ...rest, requires_link: value }
              })
            }}
          />
        )}
      </Field>
    </Stack>
  )
}

function NodePanel({
  id,
  node,
  doc,
  jobTypes,
  plan,
  onEdit,
  onSelect,
  onDelete,
}: Props & { id: string; node: NodeDoc }) {
  const target = plan?.issue ? issueTarget(plan.issue.path) : null
  const issueHere = target?.node === id ? plan?.issue : null
  const errorAt = (field: string) => (issueHere && target?.field === field ? issueHere.reason : null)
  const fields = FIELDS[node.kind] ?? []
  const outgoing = edgesOf(doc).filter((e) => e.from === id)
  // An issue on the node itself, or on a field the inspector does not show (next, branches), shows above the fields.
  const shown = new Set(fields.map((f) => f.name))
  const nodeIssue = issueHere && !(target?.field && shown.has(target.field)) ? issueHere : null
  return (
    <Stack gap="sm">
      <div className="flows-panel-head">
        <h3 className="flows-label">Node</h3>
        <Badge mono>{node.kind}</Badge>
        {doc.start === id ? <Badge tone="info">start</Badge> : null}
      </div>
      {nodeIssue ? (
        <Banner tone="danger">
          <Mono>{nodeIssue.path}</Mono> {nodeIssue.reason}
        </Banner>
      ) : null}
      <RenameField id={id} doc={doc} onEdit={onEdit} onSelect={onSelect} />
      {fields.map((spec) => (
        <NodeField
          key={spec.name}
          spec={spec}
          value={node[spec.name]}
          jobTypes={jobTypes}
          error={errorAt(spec.name)}
          onChange={(value) => onEdit((d) => setField(d, id, spec.name, value))}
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

function NodeField({
  spec,
  value,
  jobTypes,
  error,
  onChange,
}: {
  spec: FieldSpec
  value: unknown
  jobTypes: JobTypeSummaryJson[]
  error: string | null
  onChange: (value: unknown) => void
}) {
  if (spec.kind === 'bool') {
    return <Toggle label={spec.name} checked={value === true} onChange={(on) => onChange(on ? true : undefined)} />
  }
  return (
    <Field label={spec.name} hint={spec.hint} error={error}>
      {({ id, describedBy }) => {
        const common = { id, 'aria-describedby': describedBy }
        switch (spec.kind) {
          case 'jobType': {
            const current = typeof value === 'string' ? value : ''
            const keys = jobTypes.map((jt) => jt.key)
            const options = [
              ...(keys.includes(current) ? [] : [{ value: current, label: current || '(none)' }]),
              ...keys.map((k) => ({ value: k, label: k })),
            ]
            return <Select {...common} value={current} options={options} onChange={(e) => onChange(e.target.value)} />
          }
          case 'number':
            return (
              <Input
                {...common}
                inputMode="numeric"
                invalid={error !== null}
                value={value === undefined ? '' : String(value)}
                onChange={(e) => {
                  const text = e.target.value.trim()
                  const n = Number(text)
                  // A value that is not a number is sent as typed, so the plan names the problem.
                  onChange(text === '' ? undefined : Number.isFinite(n) ? n : text)
                }}
              />
            )
          case 'text':
            return (
              <Input
                {...common}
                invalid={error !== null}
                value={typeof value === 'string' ? value : value === undefined ? '' : String(value)}
                onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
              />
            )
          default:
            return <CodecField common={common} kind={spec.kind} value={value} error={error} onChange={onChange} />
        }
      }}
    </Field>
  )
}

// Lines, pairs and JSON are typed as text and parsed back; the text is kept as typed, so a half-written line or an
// unfinished JSON value does not reset what is in the box.
function toText(kind: FieldKind, value: unknown): string {
  if (value === undefined) return ''
  if (kind === 'lines') return Array.isArray(value) ? value.join('\n') : JSON.stringify(value)
  if (kind === 'pairs' && value !== null && typeof value === 'object') {
    return Object.entries(value)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join('\n')
  }
  return JSON.stringify(value, null, 2)
}

function fromText(kind: FieldKind, text: string): { value: unknown } | { error: string } {
  if (text.trim() === '') return { value: undefined }
  if (kind === 'lines') return { value: text.split('\n').filter((line) => line !== '') }
  if (kind === 'pairs') {
    const pairs: Record<string, string> = {}
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      const at = line.indexOf('=')
      if (at < 1) return { error: `"${line}" is not name=value.` }
      pairs[line.slice(0, at).trim()] = line.slice(at + 1)
    }
    return { value: pairs }
  }
  try {
    return { value: JSON.parse(text) }
  } catch {
    return { error: 'Not valid JSON yet; the flow keeps the last valid value.' }
  }
}

function CodecField({
  common,
  kind,
  value,
  error,
  onChange,
}: {
  common: { id: string; 'aria-describedby': string | undefined }
  kind: FieldKind
  value: unknown
  error: string | null
  onChange: (value: unknown) => void
}) {
  const [text, setText] = useState(() => toText(kind, value))
  const parsed = fromText(kind, text)
  const local = 'error' in parsed ? parsed.error : null
  return (
    <>
      <Textarea
        {...common}
        mono
        rows={kind === 'json' ? 6 : 3}
        invalid={error !== null || local !== null}
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          const next = fromText(kind, e.target.value)
          if ('value' in next) onChange(next.value)
        }}
      />
      {local ? (
        <Text small muted>
          {local}
        </Text>
      ) : null}
    </>
  )
}

function EdgePanel({ edge, doc, onEdit, onSelect, onDelete }: Props & { edge: DocEdge }) {
  const offered = edge.kind === 'branch' ? [edge.label] : labelsOf(doc.nodes[edge.from])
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
