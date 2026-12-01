import { type FormEvent, useRef, useState } from 'react'
import type { FlowDocumentJson, PlanVersionJson, TaskView, TriageItemJson } from '../../data/contract.ts'
import { attachmentUrl, useTriageWrites, useWorkWrites } from '../../data/work.ts'
import {
  Badge,
  Banner,
  Button,
  Dialog,
  Field,
  IconButton,
  Input,
  Mono,
  Select,
  Text,
  Textarea,
  Time,
  useToast,
} from '../../ui/index.ts'
import { refusal, useFlowInput } from './WorkForms.tsx'
import { awaitsAnswers, flowRunTone, ITEM_KINDS, isImage, missingLink, TRIAGE_FLOW } from './work.ts'

// The triage side of the board-task modal (P5-T29): what the task is and the files dropped on it (task column), the
// triager's plan versions (plan column), its questions with a person's answers, asking the triager again and promote
// (questions column). Every rule is the server's (planning/triage.ts); the forms only spare a click it would refuse.

// planning/triage.ts MAX_ATTACHMENT_BYTES: checked here too, so a big file is refused before it uploads.
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024

const base64Of = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader()
    // A data URL: `data:<type>;base64,<bytes>`.
    reader.onload = () => resolve(String(reader.result).slice(String(reader.result).indexOf(',') + 1))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })

const sizeOf = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / 1048576).toFixed(1)} MB`

/** The task column's triage part: the item's kind and its attachments (images shown, anything else a download). */
export function TriageFacts({ task, item }: { task: string; item: TriageItemJson | null }) {
  const { setKind, attach, detach } = useTriageWrites(task)
  const toast = useToast()
  const picker = useRef<HTMLInputElement>(null)
  const send = async (write: () => Promise<unknown>, done?: string) => {
    try {
      await write()
      if (done) toast({ text: done, tone: 'ok' })
    } catch (err) {
      toast({ text: refusal(err), tone: 'danger' })
    }
  }
  const upload = async (files: FileList | null) => {
    for (const file of Array.from(files ?? [])) {
      if (file.size === 0 || file.size > MAX_ATTACHMENT_BYTES) {
        toast({ text: `${file.name} is ${sizeOf(file.size)}; a file must be 1 byte to 5 MB.`, tone: 'danger' })
        continue
      }
      const content = await base64Of(file)
      await send(
        () => attach.write({ name: file.name, mediaType: file.type || 'application/octet-stream', content }),
        `${file.name} attached.`,
      )
    }
    if (picker.current) picker.current.value = ''
  }
  return (
    <>
      <Field label="Kind">
        {({ id }) => (
          <Select
            id={id}
            size="sm"
            value={item?.itemKind ?? ''}
            disabled={item === null || setKind.pending}
            onChange={(e) => void send(() => setKind.write({ itemKind: e.target.value || null }))}
            options={[{ value: '', label: '(not set)' }, ...ITEM_KINDS.map((k) => ({ value: k, label: k }))]}
          />
        )}
      </Field>
      <h3 className="work-col__title">Attachments</h3>
      {item && item.attachments.length > 0 ? (
        <ul className="work-files" aria-label="Attachments">
          {item.attachments.map((a) => (
            <li key={a.id} className="work-file">
              {isImage(a.mediaType) ? (
                <a href={attachmentUrl(task, a.id)} target="_blank" rel="noreferrer">
                  <img className="work-file__image" src={attachmentUrl(task, a.id)} alt={a.name} loading="lazy" />
                </a>
              ) : null}
              <span className="work-file__row">
                <a className="work-wrap" href={attachmentUrl(task, a.id)} download={a.name}>
                  {a.name}
                </a>
                <Text as="span" small muted>
                  {sizeOf(a.size)} · {a.createdBy}
                </Text>
                <IconButton
                  size="sm"
                  icon="x"
                  label={`Remove ${a.name}`}
                  disabled={detach.pending}
                  onClick={() => void send(() => detach.write({ id: a.id }), `${a.name} removed.`)}
                />
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <Text small muted>
          No files. Screenshots and logs dropped here are what the triager reads with the task.
        </Text>
      )}
      <input
        ref={picker}
        className="work-file-input"
        type="file"
        multiple
        aria-label="Attach files"
        onChange={(e) => void upload(e.target.files)}
      />
      <div className="work-actions">
        <Button
          size="sm"
          icon="paperclip"
          disabled={item === null || attach.pending}
          onClick={() => picker.current?.click()}
        >
          Attach files
        </Button>
      </div>
    </>
  )
}

/**
 * The plan and questions columns of a task no delivery run picked up yet. `triageInputs` is null when the project has
 * no triage flow: plans are then written by people (`devrounds triage plan`) and nobody can be asked.
 */
export function TriageColumns({
  task,
  item,
  flow,
  doc,
  inputs,
  triageInputs,
}: {
  task: TaskView
  item: TriageItemJson
  flow: string
  doc: FlowDocumentJson | null
  inputs: string[]
  triageInputs: string[] | null
}) {
  const [picked, setPicked] = useState<number | null>(null)
  const plan = item.plans.find((p) => p.version === picked) ?? item.plans[0]
  const newest = item.plans[0]
  const working = item.run?.state === 'running'
  return (
    <>
      <section className="work-col" aria-label="Plan">
        <h3 className="work-col__title">Plan</h3>
        {item.plans.length > 1 ? (
          <Field label="Version">
            {({ id }) => (
              <Select
                id={id}
                size="sm"
                value={String(plan?.version ?? '')}
                onChange={(e) => setPicked(Number(e.target.value))}
                options={item.plans.map((p) => ({
                  value: String(p.version),
                  label: `v${p.version} · ${p.writtenBy}${p.version === newest?.version ? ' · newest' : ''}`,
                }))}
              />
            )}
          </Field>
        ) : null}
        {item.run ? (
          <span className="work-chips">
            <Badge tone={flowRunTone(item.run.state)} dot>
              {TRIAGE_FLOW} {item.run.state}
            </Badge>
            <a href={`#/flows?${new URLSearchParams({ flow: TRIAGE_FLOW, mode: 'observe', run: item.run.id })}`}>
              <Text as="span" small muted>
                started <Time at={item.run.startedAt} />
              </Text>
            </a>
          </span>
        ) : null}
        {item.run?.state === 'parked' ? <Banner tone="warn">{item.run.reason ?? 'The triager parked.'}</Banner> : null}
        {plan ? (
          <PlanBody plan={plan} />
        ) : (
          <Text muted>
            {working
              ? 'The triager is reading the task; its plan and questions show here.'
              : triageInputs
                ? 'No plan yet. Ask the triager for one.'
                : 'No plan yet, and no triage flow in this project: write one with devrounds triage plan.'}
          </Text>
        )}
      </section>
      <section className="work-col" aria-label="Questions">
        <h3 className="work-col__title">Questions</h3>
        {plan && newest ? (
          <Questions key={plan.version} task={task.key} plan={plan} newest={plan.version === newest.version} />
        ) : (
          <Text small muted>
            The triager's questions show here; each answer sent starts its next turn.
          </Text>
        )}
        <h3 className="work-col__title">Actions</h3>
        {triageInputs ? <AskTriager task={task.key} inputs={triageInputs} working={working} /> : null}
        <Promote task={task} item={item} flow={flow} doc={doc} inputs={inputs} />
      </section>
    </>
  )
}

