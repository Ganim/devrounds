import { type ReactNode, useId, useState } from 'react'
import type { CatalogFieldJson, CatalogJobTypeJson, CatalogValueJson, FlowCatalogJson } from '../../data/contract.ts'
import { Button, Field, IconButton, Input, Select, Text, Textarea, Toggle } from '../../ui/index.ts'
import { type Doc, templateHints } from './flows.ts'

// The inspector's form controls, one per shape of the node catalog (control-plane flows/catalog.ts CatalogValue): a
// field shows the control its shape needs, with the schema's help and the templates it may read, so a field added to
// a node kind on the server shows here without a change. Lists of objects (a branch's cases) and maps of objects (a
// park's questions) get row editors instead of raw JSON; only a shape the catalog marks `json` falls back to JSON.

export type FieldContext = {
  doc: Doc
  catalog: FlowCatalogJson
  // The flows of the project, for a pull_request's flow.
  flows: string[]
  // The job type the node runs, if any: its job_env and prompt inputs are offered as names.
  jobType: CatalogJobTypeJson | undefined
}

type Props = {
  field: CatalogFieldJson
  value: unknown
  ctx: FieldContext
  error?: string | null
  // The object the field belongs to (a list of keys reads its sibling map).
  siblings?: Record<string, unknown>
  onChange: (value: unknown) => void
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/** Whether the inspector draws the field as a control: `next` and `branches` are edges on the canvas, a const is set. */
export function hasControl(field: CatalogFieldJson): boolean {
  const v = field.value
  if (v.type === 'text' && v.const !== undefined) return false
  return !(v.type === 'map' && v.of.type === 'text' && v.of.references === 'node')
}

/** A new value of `value`'s shape: a const as itself, objects with their required fields, the rest empty. */
function blank(value: CatalogValueJson): unknown {
  switch (value.type) {
    case 'text':
      return value.const ?? ''
    case 'choice':
      return value.options[0]
    case 'integer':
    case 'number':
      return value.minimum ?? 0
    case 'boolean':
      return false
    case 'literal':
      return ''
    case 'list':
      return []
    case 'map':
      return {}
    case 'object':
      return Object.fromEntries(value.fields.filter((f) => f.required).map((f) => [f.name, blank(f.value)]))
    default:
      return null
  }
}

/** `obj` with field `name` set; undefined removes it. */
const withField = (obj: Record<string, unknown>, name: string, value: unknown) => {
  const out = { ...obj }
  if (value === undefined) delete out[name]
  else out[name] = value
  return out
}

/** One field of a node, an object or the document, as its catalog shape says. */
export function CatalogField({ field, value, ctx, error = null, siblings = {}, onChange }: Props) {
  const shape = field.value
  if (!hasControl(field)) return null
  const empty = field.required ? blank(shape) : undefined
  if (shape.type === 'boolean') {
    return (
      <div className="flows-field-bool">
        <Toggle label={field.name} checked={value === true} onChange={(on) => onChange(on ? true : undefined)} />
        {field.help ? (
          <Text small muted>
            {field.help}
          </Text>
        ) : null}
      </div>
    )
  }
  if (shape.type === 'list' || shape.type === 'map' || shape.type === 'object') {
    return (
      <Group field={field} error={error}>
        <Compound
          shape={shape}
          field={field}
          value={value}
          ctx={ctx}
          siblings={siblings}
          empty={empty}
          onChange={onChange}
        />
      </Group>
    )
  }
  return (
    <Field label={labelOf(field)} hint={field.help ?? undefined} error={error}>
      {({ id, describedBy }) => (
        <>
          <Scalar
            id={id}
            describedBy={describedBy}
            shape={shape}
            value={value}
            invalid={error !== null}
            ctx={ctx}
            onChange={(v) => onChange(v === undefined ? empty : v)}
          />
          {field.templates && shape.type === 'text' ? (
            <TemplateChips
              hints={templateHints(field.templates, ctx.doc)}
              onPick={(t) => onChange(`${typeof value === 'string' ? value : ''}${t}`)}
            />
          ) : null}
        </>
      )}
    </Field>
  )
}

const labelOf = (field: CatalogFieldJson) => (field.required ? field.name : `${field.name} (optional)`)

function Group({ field, error, children }: { field: CatalogFieldJson; error: string | null; children: ReactNode }) {
  return (
    <fieldset className="flows-group">
      <legend className="dr-field__label">{labelOf(field)}</legend>
      {children}
      {error || field.help ? (
        <div className={error ? 'dr-field__message is-error' : 'dr-field__message'}>{error || field.help}</div>
      ) : null}
    </fieldset>
  )
}

function TemplateChips({ hints, onPick }: { hints: string[]; onPick: (template: string) => void }) {
  return (
    <div className="flows-templates">
      {hints.map((t) => (
        <button key={t} type="button" className="flows-template" onClick={() => onPick(t)} title={`Append ${t}`}>
          {t}
        </button>
      ))}
    </div>
  )
}

type ScalarProps = {
  id?: string
  describedBy?: string
  shape: CatalogValueJson
  value: unknown
  invalid?: boolean
  ctx: FieldContext
  label?: string
  onChange: (value: unknown) => void
}

// A text, choice, number or literal control; '' clears the value (undefined).
function Scalar({ id, describedBy, shape, value, invalid, ctx, label, onChange }: ScalarProps) {
  const common = { id, 'aria-describedby': describedBy, 'aria-label': label }
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
  const options = (keys: string[]) => [
    { value: '', label: '(none)' },
    ...(text === '' || keys.includes(text) ? [] : [{ value: text, label: text }]),
    ...keys.map((k) => ({ value: k, label: k })),
  ]
  switch (shape.type) {
    case 'choice':
      return (
        <Select
          {...common}
          value={text}
          options={options(shape.options)}
          onChange={(e) => onChange(e.target.value || undefined)}
        />
      )
    case 'integer':
    case 'number':
      return (
        <Input
          {...common}
          inputMode={shape.type === 'integer' ? 'numeric' : 'decimal'}
          invalid={invalid}
          value={text}
          placeholder={shape.minimum === undefined ? undefined : `${shape.minimum}–${shape.maximum ?? '…'}`}
          onChange={(e) => {
            const typed = e.target.value.trim()
            const n = Number(typed)
            // A value that is not a number is sent as typed, so the plan names the problem.
            onChange(typed === '' ? undefined : Number.isFinite(n) ? n : typed)
          }}
        />
      )
    case 'literal':
      return <LiteralInput {...common} value={value} onChange={onChange} />
    case 'text': {
      if (shape.references === 'job_type' || shape.references === 'node') {
        const keys =
          shape.references === 'job_type' ? ctx.catalog.jobTypes.map((jt) => jt.key) : Object.keys(ctx.doc.nodes)
        return (
          <Select
            {...common}
            value={text}
            options={options(keys)}
            onChange={(e) => onChange(e.target.value || undefined)}
          />
        )
      }
      const listId = shape.references === 'flow' && id ? `${id}-flows` : undefined
      return (
        <>
          <Input
            {...common}
            invalid={invalid}
            value={text}
            list={listId}
            maxLength={shape.maxLength}
            onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
          />
          {listId ? (
            <datalist id={listId}>
              {ctx.flows.map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
          ) : null}
        </>
      )
    }
    default:
      return <JsonInput {...common} value={value} onChange={onChange} />
  }
}

type LiteralKind = 'text' | 'number' | 'true' | 'false' | 'null'
const kindOfLiteral = (v: unknown): LiteralKind =>
  typeof v === 'number' ? 'number' : v === true ? 'true' : v === false ? 'false' : v === null ? 'null' : 'text'

// A value compared as it is: its kind picks how the text is read (a branch case's `equals`, an answer's enum).
function LiteralInput({
  value,
  onChange,
  ...common
}: {
  value: unknown
  onChange: (v: unknown) => void
  id?: string
  'aria-label'?: string
  'aria-describedby'?: string
}) {
  const kind = kindOfLiteral(value)
  const [text, setText] = useState(kind === 'text' || kind === 'number' ? String(value ?? '') : '')
  const read = (k: LiteralKind, t: string): unknown =>
    k === 'number'
      ? Number.isFinite(Number(t)) && t.trim() !== ''
        ? Number(t)
        : t
      : k === 'true'
        ? true
        : k === 'false'
          ? false
          : k === 'null'
            ? null
            : t
  return (
    <div className="flows-inline">
      <Select
        aria-label="Value kind"
        value={kind}
        options={['text', 'number', 'true', 'false', 'null'].map((k) => ({ value: k, label: k }))}
        onChange={(e) => onChange(read(e.target.value as LiteralKind, text))}
      />
      {kind === 'text' || kind === 'number' ? (
        <Input
          {...common}
          inputMode={kind === 'number' ? 'decimal' : undefined}
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            onChange(read(kind, e.target.value))
          }}
        />
      ) : null}
    </div>
  )
}

