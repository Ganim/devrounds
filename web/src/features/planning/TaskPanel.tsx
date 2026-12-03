import { type FormEvent, useState } from 'react'
import type { CriterionView, PlanView, TaskView } from '../../data/contract.ts'
import { usePlanWrites } from '../../data/planning.ts'
import { type Remote, useEvents, useRuns, useTaskSessions } from '../../data/resources.ts'
import { BOARD_STATES, type BoardState } from '../../lib/board.ts'
import { shortId, when } from '../../lib/format.ts'
import { lastReportText, stateOf } from '../../lib/sessions.ts'
import { runTone } from '../../lib/tones.ts'
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  Field,
  IconButton,
  Input,
  KeyValues,
  Loading,
  Mono,
  Section,
  Select,
  Stack,
  Text,
  useToast,
} from '../../ui/index.ts'
import { Links } from './PhasePage.tsx'
import { STATE_LABEL, StatePill } from './TaskState.tsx'
import { refusal, TextDialog, useTaskMove } from './task-writes.tsx'

const STATE_OPTIONS = BOARD_STATES.map((s) => ({ value: s, label: STATE_LABEL[s] }))
// The evidence shapes `devrounds criterion check` takes (planning/service.ts EVIDENCE); the server checks the value.
const EVIDENCE_KINDS = [
  { value: 'note', label: 'note' },
  { value: 'commit', label: 'commit' },
  { value: 'url', label: 'url' },
  { value: 'gate', label: 'gate' },
]

function findTask(plan: PlanView, key: string): { task: TaskView; phase: string | null } | null {
  for (const p of plan.phases) {
    const task = p.tasks.find((t) => t.key === key)
    if (task) return { task, phase: p.key }
  }
  const task = plan.unphased.find((t) => t.key === key)
  return task ? { task, phase: null } : null
}

/**
 * The task panel beside the board (P5 design §2 rows 26-27): state, rename, criteria with their check, links, and the
 * task's sessions (with "Ask an agent"), runs and events. Every write goes through the planning routes with the CLI's
 * rules.
 */
export function TaskPanel({ taskKey, plan }: { taskKey: string; plan: Remote<PlanView> }) {
  const found = plan.data ? findTask(plan.data, taskKey) : null
  return (
    <Loading data={plan.data} error={plan.error}>
      {found ? (
        <TaskDetail task={found.task} phase={found.phase} />
      ) : (
        <EmptyState
          size="section"
          art="board"
          title={`Tarefa ${taskKey} não encontrada`}
          text="Ela não está no plano deste projeto."
        />
      )}
    </Loading>
  )
}