function PlanBody({ plan }: { plan: PlanVersionJson }) {
  return (
    <>
      <span className="work-chips">
        <Badge tone={plan.acceptedBy ? 'ok' : 'neutral'}>v{plan.version}</Badge>
        <Text as="span" small muted>
          {plan.writtenBy} ({plan.writtenByKind}) · <Time at={plan.createdAt} />
        </Text>
        {plan.acceptedBy ? (
          <Badge tone="ok" dot>
            accepted by {plan.acceptedBy}
          </Badge>
        ) : null}
      </span>
      <Text as="div" small>
        <span className="work-text">{plan.body}</span>
      </Text>
    </>
  )
}

/** The questions of `plan`, with one answer field each when it is the newest version and nobody answered yet. */
function Questions({ task, plan, newest }: { task: string; plan: PlanVersionJson; newest: boolean }) {
  const { answer } = useTriageWrites(task)
  const toast = useToast()
  const [typed, setTyped] = useState<string[]>(() => plan.questions.map(() => ''))
  if (plan.questions.length === 0)
    return (
      <Text small muted>
        v{plan.version} asks nothing.
      </Text>
    )
  const open = newest && awaitsAnswers(plan)
  const ready = typed.every((t) => t.trim() !== '')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    try {
      const r = await answer.write({ version: plan.version, answers: typed.map((t) => t.trim()) })
      toast({ text: r.run ? 'Answers sent; the triager is on it.' : 'Answers kept.', tone: 'ok' })
    } catch (err) {
      toast({ text: refusal(err), tone: 'danger' })
    }
  }
  return (
    <form className="work-form" onSubmit={submit} aria-label="Answers">
      <ol className="work-questions">
        {/* A plan version never edits its questions, so a question's position is its identity. */}
        {plan.questions
          .map((q, n) => ({ q, i: n }))
          .map(({ q, i }) => (
            <li key={i} className="work-question">
              <span className="work-text">{q}</span>
              {open ? (
                <Textarea
                  aria-label={`Answer ${i + 1}`}
                  rows={2}
                  maxLength={4000}
                  value={typed[i] ?? ''}
                  onChange={(e) => setTyped((t) => t.map((v, j) => (j === i ? e.target.value : v)))}
                />
              ) : plan.answers ? (
                <Text as="div" small muted>
                  <span className="work-text">{plan.answers[i]}</span>
                </Text>
              ) : null}
            </li>
          ))}
      </ol>
      {plan.answeredBy ? (
        <Text small muted>
          Answered by {plan.answeredBy}
          {plan.answeredAt ? (
            <>
              {' '}
              <Time at={plan.answeredAt} />
            </>
          ) : null}
          .
        </Text>
      ) : null}
      {open ? (
        <div className="work-actions">
          <Button type="submit" variant="primary" icon="reply" disabled={!ready || answer.pending}>
            Send answers
          </Button>
        </div>
      ) : !newest && !plan.answers ? (
        <Text small muted>
          A newer version replaced this one; answer that.
        </Text>
      ) : null}
    </form>
  )
}