// JSON typed as text and parsed back; the text stays as typed, so an unfinished value does not reset the box.
function JsonInput({ value, onChange, ...common }: { value: unknown; onChange: (v: unknown) => void; id?: string }) {
  const [text, setText] = useState(() => (value === undefined ? '' : JSON.stringify(value, null, 2)))
  let bad = false
  try {
    if (text.trim() !== '') JSON.parse(text)
  } catch {
    bad = true
  }
  return (
    <Textarea
      {...common}
      mono
      rows={4}
      invalid={bad}
      value={text}
      onChange={(e) => {
        setText(e.target.value)
        try {
          onChange(e.target.value.trim() === '' ? undefined : JSON.parse(e.target.value))
        } catch {
          // Kept as typed; the document keeps the last value that parsed.
        }
      }}
    />
  )
}

type CompoundProps = {
  shape: Extract<CatalogValueJson, { type: 'list' | 'map' | 'object' }>
  field: CatalogFieldJson
  value: unknown
  ctx: FieldContext
  siblings: Record<string, unknown>
  empty: unknown
  onChange: (value: unknown) => void
}

function Compound({ shape, field, value, ctx, siblings, empty, onChange }: CompoundProps) {
  if (shape.type === 'object') {
    if (!isObject(value)) {
      return (
        <Button size="sm" icon="plus" onClick={() => onChange(blank(shape))}>
          Add {field.name}
        </Button>
      )
    }
    return (
      <div className="flows-object">
        {shape.fields.map((f) => (
          <CatalogField
            key={f.name}
            field={f}
            value={value[f.name]}
            ctx={ctx}
            siblings={value}
            onChange={(v) => onChange(withField(value, f.name, v))}
          />
        ))}
        {field.required ? null : (
          <Button size="sm" icon="trash-2" variant="ghost" onClick={() => onChange(undefined)}>
            Remove {field.name}
          </Button>
        )}
      </div>
    )
  }
  if (shape.type === 'list') {
    const items = Array.isArray(value) ? value : []
    const set = (next: unknown[]) => onChange(next.length === 0 ? empty : next)
    if (shape.keysOf !== undefined) {
      const keys = Object.keys(isObject(siblings[shape.keysOf]) ? (siblings[shape.keysOf] as object) : {})
      if (keys.length === 0)
        return (
          <Text small muted>
            Add {shape.keysOf} first.
          </Text>
        )
      return (
        <div className="flows-chips">
          {keys.map((k) => (
            <Toggle
              key={k}
              label={k}
              checked={items.includes(k)}
              onChange={(on) => set(on ? [...items, k] : items.filter((i) => i !== k))}
            />
          ))}
        </div>
      )
    }
    return (
      <Rows
        count={items.length}
        noun={field.name === 'cases' ? 'case' : 'item'}
        onAdd={() => set([...items, blank(shape.of)])}
        onRemove={(i) => set(items.filter((_, j) => j !== i))}
        onUp={(i) => set(items.map((item, j) => (j === i - 1 ? items[i] : j === i ? items[i - 1] : item)))}
        render={(i) => (
          <Item
            shape={shape.of}
            label={`${field.name} ${i + 1}`}
            value={items[i]}
            ctx={ctx}
            templates={field.templates}
            onChange={(v) => set(items.map((item, j) => (j === i ? v : item)))}
          />
        )}
      />
    )
  }
  return <MapRows shape={shape} field={field} value={value} ctx={ctx} empty={empty} onChange={onChange} />
}

