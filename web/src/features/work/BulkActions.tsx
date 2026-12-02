import { type FormEvent, useState } from 'react'
import { useWorkWrites } from '../../data/work.ts'
import { BulkBar, Button, Dialog, Field, Text, Textarea, useToast } from '../../ui/index.ts'
import { refusal, useFlowInput } from './WorkForms.tsx'
import { bulkTargets, type WorkCard } from './work.ts'

type Outcome = { ok: number; refused: string[] }

const counted = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`

/**
 * The board's bulk bar (cx-env bulk bar, parity row 25): start the flow on the picked cards no run picked up, cancel
 * the picked running runs (second click), or dismiss the picked parked ones with one reason. Each write is the one the
 * card's own modal sends, one after another, so every server rule (DR314, DR322, human-only dismiss) still answers per
 * card; the toast counts what went through and quotes the first refusal.
 */
export function BulkActions({
  cards,
  picked,
  flow,
  inputs,
  onClear,
}: {
  cards: WorkCard[]
  picked: ReadonlySet<string>
  flow: string
  inputs: string[]
  onClear: () => void
}) {
  const { start, cancel } = useWorkWrites()
  const toast = useToast()
  const [dialog, setDialog] = useState<'start' | 'dismiss' | null>(null)
  const [busy, setBusy] = useState(false)
  const targets = bulkTargets(cards, picked)
  const count = targets.start.length + targets.cancel.length + targets.dismiss.length + targets.other

  const each = async (what: string, items: string[], write: (item: string) => Promise<unknown>) => {
    setBusy(true)
    const outcome: Outcome = { ok: 0, refused: [] }
    for (const item of items) {
      try {
        await write(item)
        outcome.ok++
      } catch (err) {
        outcome.refused.push(refusal(err))
      }
    }
    setBusy(false)
    const failed = outcome.refused.length
    toast({
      text: `${what} ${outcome.ok} of ${items.length}.${failed > 0 ? ` ${failed} refused: ${outcome.refused[0]}` : ''}`,
      tone: failed === 0 ? 'ok' : 'danger',
    })
    if (failed === 0) onClear()
  }

  return (
    <>
      <BulkBar
        count={count}
        note={targets.other > 0 ? `${targets.other} with nothing to do` : undefined}
        onClear={onClear}
      >
        <Button
          size="sm"
          variant="primary"
          icon="play"
          disabled={targets.start.length === 0 || busy}
          title="Starts the flow on the picked cards no run picked up yet."
          onClick={() => setDialog('start')}
        >
          Start {targets.start.length}
        </Button>
        <Button
          size="sm"
          variant="danger"
          icon="square"
          confirm={`Cancel ${counted(targets.cancel.length, 'run')}?`}
          disabled={targets.cancel.length === 0 || busy}
          title="Cancels the picked running runs."
          onClick={() => void each('Cancelled', targets.cancel, (id) => cancel.write({ id }))}
        >
          Cancel {targets.cancel.length}
        </Button>
        <Button
          size="sm"
          variant="danger"
          icon="x"
          disabled={targets.dismiss.length === 0 || busy}
          title="Dismisses the picked parked runs with one reason."
          onClick={() => setDialog('dismiss')}
        >
          Dismiss {targets.dismiss.length}
        </Button>
      </BulkBar>
      <Dialog
        open={dialog === 'start'}
        onClose={() => setDialog(null)}
        title={`Start ${flow} on ${counted(targets.start.length, 'task')}`}
        subtitle={targets.start.join(', ')}
      >
        {dialog === 'start' ? (
          <BulkStartForm
            flow={flow}
            inputs={inputs}
            busy={busy}
            onSubmit={async (input) => {
              setDialog(null)
              await each('Started', targets.start, (task) => start.write({ flow, task, input }))
            }}
          />
        ) : null}
      </Dialog>
      <Dialog
        open={dialog === 'dismiss'}
        onClose={() => setDialog(null)}
        title={`Dismiss ${counted(targets.dismiss.length, 'parked run')}`}
      >
        {dialog === 'dismiss' ? (
          <BulkDismissForm
            busy={busy}
            onSubmit={async (reason) => {
              setDialog(null)
              await each('Dismissed', targets.dismiss, (id) => cancel.write({ id, reason }))
            }}
          />
        ) : null}
      </Dialog>
    </>
  )
}

// One set of run inputs for every picked task (`repo` for task-to-pr), prefilled with the last one typed.
function BulkStartForm({
  flow,
  inputs,
  busy,
  onSubmit,
}: {
  flow: string
  inputs: string[]
  busy: boolean
  onSubmit: (input: Record<string, string>) => Promise<void>
}) {
  const input = useFlowInput(inputs)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    input.remember(input.values)
    void onSubmit(input.values)
  }
  return (
    <form className="work-form" onSubmit={submit}>
      {input.fields}
      <div className="work-actions">
        <Button type="submit" variant="primary" icon="play" disabled={!input.ready || busy}>
          Start {flow}
        </Button>
      </div>
    </form>
  )
}

function BulkDismissForm({ busy, onSubmit }: { busy: boolean; onSubmit: (reason: string) => Promise<void> }) {
  const [reason, setReason] = useState('')
  const submit = (event: FormEvent) => {
    event.preventDefault()
    void onSubmit(reason.trim())
  }
  return (
    <form className="work-form" onSubmit={submit}>
      <Text small muted>
        Each run ends cancelled and leaves Needs a person. It no longer resumes; a rerun from a node stays possible.
      </Text>
      <Field label="Reason" hint="Kept on every run dismissed and in each task's history.">
        {({ id, describedBy }) => (
          <Textarea
            id={id}
            aria-describedby={describedBy}
            rows={3}
            maxLength={1000}
            value={reason}
            autoFocus
            onChange={(e) => setReason(e.target.value)}
          />
        )}
      </Field>
      <div className="work-actions">
        <Button type="submit" variant="danger" icon="x" disabled={reason.trim() === '' || busy}>
          Dismiss
        </Button>
      </div>
    </form>
  )
}
