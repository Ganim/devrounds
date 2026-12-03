import { useState } from 'react'
import type { QueueJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { useQueueAction, useQueueSettings, useQueues } from '../../data/resources.ts'
import { formatDuration } from '../../lib/format.ts'
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  ErrorBox,
  Field,
  IconButton,
  Input,
  Loading,
  Stack,
  Table,
  Text,
  useNow,
  useToast,
} from '../../ui/index.ts'

export function QueuesPage() {
  const queues = useQueues()
  const [editing, setEditing] = useState<QueueJson | null>(null)
  const rows = queues.data ?? []
  // The shared 10 s clock moves the ages along between live updates.
  const now = useNow()
  return (
    <Loading data={queues.data} error={queues.error}>
      {rows.length === 0 ? (
        <EmptyState
          art="stack"
          title="Nenhuma fila ainda"
          text="As filas organizam a ordem em que os jobs rodam nas máquinas. A primeira aparece com o primeiro job."
          action={{ label: 'Ver execuções', icon: 'activity', href: '#/runs' }}
        />
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Queue</th>
              <th className="dr-num">Priority</th>
              <th className="dr-num">Concurrency</th>
              <th className="dr-num">Per machine</th>
              <th>Job types</th>
              <th className="dr-num">Queued</th>
              <th className="dr-num">In flight</th>
              <th className="dr-num">Oldest wait</th>
              <th>
                <span className="dr-sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((q) => (
              <tr key={q.key}>
                <td>
                  <a href={`#/runs?queue=${encodeURIComponent(q.key)}`}>
                    <strong>{q.key}</strong>
                  </a>
                  {q.paused ? (
                    <>
                      {' '}
                      <Badge tone="warn">paused</Badge>
                    </>
                  ) : null}
                </td>
                <td className="dr-num">{q.priority}</td>
                <td className="dr-num">{q.concurrency ?? 'no cap'}</td>
                <td className="dr-num">{q.machineConcurrency ?? 'no cap'}</td>
                <td>
                  {q.jobTypes.length > 0 ? (
                    q.jobTypes.join(', ')
                  ) : (
                    <Text as="span" muted>
                      any
                    </Text>
                  )}
                </td>
                <td className="dr-num">{q.depth}</td>
                <td className="dr-num">{q.inFlight}</td>
                <td className="dr-num">
                  {formatDuration(q.oldestQueuedAt ? now - new Date(q.oldestQueuedAt).getTime() : null)}
                </td>
                <td className="dr-nowrap">
                  <PauseButton queue={q} />
                  <IconButton
                    icon="pencil"
                    label={`Edit ${q.key}`}
                    size="sm"
                    variant="ghost"
                    onClick={() => setEditing(q)}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {editing ? <QueueDialog key={editing.key} queue={editing} onClose={() => setEditing(null)} /> : null}
    </Loading>
  )
}

// A cap field: empty means no cap (null), anything else a whole number of at least 1.
const capOf = (text: string): number | null | 'bad' => {
  if (text.trim() === '') return null
  const n = Number(text)
  return Number.isInteger(n) && n >= 1 ? n : 'bad'
}

// `devrounds queue pause|resume <key>` (P5-T34): a paused queue places none of its runs; those in flight finish.
function PauseButton({ queue }: { queue: QueueJson }) {
  const action = useQueueAction()
  const toast = useToast()
  const verb = queue.paused ? 'resume' : 'pause'
  return (
    <IconButton
      icon={queue.paused ? 'play' : 'pause'}
      label={queue.paused ? `Resume ${queue.key}` : `Pause ${queue.key}`}
      size="sm"
      variant="ghost"
      disabled={action.pending}
      onClick={() =>
        action.run({ key: queue.key, verb }).then(
          () => toast({ text: `Queue ${queue.key} ${queue.paused ? 'resumed' : 'paused'}.`, tone: 'ok' }),
          (err: ApiError) => toast({ text: `${err.code} ${err.message}`, tone: 'danger' }),
        )
      }
    />
  )
}

// `devrounds queue set <key>` from the page: priority and the two caps. The job type list stays with the CLI (it takes
// the whole list). Drain (`queue drain`, P5-T34) is here, behind a confirm, as it stops every queued run of the queue.
function QueueDialog({ queue, onClose }: { queue: QueueJson; onClose: () => void }) {
  const [priority, setPriority] = useState(String(queue.priority))
  const [concurrency, setConcurrency] = useState(queue.concurrency === null ? '' : String(queue.concurrency))
  const [perMachine, setPerMachine] = useState(
    queue.machineConcurrency === null ? '' : String(queue.machineConcurrency),
  )
  const settings = useQueueSettings()
  const ops = useQueueAction()
  const toast = useToast()
  const drain = () =>
    ops.run({ key: queue.key, verb: 'drain' }).then(
      (answer) => {
        const stopped = 'stopped' in answer ? answer.stopped.length : 0
        toast({ text: `Stopped ${stopped} queued run(s) of ${queue.key}.`, tone: 'ok' })
        onClose()
      },
      () => {},
    )
  const p = Number(priority)
  const cap = capOf(concurrency)
  const machineCap = capOf(perMachine)
  const valid = priority.trim() !== '' && Number.isInteger(p) && cap !== 'bad' && machineCap !== 'bad'
  const save = () => {
    if (!valid) return
    settings.save({ key: queue.key, settings: { priority: p, concurrency: cap, machineConcurrency: machineCap } }).then(
      () => {
        toast({ text: `Queue ${queue.key} saved.`, tone: 'ok' })
        onClose()
      },
      () => {},
    )
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Queue ${queue.key}`}
      subtitle="Higher priority is offered first. An empty cap means no cap."
      actions={
        <>
          <Button
            variant="danger"
            icon="square"
            confirm={`Stop the ${queue.depth} queued run(s)?`}
            disabled={queue.depth === 0 || ops.pending}
            onClick={drain}
          >
            Drain
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!valid || settings.pending} onClick={save}>
            Save
          </Button>
        </>
      }
    >
      <Stack>
        <Field label="Priority" error={priority.trim() !== '' && Number.isInteger(p) ? null : 'A whole number.'}>
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              inputMode="numeric"
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
            />
          )}
        </Field>
        <Field label="Concurrency" error={cap === 'bad' ? 'Empty, or a whole number of at least 1.' : null}>
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              inputMode="numeric"
              placeholder="no cap"
              value={concurrency}
              onChange={(e) => setConcurrency(e.target.value)}
            />
          )}
        </Field>
        <Field label="Per machine" error={machineCap === 'bad' ? 'Empty, or a whole number of at least 1.' : null}>
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              inputMode="numeric"
              placeholder="no cap"
              value={perMachine}
              onChange={(e) => setPerMachine(e.target.value)}
            />
          )}
        </Field>
        <ErrorBox error={settings.error ?? ops.error} />
      </Stack>
    </Dialog>
  )
}
