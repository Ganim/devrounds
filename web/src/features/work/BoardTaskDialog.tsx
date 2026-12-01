import { type FormEvent, type ReactNode, useState } from 'react'
import type {
  FlowDocumentJson,
  FlowNodeRunJson,
  FlowRunJson,
  FlowRunSummaryJson,
  PullRequestJson,
  TaskView,
} from '../../data/contract.ts'
import { useFlow, useFlowRun } from '../../data/resources.ts'
import { useWorkWrites } from '../../data/work.ts'
import { runTone, taskTone } from '../../lib/tones.ts'
import {
  Badge,
  Banner,
  Button,
  Dialog,
  Dot,
  Field,
  Icon,
  Input,
  KeyValues,
  Loading,
  Mono,
  Select,
  Text,
  Time,
  useToast,
} from '../../ui/index.ts'
import { refusal, StartForm } from './WorkForms.tsx'
import { ciOf, flowRunTone, issueHref, plannedPath, rerunNodes, runActions, safeHostLink, startAction } from './work.ts'

/**
 * One task of the work board in a modal (cx-env `boardTaskPanel`): the task and its issue links, the progress of one of
 * its runs (the newest unless another is picked) as a stepper over the flow's path with every node run below, and the
 * pull request with what a person may do now. Three columns that scroll by themselves; the modal never scrolls as a
 * whole (a bottom sheet on a phone, where they stack).
 */