function TaskDetail({ task, phase }: { task: TaskView; phase: string | null }) {
  const writes = usePlanWrites()
  const { move, dialog } = useTaskMove()
  const toast = useToast()
  const [renaming, setRenaming] = useState(false)
  const [checking, setChecking] = useState<CriterionView | null>(null)
  const [linking, setLinking] = useState(false)

  const attempt = (run: () => Promise<unknown>) => run().catch((err) => toast({ text: refusal(err), tone: 'danger' }))

  return (
    <Stack gap="lg">
      <Section
        title={
          <>
            <Mono>{task.key}</Mono> {task.title}
          </>
        }
        meta={
          <>
            <StatePill state={task.state} /> {phase ? <a href={`#/phase/${phase}`}>{phase}</a> : 'unphased'}
          </>
        }
        actions={<IconButton icon="pencil" label={`Rename ${task.key}`} size="sm" onClick={() => setRenaming(true)} />}
      >
        <Stack gap="sm">
          <Field label="State">
            {({ id }) => (
              <Select
                id={id}
                options={STATE_OPTIONS}
                value={task.state}
                onChange={(e) => void move(task.key, e.target.value as BoardState)}
              />
            )}
          </Field>
          {task.description ? <Text>{task.description}</Text> : null}
          <KeyValues
            label="Task facts"
            items={[
              { key: 'assignee', label: 'Assignee', value: task.assignee ?? '' },
              {
                key: 'estimate',
                label: 'Estimate',
                value: task.estimateHours === null ? '' : `${task.estimateHours} h`,
              },
              { key: 'parent', label: 'Parent', value: task.parent ?? '' },
              {
                key: 'blocked',
                label: 'Blocked by',
                value: task.blockedBy.length > 0 ? <TaskLinks keys={task.blockedBy} /> : '',
              },
              { key: 'started', label: 'Started', value: when(task.startedAt) },
              { key: 'finished', label: 'Finished', value: when(task.finishedAt) },
            ]}
          />
        </Stack>
      </Section>

      <Section
        title="Criteria"
        meta={`${task.criteria.filter((c) => c.checked).length}/${task.criteria.length} checked`}
        level={3}
      >
        {task.criteria.length === 0 ? (
          <Text muted>No criteria. Add them with devrounds criterion add {task.key}.</Text>
        ) : (
          <Stack as="ul" gap="sm">
            {task.criteria.map((c) => (
              <li key={c.position}>
                <Stack gap="xs">
                  <Text as="div">
                    <Badge tone={c.checked ? 'ok' : 'neutral'}>{c.checked ? 'checked' : c.position}</Badge> {c.text}
                  </Text>
                  {c.checked ? (
                    <Text as="div" muted small>
                      <Mono>{c.evidence}</Mono> {c.checkedBy ? `by ${c.checkedBy}` : ''} {when(c.checkedAt)}
                    </Text>
                  ) : (
                    <Text as="div">
                      <Button size="sm" icon="check" onClick={() => setChecking(c)}>
                        Check
                      </Button>
                    </Text>
                  )}
                </Stack>
              </li>
            ))}
          </Stack>
        )}
      </Section>

      <Section
        title="Links"
        level={3}
        actions={
          <Button size="sm" variant="ghost" icon="plus" onClick={() => setLinking(true)}>
            Add
          </Button>
        }
      >
        {task.links.length === 0 ? <Text muted>No links.</Text> : <Links items={task.links} />}
      </Section>

      <TaskSessions taskKey={task.key} />
      <TaskRuns taskKey={task.key} />
      <TaskEvents taskKey={task.key} />

      <TextDialog
        open={renaming}
        title={`Rename ${task.key}`}
        label="Title"
        initial={task.title}
        submit="Rename"
        onClose={() => setRenaming(false)}
        onSubmit={(title) => {
          setRenaming(false)
          if (title !== task.title) {
            void attempt(() => writes.rename.write({ task: task.key, title, reason: 'Renamed on the board' }))
          }
        }}
      />
      <EvidenceDialog
        criterion={checking}
        onClose={() => setChecking(null)}
        onSubmit={(evidence) => {
          const position = checking?.position
          setChecking(null)
          if (position !== undefined) void attempt(() => writes.check.write({ task: task.key, position, evidence }))
        }}
      />
      <LinkDialog
        open={linking}
        onClose={() => setLinking(false)}
        onSubmit={(link) => {
          setLinking(false)
          void attempt(() => writes.addLink.write({ task: task.key, ...link }))
        }}
      />
      {dialog}
    </Stack>
  )
}

function TaskLinks({ keys }: { keys: string[] }) {
  return (
    <>
      {keys.map((k, i) => (
        <span key={k}>
          {i > 0 ? ', ' : ''}
          <a href={`#/board/${encodeURIComponent(k)}`}>{k}</a>
        </span>
      ))}
    </>
  )
}

// The agents working on the task: sessions opened on it (`session open --task`), newest first, each with the state its
// hooks last reported. "Ask an agent" opens the sessions page's dialog with this task filled in (`?ask=`), since a
// feature never imports another's dialog.
function TaskSessions({ taskKey }: { taskKey: string }) {
  const sessions = useTaskSessions(taskKey)
  const rows = sessions.data?.sessions ?? []
  return (
    <Section
      title="Sessions"
      level={3}
      actions={
        <Button
          size="sm"
          variant="ghost"
          icon="square-terminal"
          onClick={() => {
            location.hash = `#/sessions?ask=${encodeURIComponent(taskKey)}`
          }}
        >
          Ask an agent
        </Button>
      }
    >
      <Loading data={sessions.data} error={sessions.error}>
        {rows.length === 0 ? (
          <Text muted>No session was opened on this task.</Text>
        ) : (
          <Stack as="ul" gap="xs">
            {rows.map((s) => {
              const state = stateOf(s.state)
              const report = lastReportText(s)
              return (
                <li key={s.id}>
                  <Badge tone={state.tone}>{state.label}</Badge> <a href={`#/sessions/${s.id}`}>{s.jobType}</a>{' '}
                  <Text as="span" muted small>
                    {s.run.machine ?? 'no machine yet'} {when(s.stateAt)}
                    {report ? ` · ${report}` : ''}
                  </Text>
                </li>
              )
            })}
          </Stack>
        )}
      </Loading>
    </Section>
  )
}

