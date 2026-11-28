import { type FormEvent, type ReactNode, useState } from 'react'
import type { TaskView } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { usePlanWrites } from '../../data/planning.ts'
import { Button, Dialog, Field, Input, Stack, Text, Textarea, useToast } from '../../ui/index.ts'
import { STATE_LABEL } from './TaskState.tsx'

type State = TaskView['state']
type Hooks = { onFail?: () => void; onRetry?: () => void }

/** The server's words for a refused write: code, text and hint, as the CLI prints them. */
export const refusal = (err: unknown): string => {
  const e = err as ApiError
  return [e.code, e.message, e.hint].filter(Boolean).join(' ')
}

/**
 * Moves a task to another state through the transition route. The server owns the rules: a move it refuses puts the
 * card back (`onFail`) and shows its words; DR104 (a reason is needed: blocking, cancelling, reopening) asks for the
 * reason and sends the move again (`onRetry` first, so the card goes back where it was dropped).
 */
export function useTaskMove(): { move: (task: string, to: State, hooks?: Hooks) => Promise<void>; dialog: ReactNode } {
  const { transition } = usePlanWrites()
  const toast = useToast()
  const [asking, setAsking] = useState<{ task: string; to: State; hooks: Hooks } | null>(null)

  const send = async (task: string, to: State, hooks: Hooks, reason?: string) => {
    try {
      await transition.write({ task, to, reason })
    } catch (err) {
      hooks.onFail?.()
      if ((err as ApiError).code === 'DR104' && reason === undefined) setAsking({ task, to, hooks })
      else toast({ text: refusal(err), tone: 'danger' })
    }
  }

  const dialog = (
    <TextDialog
      open={asking !== null}
      title={asking ? `Move ${asking.task} to ${STATE_LABEL[asking.to]}` : ''}
      label="Reason"
      hint="Blocking, cancelling and reopening record why."
      multiline
      submit="Move"
      onClose={() => setAsking(null)}
      onSubmit={(reason) => {
        if (!asking) return
        setAsking(null)
        asking.hooks.onRetry?.()
        void send(asking.task, asking.to, asking.hooks, reason)
      }}
    />
  )
  return { move: (task, to, hooks = {}) => send(task, to, hooks), dialog }
}

/** A dialog asking for one text (a reason, a title); Enter or the button submits a non-blank value. */
export function TextDialog({
  open,
  title,
  label,
  hint,
  initial = '',
  multiline = false,
  submit,
  onClose,
  onSubmit,
}: {
  open: boolean
  title: string
  label: string
  hint?: string
  initial?: string
  multiline?: boolean
  submit: string
  onClose: () => void
  onSubmit: (value: string) => void
}) {
  return (
    <Dialog open={open} onClose={onClose} title={title}>
      {open ? (
        <TextForm
          label={label}
          hint={hint}
          initial={initial}
          multiline={multiline}
          submit={submit}
          onSubmit={onSubmit}
        />
      ) : null}
    </Dialog>
  )
}

function TextForm({
  label,
  hint,
  initial,
  multiline,
  submit,
  onSubmit,
}: {
  label: string
  hint?: string
  initial: string
  multiline: boolean
  submit: string
  onSubmit: (value: string) => void
}) {
  const [value, setValue] = useState(initial)
  const done = (event: FormEvent) => {
    event.preventDefault()
    if (value.trim() !== '') onSubmit(value.trim())
  }
  return (
    <form onSubmit={done}>
      <Stack>
        <Field label={label} hint={hint}>
          {({ id, describedBy }) =>
            multiline ? (
              <Textarea
                id={id}
                aria-describedby={describedBy}
                value={value}
                rows={3}
                autoFocus
                onChange={(e) => setValue(e.target.value)}
              />
            ) : (
              <Input
                id={id}
                aria-describedby={describedBy}
                value={value}
                autoFocus
                onChange={(e) => setValue(e.target.value)}
              />
            )
          }
        </Field>
        <Text as="div">
          <Button type="submit" variant="primary" disabled={value.trim() === ''}>
            {submit}
          </Button>
        </Text>
      </Stack>
    </form>
  )
}
