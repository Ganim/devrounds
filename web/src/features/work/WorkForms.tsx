import { type FormEvent, useState } from 'react'
import type { ApiError } from '../../data/http.ts'
import { useMemberPref } from '../../data/resources.ts'
import { useWorkWrites } from '../../data/work.ts'
import { Button, Field, Input, Text, Toggle, useToast } from '../../ui/index.ts'

/** The server's words for a refused write: code, text and hint, as the CLI prints them. */
export const refusal = (err: unknown): string => {
  const e = err as ApiError
  return [e.code, e.message, e.hint].filter(Boolean).join(' ')
}

// The run input a member typed last (`repo` for task-to-pr), offered again on the next start: the same few values go
// into every start, and they follow the member to every device.
const INPUT_PREF = 'work.input'

function useFlowInput(names: string[]) {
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

/**
 * Dispatch from an issue (cx-env's "play" on a Linear card): opens the issue's T- task (`devrounds task from-issue`;
 * the open one when the issue already has one) or an unlinked one, then starts the flow on it unless told not to.
 */
export function DispatchForm({
  flow,
  inputs,
  linkKind,
  onOpened,
}: {
  flow: string
  inputs: string[]
  linkKind: string
  onOpened: (task: string) => void
}) {
  const { openTask, start } = useWorkWrites()
  const toast = useToast()
  const input = useFlowInput(inputs)
  const [kind, setKind] = useState(linkKind)
  const [ref, setRef] = useState('')
  const [title, setTitle] = useState('')
  const [startNow, setStartNow] = useState(true)
  const pending = openTask.pending || start.pending

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const link = ref.trim() === '' ? undefined : { kind: kind.trim(), ref: ref.trim() }
    let key: string
    try {
      const opened = await openTask.write({ title: title.trim(), ...(link ? { link } : {}) })
      key = opened.key
      toast({
        text: opened.created ? `Opened ${key}.` : `${key} is already open for ${link?.kind} ${link?.ref}.`,
        tone: 'ok',
      })
    } catch (err) {
      toast({ text: refusal(err), tone: 'danger' })
      return
    }
    if (startNow) {
      try {
        await start.write({ flow, task: key, input: input.values })
        input.remember(input.values)
        toast({ text: `${flow} started for ${key}.`, tone: 'ok' })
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
      <Toggle label={`Start ${flow} now`} checked={startNow} onChange={setStartNow} />
      {startNow ? input.fields : null}
      <div className="work-actions">
        <Button
          type="submit"
          variant="primary"
          icon={startNow ? 'play' : 'plus'}
          disabled={title.trim() === '' || (startNow && !input.ready) || pending}
        >
          {startNow ? 'Open and start' : 'Open task'}
        </Button>
      </div>
    </form>
  )
}