function TaskRuns({ taskKey }: { taskKey: string }) {
  const runs = useRuns(new URLSearchParams({ task: taskKey, limit: '10' }))
  const rows = runs.data?.runs ?? []
  return (
    <Section title="Runs" meta="Newest 10" level={3}>
      <Loading data={runs.data} error={runs.error}>
        {rows.length === 0 ? (
          <Text muted>No runs for this task.</Text>
        ) : (
          <Stack as="ul" gap="xs">
            {rows.map((r) => (
              <li key={r.id}>
                <Badge tone={runTone(r.state)}>{r.state}</Badge> <a href={`#/runs/${r.id}`}>{r.jobType}</a>{' '}
                <Text as="span" muted small>
                  <Mono>{shortId(r.id)}</Mono> {when(r.queuedAt)}
                </Text>
              </li>
            ))}
          </Stack>
        )}
      </Loading>
    </Section>
  )
}

function TaskEvents({ taskKey }: { taskKey: string }) {
  const events = useEvents(new URLSearchParams({ taskKey, order: 'desc', limit: '50' }))
  const rows = events.data ?? []
  return (
    <Section title="Events" meta="Newest 50" level={3}>
      <Loading data={events.data} error={events.error}>
        {rows.length === 0 ? (
          <Text muted>No events.</Text>
        ) : (
          <Stack as="ul" gap="sm">
            {rows.map((e) => (
              <li key={e.id}>
                <Text as="div">
                  {e.kind}{' '}
                  <Text as="span" muted small>
                    {e.actor} {when(e.at)}
                  </Text>
                </Text>
                {e.reason ? (
                  <Text as="div" muted small>
                    {e.reason}
                  </Text>
                ) : null}
              </li>
            ))}
          </Stack>
        )}
      </Loading>
    </Section>
  )
}

function EvidenceDialog({
  criterion,
  onClose,
  onSubmit,
}: {
  criterion: CriterionView | null
  onClose: () => void
  onSubmit: (evidence: string) => void
}) {
  return (
    <Dialog
      open={criterion !== null}
      onClose={onClose}
      title={criterion ? `Check criterion ${criterion.position}` : ''}
      subtitle={criterion?.text}
    >
      {criterion ? <EvidenceForm onSubmit={onSubmit} /> : null}
    </Dialog>
  )
}

function EvidenceForm({ onSubmit }: { onSubmit: (evidence: string) => void }) {
  const [kind, setKind] = useState('note')
  const [value, setValue] = useState('')
  const done = (event: FormEvent) => {
    event.preventDefault()
    if (value.trim() !== '') onSubmit(`${kind}:${value.trim()}`)
  }
  return (
    <form onSubmit={done}>
      <Stack>
        <Field label="Evidence kind">
          {({ id }) => (
            <Select id={id} options={EVIDENCE_KINDS} value={kind} onChange={(e) => setKind(e.target.value)} />
          )}
        </Field>
        <Field label="Evidence" hint="A commit sha, a gate name, an http(s) URL or a note.">
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              value={value}
              autoFocus
              onChange={(e) => setValue(e.target.value)}
            />
          )}
        </Field>
        <Text as="div">
          <Button type="submit" variant="primary" disabled={value.trim() === ''}>
            Check
          </Button>
        </Text>
      </Stack>
    </form>
  )
}

function LinkDialog({
  open,
  onClose,
  onSubmit,
}: {
  open: boolean
  onClose: () => void
  onSubmit: (link: { kind: string; ref: string; title?: string }) => void
}) {
  return (
    <Dialog open={open} onClose={onClose} title="Add a link">
      {open ? <LinkForm onSubmit={onSubmit} /> : null}
    </Dialog>
  )
}

function LinkForm({ onSubmit }: { onSubmit: (link: { kind: string; ref: string; title?: string }) => void }) {
  const [kind, setKind] = useState('')
  const [ref, setRef] = useState('')
  const [title, setTitle] = useState('')
  const ready = kind.trim() !== '' && ref.trim() !== ''
  const done = (event: FormEvent) => {
    event.preventDefault()
    if (ready) onSubmit({ kind: kind.trim(), ref: ref.trim(), ...(title.trim() ? { title: title.trim() } : {}) })
  }
  return (
    <form onSubmit={done}>
      <Stack>
        <Field label="Kind" hint="pr, doc, spec, url...">
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              value={kind}
              autoFocus
              onChange={(e) => setKind(e.target.value)}
            />
          )}
        </Field>
        <Field label="Reference">
          {({ id }) => <Input id={id} value={ref} onChange={(e) => setRef(e.target.value)} />}
        </Field>
        <Field label="Title (optional)">
          {({ id }) => <Input id={id} value={title} onChange={(e) => setTitle(e.target.value)} />}
        </Field>
        <Text as="div">
          <Button type="submit" variant="primary" disabled={!ready}>
            Add
          </Button>
        </Text>
      </Stack>
    </form>
  )
}
