import { useState } from 'react'
import { useMachines, useOpenSession, useSessionJobTypes } from '../../data/resources.ts'
import {
  Button,
  Dialog,
  ErrorBox,
  Field,
  Input,
  Mono,
  Select,
  Stack,
  Text,
  Textarea,
  useToast,
} from '../../ui/index.ts'
import { ModelDialog } from './ModelDialog.tsx'
import { modelInstruction } from './sessions.ts'

/**
 * Opens a terminal session (`devrounds session open <jobType> --cwd <path> [--machine] [--task]`, hidden). A model
 * other than the job type's is queued as the runtime's model command, so it applies from the second turn: the first
 * runs on the job type's model (sessions open with the job type's agent block as is).
 */
export function OpenSessionDialog({
  open,
  onClose,
  task: initialTask = '',
}: {
  open: boolean
  onClose: () => void
  /** The task to open the session on, prefilled (the task panel's "Ask an agent"). */
  task?: string
}) {
  const jobTypes = useSessionJobTypes()
  const machines = useMachines()
  const opener = useOpenSession()
  const toast = useToast()
  const types = jobTypes.data?.jobTypes ?? []
  const [jobTypeKey, setJobTypeKey] = useState('')
  const [cwd, setCwd] = useState('')
  const [machine, setMachine] = useState('')
  const [task, setTask] = useState(initialTask)
  const [model, setModel] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  // Values for the {{input.<key>}} placeholders of the job type's prompt; `prompt` is the session's first instruction.
  const [inputs, setInputs] = useState<Record<string, string>>({})
  const jobType = types.find((t) => t.key === jobTypeKey) ?? types[0]
  const inputKeys = jobType?.inputs ?? []
  const inputsMissing = inputKeys.some((key) => (inputs[key] ?? '').trim() === '')
  const chosen = model ?? jobType?.model ?? null
  const switchTo = model !== null && model !== jobType?.model ? modelInstruction(jobType, model) : null

  const close = () => {
    setModel(null)
    onClose()
  }
  const submit = async () => {
    if (!jobType) return
    try {
      const opened = await opener.open({
        jobType: jobType.key,
        cwd: cwd.trim(),
        ...(inputKeys.length > 0
          ? { input: Object.fromEntries(inputKeys.map((key) => [key, inputs[key] ?? ''])) }
          : {}),
        ...(machine ? { machine } : {}),
        ...(task.trim() ? { task: task.trim() } : {}),
        ...(switchTo ? { afterOpen: switchTo } : {}),
      })
      close()
      location.hash = `#/sessions/${opened.id}`
    } catch (err) {
      toast({ text: `Not opened: ${(err as Error).message}`, tone: 'danger' })
    }
  }

  return (
    <>
      <Dialog
        open={open && !picking}
        onClose={close}
        title="Open a session"
        subtitle="An agent in a hidden terminal on one of your machines"
        actions={
          <>
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon="square-terminal"
              disabled={!jobType || cwd.trim() === '' || inputsMissing || opener.pending}
              onClick={submit}
            >
              Open
            </Button>
          </>
        }
      >
        {jobTypes.error ? <ErrorBox error={jobTypes.error} /> : null}
        {jobTypes.data && types.length === 0 ? (
          <Text muted>
            No job type of this project has a <Mono>terminal</Mono> block. Add one with{' '}
            <Mono>devrounds jobtype set</Mono>.
          </Text>
        ) : (
          <Stack gap="md">
            <Field label="Job type">
              {({ id }) => (
                <Select
                  id={id}
                  value={jobType?.key ?? ''}
                  onChange={(event) => {
                    setJobTypeKey(event.target.value)
                    setModel(null)
                  }}
                  options={types.map((t) => ({ value: t.key, label: t.runtime ? `${t.key} (${t.runtime})` : t.key }))}
                />
              )}
            </Field>
            <Field label="Working directory" hint="An absolute path on the machine that takes the session.">
              {({ id, describedBy }) => (
                <Input
                  id={id}
                  aria-describedby={describedBy}
                  value={cwd}
                  spellCheck={false}
                  placeholder="C:\work\repo"
                  onChange={(event) => setCwd(event.target.value)}
                />
              )}
            </Field>
            {inputKeys.map((key) => (
              <Field
                key={key}
                label={key === 'prompt' ? 'First instruction' : key}
                hint={key === 'prompt' ? 'What the agent starts on.' : `The prompt reads {{input.${key}}}.`}
              >
                {({ id, describedBy }) => (
                  <Textarea
                    id={id}
                    aria-describedby={describedBy}
                    rows={key === 'prompt' ? 3 : 1}
                    value={inputs[key] ?? ''}
                    onChange={(event) => setInputs((current) => ({ ...current, [key]: event.target.value }))}
                  />
                )}
              </Field>
            ))}
            <Field label="Machine">
              {({ id }) => (
                <Select
                  id={id}
                  value={machine}
                  onChange={(event) => setMachine(event.target.value)}
                  options={[
                    { value: '', label: 'Any machine with room' },
                    ...(machines.data ?? []).map((m) => ({ value: m.name, label: m.name })),
                  ]}
                />
              )}
            </Field>
            <Field label="Task" hint="Optional: the task key the session works on.">
              {({ id, describedBy }) => (
                <Input
                  id={id}
                  aria-describedby={describedBy}
                  value={task}
                  placeholder="P5-T16"
                  onChange={(event) => setTask(event.target.value)}
                />
              )}
            </Field>
            <Field
              label="Model"
              hint={
                switchTo
                  ? `The first turn runs on ${jobType?.model ?? 'the runtime default'}; ${switchTo} is queued for after it.`
                  : 'The job type picks the model; another one is switched to after the first turn.'
              }
            >
              {({ id, describedBy }) => (
                <Button
                  id={id}
                  aria-describedby={describedBy}
                  disabled={!jobType?.modelCommand}
                  onClick={() => setPicking(true)}
                >
                  {chosen ?? 'Runtime default'}
                </Button>
              )}
            </Field>
          </Stack>
        )}
      </Dialog>
      <ModelDialog
        open={picking}
        onClose={() => setPicking(false)}
        jobType={jobType}
        current={chosen}
        subtitle={`For the new ${jobType?.key ?? ''} session`}
        onPick={setModel}
      />
    </>
  )
}
