import { type FormEvent, useState } from 'react'
import type { ApiError } from '../../data/http.ts'
import { useMemberPref } from '../../data/resources.ts'
import { useWorkWrites } from '../../data/work.ts'
import { Button, Field, Input, Select, Text, Textarea, useToast } from '../../ui/index.ts'
import { ITEM_KINDS, TRIAGE_FLOW } from './work.ts'

/** The server's words for a refused write: code, text and hint, as the CLI prints them. */
export const refusal = (err: unknown): string => {
  const e = err as ApiError
  return [e.code, e.message, e.hint].filter(Boolean).join(' ')
}

// The run input a member typed last (`repo` for task-to-pr), offered again on the next start: the same few values go
// into every start, and they follow the member to every device.
const INPUT_PREF = 'work.input'

export function useFlowInput(names: string[]) {
  const saved = useMemberPref<Record<string, string>>(INPUT_PREF, {})
  const [typed, setTyped] = useState<Record<string, string>>({})
  const inputValue = (name: string) => typed[name] ?? saved.value[name] ?? ''
  return {
    values: Object.fromEntries(names.map((name) => [name, inputValue(name).trim()])),
    ready: names.every((name) => inputValue(name).trim() !== ''),
    // A pref that fails to save costs only the prefill next time; the start itself went through.
    remember: (values: Record<string, string>) => void saved.set({ ...saved.value, ...values }).catch(() => {}),
    fields: names.map((name) => (
      <Field key={name} label={name} hint={`{{input.${name}}} of the flow`}>
        {({ id, describedBy }) => (
          <Input
            id={id}
            aria-describedby={describedBy}
            value={inputValue(name)}
            onChange={(e) => setTyped((t) => ({ ...t, [name]: e.target.value }))}
          />
        )}
      </Field>
    )),
  }
}

/**
 * Starts the board's flow for `task` (`devrounds flow run <flow> --task <task> --input k=v`): one field per input the
 * flow's templates read. A refusal (DR322 no issue link, DR314 a run is live) shows the server's words.
 */
export function StartForm({
  task,
  flow,
  inputs,
  disabledWhy,
  onDone,
}: {
  task: string
  flow: string
  inputs: string[]
  disabledWhy?: string | null
  onDone?: () => void
}) {
  const { start } = useWorkWrites()
  const toast = useToast()
  const input = useFlowInput(inputs)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    try {
      await start.write({ flow, task, input: input.values })
      input.remember(input.values)
      toast({ text: `${flow} started for ${task}.`, tone: 'ok' })
      onDone?.()
    } catch (err) {
      toast({ text: refusal(err), tone: 'danger' })
    }
  }
  return (
    <form className="work-form" onSubmit={submit}>
      {disabledWhy ? null : input.fields}
      <div className="work-actions">
        <Button
          type="submit"
          variant="primary"
          icon="play"
          disabled={Boolean(disabledWhy) || !input.ready || start.pending}
          title={disabledWhy ?? undefined}
        >
          Start {flow}
        </Button>
      </div>
      {disabledWhy ? (
        <Text small muted>
          {disabledWhy}
        </Text>
      ) : null}
    </form>
  )
}

type Then = 'triage' | 'start' | 'none'

/**
 * Dispatch (cx-env's "play" on a Linear card, and an idea dropped in triage): opens the issue's T- task (`devrounds
 * task from-issue`; the open one when the issue already has one) or an unlinked one with its kind and description,
 * then asks the triager (the project's triage flow, P5-T29), starts the delivery flow, or leaves it in triage.
 * `triageInputs` is null when the project has no triage flow.
 */
export function DispatchForm({
  flow,
  inputs,
  triageInputs,
  linkKind,
  issue,
  onOpened,
}: {
  flow: string
  inputs: string[]
  triageInputs: string[] | null
  linkKind: string
  // An issue to open the task of, prefilled: the issue panel's "Start task" (`?new=<kind>&ref=<identifier>&title=<title>`).
  issue?: { kind: string; ref: string; title: string }
  onOpened: (task: string) => void
}) {
  const { openTask, start } = useWorkWrites()
  const toast = useToast()
  const [then, setThen] = useState<Then>(triageInputs ? 'triage' : 'start')
  const input = useFlowInput(then === 'start' ? inputs : then === 'triage' ? (triageInputs ?? []) : [])
  const [kind, setKind] = useState(issue?.kind ?? linkKind)
  const [ref, setRef] = useState(issue?.ref ?? '')
  const [title, setTitle] = useState(issue?.title ?? '')
  const [description, setDescription] = useState('')
  const [itemKind, setItemKind] = useState('')
  const pending = openTask.pending || start.pending
  const runFlow = then === 'triage' ? TRIAGE_FLOW : flow

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const link = ref.trim() === '' ? undefined : { kind: kind.trim(), ref: ref.trim() }
    let key: string
    try {
      const opened = await openTask.write({
        title: title.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(itemKind ? { itemKind } : {}),
        ...(link ? { link } : {}),
      })
      key = opened.key
      toast({
        text: opened.created ? `Opened ${key}.` : `${key} is already open for ${link?.kind} ${link?.ref}.`,
        tone: 'ok',
      })
    } catch (err) {
      toast({ text: refusal(err), tone: 'danger' })
      return
    }
    if (then !== 'none') {
      try {
        await start.write({ flow: runFlow, task: key, input: input.values })
        input.remember(input.values)
        toast({ text: `${runFlow} started for ${key}.`, tone: 'ok' })
      } catch (err) {
        toast({ text: `${key} opened, not started: ${refusal(err)}`, tone: 'danger' })
      }
    }
    onOpened(key)
  }

  return (
    <form className="work-form" onSubmit={submit}>
      <Field label="Issue tracker" hint="The link kind, as `task from-issue --kind` takes it.">
        {({ id, describedBy }) => (
          <Input id={id} aria-describedby={describedBy} value={kind} onChange={(e) => setKind(e.target.value)} />
        )}
      </Field>
      <Field label="Issue" hint="Its identifier, e.g. FLOWS-123. Empty: a task with no issue.">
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
      <Field label="Title">
        {({ id }) => <Input id={id} value={title} onChange={(e) => setTitle(e.target.value)} />}
      </Field>
      <Field label="Kind">
        {({ id }) => (
          <Select
            id={id}
            value={itemKind}
            onChange={(e) => setItemKind(e.target.value)}
            options={[{ value: '', label: '(not set)' }, ...ITEM_KINDS.map((k) => ({ value: k, label: k }))]}
          />
        )}
      </Field>
      <Field label="Description" hint="What the triager and the agent that delivers it read first.">
        {({ id, describedBy }) => (
          <Textarea
            id={id}
            aria-describedby={describedBy}
            rows={3}
            maxLength={10000}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        )}
      </Field>
      <Field label="Then">
        {({ id }) => (
          <Select
            id={id}
            value={then}
            onChange={(e) => setThen(e.target.value as Then)}
            options={[
              ...(triageInputs ? [{ value: 'triage', label: 'Ask the triager for a plan' }] : []),
              { value: 'start', label: `Start ${flow} now` },
              { value: 'none', label: 'Leave it in triage' },
            ]}
          />
        )}
      </Field>
      {input.fields}
      <div className="work-actions">
        <Button
          type="submit"
          variant="primary"
          icon={then === 'none' ? 'plus' : 'play'}
          disabled={title.trim() === '' || !input.ready || pending}
        >
          {then === 'triage' ? 'Open and ask' : then === 'start' ? 'Open and start' : 'Open task'}
        </Button>
      </div>
    </form>
  )
}