// One item of a list or one value of a map: a nested object's fields, or a single control.
function Item({
  shape,
  label,
  value,
  ctx,
  templates,
  onChange,
}: {
  shape: CatalogValueJson
  label: string
  value: unknown
  ctx: FieldContext
  templates: CatalogFieldJson['templates']
  onChange: (value: unknown) => void
}) {
  if (shape.type === 'object') {
    const obj = isObject(value) ? value : {}
    return (
      <div className="flows-object">
        {shape.fields.map((f) => (
          <CatalogField
            key={f.name}
            field={f}
            value={obj[f.name]}
            ctx={ctx}
            siblings={obj}
            onChange={(v) => onChange(withField(obj, f.name, v))}
          />
        ))}
      </div>
    )
  }
  return (
    <div className="flows-item">
      <Scalar shape={shape} value={value} ctx={ctx} label={label} onChange={(v) => onChange(v ?? '')} />
      {templates && shape.type === 'text' ? (
        <TemplateChips
          hints={templateHints(templates, ctx.doc)}
          onPick={(t) => onChange(`${typeof value === 'string' ? value : ''}${t}`)}
        />
      ) : null}
    </div>
  )
}

function Rows({
  count,
  noun,
  onAdd,
  onRemove,
  onUp,
  render,
}: {
  count: number
  noun: string
  onAdd: () => void
  onRemove: (i: number) => void
  onUp?: (i: number) => void
  render: (i: number) => ReactNode
}) {
  // Items have no id of their own: each row gets one here, moved with it, so a row's inputs keep their state.
  const [ids, setIds] = useState(() => Array.from({ length: count }, newRowId))
  const shown = ids.length === count ? ids : [...ids, ...Array.from({ length: count }, newRowId)].slice(0, count)
  return (
    <div className="flows-rows">
      {shown.map((rowId, i) => (
        <div key={rowId} className="flows-row">
          <div className="flows-row__body">{render(i)}</div>
          <div className="flows-row__actions">
            {onUp && i > 0 ? (
              <IconButton
                icon="arrow-up"
                size="sm"
                variant="ghost"
                label="Move up"
                onClick={() => {
                  setIds(shown.map((id, j) => (j === i - 1 ? shown[i] : j === i ? shown[i - 1] : id)))
                  onUp(i)
                }}
              />
            ) : null}
            <IconButton
              icon="x"
              size="sm"
              variant="ghost"
              label={`Remove ${noun}`}
              onClick={() => {
                setIds(shown.filter((_, j) => j !== i))
                onRemove(i)
              }}
            />
          </div>
        </div>
      ))}
      <Button
        size="sm"
        icon="plus"
        onClick={() => {
          setIds([...shown, newRowId()])
          onAdd()
        }}
      >
        Add {noun}
      </Button>
    </div>
  )
}