/** Starts a triage turn (`devrounds flow run triage --task <task>`): the triager reads the task and writes a plan. */
function AskTriager({ task, inputs, working }: { task: string; inputs: string[]; working: boolean }) {
  const { start } = useWorkWrites()
  const toast = useToast()
  const input = useFlowInput(inputs)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    try {
      await start.write({ flow: TRIAGE_FLOW, task, input: input.values })
      input.remember(input.values)
      toast({ text: `The triager is reading ${task}.`, tone: 'ok' })
    } catch (err) {
      toast({ text: refusal(err), tone: 'danger' })
    }
  }
  return (
    <form className="work-form" onSubmit={submit} aria-label="Ask the triager">
      {working ? null : input.fields}
      <div className="work-actions">
        <Button
          type="submit"
          icon="message-square"
          disabled={working || !input.ready || start.pending}
          title={working ? 'A triage run is working on it.' : undefined}
        >
          Ask the triager
        </Button>
      </div>
    </form>
  )
}

/**
 * Promote (`devrounds triage promote`): accepts the newest plan and starts the delivery flow, in one write. A flow
 * with requires_link needs the task linked to an issue of that kind, so the dialog asks for its ref when it has none.
 */
function Promote({
  task,
  item,
  flow,
  doc,
  inputs,
}: {
  task: TaskView
  item: TriageItemJson
  flow: string
  doc: FlowDocumentJson | null
  inputs: string[]
}) {
  const [open, setOpen] = useState(false)
  const pending = awaitsAnswers(item.plans[0])
  return (
    <>
      <div className="work-actions">
        <Button
          variant="primary"
          icon="play"
          disabled={item.run?.state === 'running'}
          title={item.run?.state === 'running' ? 'The triager is still working on it.' : undefined}
          onClick={() => setOpen(true)}
        >
          Promote
        </Button>
      </div>
      <Text small muted>
        {pending
          ? 'The newest plan still has open questions; promoting accepts it as it is.'
          : `Accepts the newest plan and starts ${flow}.`}
      </Text>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={`Promote ${task.key}`}
        subtitle={item.plans[0] ? `Accepts plan v${item.plans[0].version} and starts ${flow}.` : `Starts ${flow}.`}
      >
        {open ? (
          <PromoteForm
            task={task}
            flow={flow}
            inputs={inputs}
            linkKind={missingLink(doc, task)}
            onDone={() => setOpen(false)}
          />
        ) : null}
      </Dialog>
    </>
  )
}

function PromoteForm({
  task,
  flow,
  inputs,
  linkKind,
  onDone,
}: {
  task: TaskView
  flow: string
  inputs: string[]
  linkKind: string | null
  onDone: () => void
}) {
  const { promote } = useTriageWrites(task.key)
  const toast = useToast()
  const input = useFlowInput(inputs)
  const [ref, setRef] = useState('')
  const ready = input.ready && (linkKind === null || ref.trim() !== '')
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    try {
      const r = await promote.write({
        flow,
        input: input.values,
        ...(linkKind ? { link: { kind: linkKind, ref: ref.trim() } } : {}),
      })
      input.remember(input.values)
      toast({ text: `${task.key} promoted; ${r.run.flow} started.`, tone: 'ok' })
      onDone()
    } catch (err) {
      toast({ text: refusal(err), tone: 'danger' })
    }
  }
  return (
    <form className="work-form" onSubmit={submit} aria-label="Promote">
      {linkKind ? (
        <Field
          label={`${linkKind} issue`}
          hint={`${flow} works from an issue (requires_link: ${linkKind}); the task is linked to it first.`}
        >
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              value={ref}
              autoFocus
              onChange={(e) => setRef(e.target.value)}
            />
          )}
        </Field>
      ) : null}
      {input.fields}
      <div className="work-actions">
        <Button type="submit" variant="primary" icon="play" disabled={!ready || promote.pending}>
          Promote and start {flow}
        </Button>
      </div>
      <Text small muted>
        Runs as <Mono>devrounds triage promote {task.key}</Mono>.
      </Text>
    </form>
  )
}