export function BoardTaskDialog({
  taskKey,
  task,
  flow,
  inputs,
  runs,
  pr,
  onClose,
}: {
  taskKey: string
  task: TaskView | null
  flow: string
  inputs: string[]
  /** The task's runs of the board's flows, newest first. */
  runs: FlowRunSummaryJson[]
  pr: PullRequestJson | null
  onClose: () => void
}) {
  const [picked, setPicked] = useState<string | null>(null)
  const shown = runs.find((r) => r.id === picked) ?? runs[0] ?? null
  return (
    <Dialog
      open
      wide
      onClose={onClose}
      title={task ? `${task.key} ${task.title}` : taskKey}
      subtitle={
        task ? (
          <Badge tone={taskTone(task.state)} dot>
            {task.state.replace('_', ' ')}
          </Badge>
        ) : (
          'This task is not in the plan.'
        )
      }
    >
      <div className="work-cols">
        <section className="work-col" aria-label="Task">
          <h3 className="work-col__title">Task</h3>
          {task ? <TaskFacts task={task} /> : <Text muted>Not found in this project's plan.</Text>}
        </section>
        <section className="work-col" aria-label="Progress">
          <h3 className="work-col__title">Progress</h3>
          {runs.length > 1 ? (
            <Field label="Run">
              {({ id }) => (
                <Select
                  id={id}
                  size="sm"
                  value={shown?.id ?? ''}
                  onChange={(e) => setPicked(e.target.value)}
                  options={runs.map((r) => ({
                    value: r.id,
                    label: `${r.flow} · ${r.state} · ${new Date(r.startedAt).toLocaleString()}`,
                  }))}
                />
              )}
            </Field>
          ) : null}
          {shown ? (
            <RunProgress key={shown.id} runId={shown.id} />
          ) : (
            <Text muted>No run yet. Start {flow} to send it on its way.</Text>
          )}
        </section>
        <section className="work-col" aria-label="Actions">
          <h3 className="work-col__title">Pull request</h3>
          <PullRequestBox pr={pr} />
          <h3 className="work-col__title">Actions</h3>
          {task ? (
            <StartForm task={task.key} flow={flow} inputs={inputs} disabledWhy={startAction(task, runs).why} />
          ) : null}
          {shown ? <RunActions key={shown.id} runId={shown.id} /> : null}
        </section>
      </div>
    </Dialog>
  )
}

function TaskFacts({ task }: { task: TaskView }) {
  const checked = task.criteria.filter((c) => c.checked).length
  return (
    <>
      <span className="work-chips">
        {task.links.length > 0 ? (
          task.links.map((link) => (
            <a key={`${link.kind}:${link.ref}`} href={issueHref(link)} title={link.title ?? undefined}>
              <Badge tone="info" mono>
                {link.kind} {link.ref}
              </Badge>
            </a>
          ))
        ) : (
          <Text as="span" small muted>
            No issue linked.
          </Text>
        )}
      </span>
      <KeyValues
        label="Task"
        items={[
          { key: 'key', label: 'Key', value: <a href={`#/board/${encodeURIComponent(task.key)}`}>{task.key}</a> },
          { key: 'assignee', label: 'Assignee', value: task.assignee ?? '' },
          {
            key: 'criteria',
            label: 'Criteria',
            value: task.criteria.length > 0 ? `${checked}/${task.criteria.length} checked` : '',
          },
          { key: 'started', label: 'Started', value: task.startedAt ? <Time at={task.startedAt} /> : '' },
        ]}
      />
      {task.description ? (
        <Text as="div" small>
          <span className="work-text">{task.description}</span>
        </Text>
      ) : null}
    </>
  )
}

function PullRequestBox({ pr }: { pr: PullRequestJson | null }) {
  if (!pr)
    return (
      <Text small muted>
        No pull request yet. It shows here once the ship node reports one.
      </Text>
    )
  const ci = ciOf(pr)
  const link = safeHostLink(pr.url)
  return (
    <>
      <span className="work-wrap">
        <a href={`#/pulls/${encodeURIComponent(pr.id)}`}>
          <Mono>#{pr.number}</Mono>
        </a>{' '}
        {pr.title ?? ''}
      </span>
      <span className="work-chips">
        <Badge tone={pr.state === 'merged' ? 'ok' : pr.state === 'open' ? 'info' : 'idle'} dot>
          {pr.state}
          {pr.draft ? ' (draft)' : ''}
        </Badge>
        {pr.state === 'open' ? (
          <Badge
            tone={ci.tone}
            dot
            title={`${pr.checks.success} passed, ${pr.checks.failure} failed, ${pr.checks.pending} running`}
          >
            {ci.label}
          </Badge>
        ) : null}
        {pr.review === 'approved' ? <Badge tone="ok">approved</Badge> : null}
        {pr.review === 'changes_requested' ? <Badge tone="warn">changes requested</Badge> : null}
        {pr.mergeable === false ? <Badge tone="danger">conflict</Badge> : null}
      </span>
      {link ? (
        <a href={link} target="_blank" rel="noreferrer">
          Open on {pr.provider} <Icon name="external-link" />
        </a>
      ) : null}
    </>
  )
}

// A node run's tone: open = working, an outcome a flow treats as trouble = danger, otherwise passed.
const TROUBLE = new Set(['failed', 'stopped', 'cancelled', 'aborted'])
const nodeTone = (n: FlowNodeRunJson) => (n.endedAt === null ? 'info' : TROUBLE.has(n.outcome ?? '') ? 'danger' : 'ok')

function nodeMeta(n: FlowNodeRunJson): ReactNode {
  return (
    <>
      {n.endedAt === null ? (n.kind === 'wait' && n.wakeAt ? 'waiting' : 'running') : (n.outcome ?? 'ended')}
      {n.visit > 1 ? ` · visit ${n.visit}` : ''}
      {n.rerun > 0 ? ` · rerun ${n.rerun}` : ''}
      {' · '}
      <Time at={n.endedAt ?? n.startedAt} />
    </>
  )
}

/** The run's stepper over the path of the flow version it started on, its park reason and every node run so far. */
function RunProgress({ runId }: { runId: string }) {
  const read = useFlowRun(runId)
  const run = read.data
  return (
    <Loading data={run} error={read.error}>
      {run ? <RunSteps run={run} /> : null}
    </Loading>
  )
}

function RunSteps({ run }: { run: FlowRunJson }) {
  const doc = useFlow(run.flow, run.version).data?.document ?? null
  const latest = new Map<string, FlowNodeRunJson>()
  for (const n of run.nodes) latest.set(n.node, n)
  const path = doc ? plannedPath(doc) : [...latest.keys()]
  return (
    <>
      <span className="work-chips">
        <Badge tone={flowRunTone(run.state)} dot>
          {run.flow} {run.state}
        </Badge>
        <Text as="span" small muted>
          v{run.version} · started <Time at={run.startedAt} />
          {run.reruns > 0 ? ` · ${run.reruns} reruns` : ''}
        </Text>
      </span>
      {run.state === 'parked' ? <Banner tone="warn">{run.reason ?? 'Parked: it needs a person.'}</Banner> : null}
      <ol className="work-steps" aria-label={`Steps of ${run.flow}`}>
        {path.map((node) => {
          const n = latest.get(node)
          return (
            <li key={node} className={`work-step${n ? '' : ' is-pending'}`}>
              <span className="work-step__dot">
                <Dot tone={n ? nodeTone(n) : 'idle'} live={n?.endedAt === null && run.state === 'running'} />
              </span>
              <span>
                <span className="work-step__name">{node}</span>
                <span className="work-step__meta">
                  {' '}
                  {doc?.nodes[node]?.kind ?? n?.kind}
                  {n ? <> · {nodeMeta(n)}</> : null}
                </span>
                {n?.run ? (
                  <Text as="div" small muted>
                    <a href={`#/runs/${encodeURIComponent(n.run.id)}`}>job run</a>{' '}
                    <Badge tone={runTone(n.run.state)}>{n.run.state}</Badge>
                  </Text>
                ) : null}
              </span>
            </li>
          )
        })}
      </ol>
      <h3 className="work-col__title">History</h3>
      <KeyValues
        label="Node runs"
        items={run.nodes.map((n, i) => ({
          key: `${i}`,
          label: `${n.node}${n.branch ? ` (${n.branch})` : ''}`,
          value: (
            <Text as="span" small>
              <Dot tone={nodeTone(n)} /> {nodeMeta(n)}
            </Text>
          ),
        }))}
      />
      {run.endedAt ? (
        <Text small muted>
          Ended <Time at={run.endedAt} />.
        </Text>
      ) : null}
    </>
  )
}

/** Cancel, resume and rerun of one run, each off with its reason when the run's state does not allow it. */
function RunActions({ runId }: { runId: string }) {
  const read = useFlowRun(runId)
  const run = read.data
  return run ? <RunActionForms run={run} /> : null
}

function RunActionForms({ run }: { run: FlowRunJson }) {
  const doc = useFlow(run.flow, run.version).data?.document ?? null
  const actions = runActions(run, doc)
  const { cancel } = useWorkWrites()
  const toast = useToast()
  const send = async (what: string, write: () => Promise<unknown>) => {
    try {
      await write()
      toast({ text: `${run.flow} run ${what}.`, tone: 'ok' })
    } catch (err) {
      toast({ text: refusal(err), tone: 'danger' })
    }
  }
  return (
    <>
      <div className="work-actions">
        <Button
          variant="danger"
          icon="square"
          confirm="Cancel the run?"
          disabled={!actions.cancel.enabled || cancel.pending}
          title={actions.cancel.why ?? 'Cancels its open nodes and stops their job runs.'}
          onClick={() => void send('cancelled', () => cancel.write({ id: run.id }))}
        >
          Cancel run
        </Button>
      </div>
      {actions.cancel.why ? (
        <Text small muted>
          {actions.cancel.why}
        </Text>
      ) : null}
      <ResumeForm run={run} doc={doc} why={actions.resume.why} send={send} />
      <RerunForm run={run} why={actions.rerun.why} send={send} />
    </>
  )
}

type Send = (what: string, write: () => Promise<unknown>) => Promise<void>
type AskField = { type: string; description?: string; enum?: (string | number | boolean | null)[] }

// The answer a park's `ask` wants, typed back from the form's strings (the server checks it against the same schema).
function answerOf(fields: [string, AskField][], typed: Record<string, string>): Record<string, unknown> {
  const answer: Record<string, unknown> = {}
  for (const [name, field] of fields) {
    const text = (typed[name] ?? '').trim()
    if (text === '') continue
    answer[name] =
      field.type === 'number' || field.type === 'integer'
        ? Number(text)
        : field.type === 'boolean'
          ? text === 'true'
          : text
  }
  return answer
}

function ResumeForm({
  run,
  doc,
  why,
  send,
}: {
  run: FlowRunJson
  doc: FlowDocumentJson | null
  why: string | null
  send: Send
}) {
  const { resume } = useWorkWrites()
  const [typed, setTyped] = useState<Record<string, string>>({})
  const park = run.nodes.at(-1)
  const ask = (park?.data as { ask_schema?: { properties?: Record<string, AskField> } } | undefined)?.ask_schema
  const fields = Object.entries(ask?.properties ?? {})
  const submit = (event: FormEvent) => {
    event.preventDefault()
    void send('resumed', () => resume.write({ id: run.id, answer: answerOf(fields, typed) }))
  }
  return (
    <form className="work-form" onSubmit={submit} aria-label="Resume">
      {why === null
        ? fields.map(([name, field]) => (
            <Field key={name} label={name} hint={field.description}>
              {({ id, describedBy }) =>
                field.enum || field.type === 'boolean' ? (
                  <Select
                    id={id}
                    aria-describedby={describedBy}
                    value={typed[name] ?? ''}
                    onChange={(e) => setTyped((t) => ({ ...t, [name]: e.target.value }))}
                    options={[
                      { value: '', label: '(none)' },
                      ...(field.enum ?? [true, false]).map((v) => ({ value: String(v), label: String(v) })),
                    ]}
                  />
                ) : (
                  <Input
                    id={id}
                    aria-describedby={describedBy}
                    value={typed[name] ?? ''}
                    onChange={(e) => setTyped((t) => ({ ...t, [name]: e.target.value }))}
                  />
                )
              }
            </Field>
          ))
        : null}
      <div className="work-actions">
        <Button
          type="submit"
          icon="play"
          disabled={why !== null || resume.pending || doc === null}
          title={why ?? undefined}
        >
          Resume
        </Button>
      </div>
      {why ? (
        <Text small muted>
          {why}
        </Text>
      ) : null}
    </form>
  )
}

function RerunForm({ run, why, send }: { run: FlowRunJson; why: string | null; send: Send }) {
  const { rerun } = useWorkWrites()
  const nodes = rerunNodes(run)
  const [from, setFrom] = useState(nodes.at(-1) ?? '')
  const [reason, setReason] = useState('')
  const submit = (event: FormEvent) => {
    event.preventDefault()
    void send(`rerun from ${from}`, () => rerun.write({ id: run.id, from, reason: reason.trim() || undefined }))
  }
  return (
    <form className="work-form" onSubmit={submit} aria-label="Rerun">
      {why === null ? (
        <>
          <Field
            label="Rerun from"
            hint="The node runs again with what it was entered with; the nodes before it do not."
          >
            {({ id, describedBy }) => (
              <Select
                id={id}
                aria-describedby={describedBy}
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                options={nodes.map((n) => ({ value: n, label: n }))}
              />
            )}
          </Field>
          <Field label="Reason">
            {({ id }) => <Input id={id} value={reason} onChange={(e) => setReason(e.target.value)} />}
          </Field>
        </>
      ) : null}
      <div className="work-actions">
        <Button
          type="submit"
          icon="rotate-cw"
          disabled={why !== null || from === '' || rerun.pending}
          title={why ?? undefined}
        >
          Rerun
        </Button>
      </div>
      {why ? (
        <Text small muted>
          {why}
        </Text>
      ) : null}
    </form>
  )
}