let rowCount = 0
const newRowId = () => `row-${++rowCount}`

// The names a map of the node's job type may hold: env names its job_env allows, inputs its prompt reads.
function suggestedKeys(field: CatalogFieldJson, ctx: FieldContext): string[] {
  if (field.name === 'env') return ctx.jobType?.jobEnv ?? []
  if (field.name === 'input') return ctx.jobType?.inputs ?? []
  return []
}

// A map edited as rows of a name and a value. Rows are local, so a name being typed (or empty, or the same as
// another) does not lose its row; the document gets the rows with a name, the first of a repeated name winning.
function MapRows({
  shape,
  field,
  value,
  ctx,
  empty,
  onChange,
}: {
  shape: Extract<CatalogValueJson, { type: 'map' }>
  field: CatalogFieldJson
  value: unknown
  ctx: FieldContext
  empty: unknown
  onChange: (value: unknown) => void
}) {
  type Row = { id: string; name: string; value: unknown }
  const [rows, setRows] = useState<Row[]>(() =>
    Object.entries(isObject(value) ? value : {}).map(([name, v]) => ({ id: newRowId(), name, value: v })),
  )
  const listId = useId()
  const push = (next: Row[]) => {
    setRows(next)
    const out: Record<string, unknown> = {}
    for (const row of next) if (row.name !== '' && !Object.hasOwn(out, row.name)) out[row.name] = row.value
    onChange(Object.keys(out).length === 0 ? empty : out)
  }
  const keyPattern = new RegExp(shape.keyPattern)
  const suggested = suggestedKeys(field, ctx).filter((k) => !rows.some((row) => row.name === k))
  const isText = shape.of.type === 'text'
  return (
    <div className="flows-rows">
      {rows.map((row) => (
        <div key={row.id} className="flows-row">
          <div className={isText ? 'flows-row__body flows-row__pair' : 'flows-row__body'}>
            <Input
              aria-label={`${field.name} name`}
              placeholder="name"
              value={row.name}
              list={listId}
              invalid={row.name !== '' && !keyPattern.test(row.name)}
              onChange={(e) => push(rows.map((r) => (r === row ? { ...r, name: e.target.value.trim() } : r)))}
            />
            <Item
              shape={shape.of}
              label={`${field.name} ${row.name}`}
              value={row.value}
              ctx={ctx}
              templates={field.templates}
              onChange={(v) => push(rows.map((r) => (r === row ? { ...r, value: v } : r)))}
            />
          </div>
          <div className="flows-row__actions">
            <IconButton
              icon="x"
              size="sm"
              variant="ghost"
              label={`Remove ${row.name || 'row'}`}
              onClick={() => push(rows.filter((r) => r !== row))}
            />
          </div>
        </div>
      ))}
      <datalist id={listId}>
        {suggested.map((k) => (
          <option key={k} value={k} />
        ))}
      </datalist>
      <div className="flows-chips">
        <Button
          size="sm"
          icon="plus"
          onClick={() => push([...rows, { id: newRowId(), name: '', value: blank(shape.of) }])}
        >
          Add {field.name === 'properties' ? 'question' : 'entry'}
        </Button>
        {suggested.map((k) => (
          <Button
            key={k}
            size="sm"
            variant="ghost"
            icon="plus"
            onClick={() =>
              push([
                ...rows,
                { id: newRowId(), name: k, value: field.name === 'input' ? `{{input.${k}}}` : blank(shape.of) },
              ])
            }
          >
            {k}
          </Button>
        ))}
      </div>
    </div>
  )
}
