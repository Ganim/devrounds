import { type FormEvent, type ReactNode, useState } from 'react'
import type { FlowDocumentJson, FlowNodeRunJson, FlowRunJson, PullRequestJson, TaskView } from '../../data/contract.ts'
import {
  galleryItem,
  useArtifacts,
  useFlow,
  useFlowRun,
  useMergeBox,
  usePullRequestConflicts,
  useRunLog,
  useSession,
  useTaskFlowRuns,
  useTriageItem,
} from '../../data/resources.ts'
import { useWorkWrites } from '../../data/work.ts'
import { orderOf, overlapsOf } from '../../lib/merge.ts'
import { lastReportText, stateOf } from '../../lib/sessions.ts'
import { runTone, taskTone } from '../../lib/tones.ts'
import {
  ArtifactGallery,
  Badge,
  Banner,
  Button,
  Dialog,
  Dot,
  ErrorBox,
  Field,
  Gantt,
  Icon,
  Input,
  KeyValues,
  Loading,
  LogView,
  MergeBox,
  Mono,
  PullConflicts,
  Select,
  SessionThread,
  Text,
  Textarea,
  Time,
  useNow,
  useToast,
} from '../../ui/index.ts'
import { TriageColumns, TriageFacts } from './TriagePanel.tsx'
import { refusal, StartForm } from './WorkForms.tsx'
import {
  ciOf,
  flowRunTone,
  issueHref,
  plannedPath,
  rerunNodes,
  runActions,
  safeHostLink,
  sessionsOf,
  startAction,
} from './work.ts'

/**
 * One task of the work board in a modal (cx-env `boardTaskPanel`): the task and its issue links, the progress of one of
 * its runs (the newest unless another is picked) as a stepper over the flow's path, where each node's log opens in
 * place, with every node run below; then the pull request, the agent session's conversation and what a person may do
 * now. Three columns that scroll by themselves; the modal never scrolls as a whole (a bottom sheet on a phone, where
 * they stack).
 */
export function BoardTaskDialog({
  taskKey,
  task,
  flow,
  inputs,
  flows,
  pr,
  doc,
  triageInputs,
  onClose,
}: {
  taskKey: string
  task: TaskView | null
  flow: string
  /** The board flow's latest document: promote asks for the issue its requires_link wants. */
  doc: FlowDocumentJson | null
  inputs: string[]
  /** The triage flow's run input; null when the project has none (TriagePanel). */
  triageInputs: string[] | null
  /** The board's flows (the flow and its pull request flow): the task's runs of other flows are not shown. */
  flows: string[]
  pr: PullRequestJson | null
  onClose: () => void
}) {
  const [picked, setPicked] = useState<string | null>(null)
  // The task's own runs (newest first), read when the modal opens: the board holds only each task's newest.
  const read = useTaskFlowRuns(taskKey)
  const triage = useTriageItem(taskKey)
  const runs = (read.data ?? []).filter((r) => flows.includes(r.flow))
  const shown = runs.find((r) => r.id === picked) ?? runs[0] ?? null
  const now = useNow()
  // Every try of the task on one time axis (cx-env tries Gantt, parity row 26): picking a bar shows that run below.
  const runPicker =
    runs.length > 1 ? (
      <Gantt
        label={`Tries of ${taskKey}`}
        now={now}
        selected={shown?.id ?? null}
        onSelect={setPicked}
        rows={[...runs].reverse().map((r, i) => ({
          key: r.id,
          label: `Try ${i + 1}`,
          sub: `${r.flow} · ${r.state}`,
          span: { start: Date.parse(r.startedAt), end: r.endedAt ? Date.parse(r.endedAt) : null },
          tone: flowRunTone(r.state),
          title: `Try ${i + 1}: ${r.flow} ${r.state}, started ${new Date(r.startedAt).toLocaleString()}`,
        }))}
      />
    ) : null
  const start = task ? (
    <StartForm task={task.key} flow={flow} inputs={inputs} disabledWhy={startAction(task, runs).why} />
  ) : null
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
          <TaskArtifacts taskKey={taskKey} />
          {task ? <TriageFacts task={task.key} item={triage.data} /> : null}
        </section>
        {shown ? (
          <RunColumns key={shown.id} runId={shown.id} picker={runPicker} pr={pr} start={start} />
        ) : task && triage.data ? (
          // Not delivered yet: the triager's plan and questions, and promote in place of a bare start.
          <TriageColumns
            task={task}
            item={triage.data}
            flow={flow}
            doc={doc}
            inputs={inputs}
            triageInputs={triageInputs}
          />
        ) : (
          <>
            <section className="work-col" aria-label="Progress">
              <h3 className="work-col__title">Progress</h3>
              <Loading data={read.data} error={read.error}>
                <Text muted>No run yet. Start {flow} to send it on its way.</Text>
              </Loading>
            </section>
            <section className="work-col" aria-label="Actions">
              <h3 className="work-col__title">Pull request</h3>
              <PullRequestBox pr={pr} />
              <h3 className="work-col__title">Actions</h3>
              {start}
            </section>
          </>
        )}
      </div>
    </Dialog>
  )
}

// What the task's runs uploaded with artifact_put (P4-T07), every run's; nothing when there is none.
function TaskArtifacts({ taskKey }: { taskKey: string }) {
  const artifacts = useArtifacts(new URLSearchParams({ task: taskKey })).data?.artifacts ?? []
  if (artifacts.length === 0) return null
  return (
    <>
      <h3 className="work-col__title">Artifacts</h3>
      <ArtifactGallery label={`Artifacts of ${taskKey}`} items={artifacts.map(galleryItem)} />
    </>
  )
}

/**
 * The progress and actions columns of one run. The conversation shown is the agent session of the run's newest job
 * node that has one, until the stepper picks another node's.
 */
function RunColumns({
  runId,
  picker,
  pr,
  start,
}: {
  runId: string
  picker: ReactNode
  pr: PullRequestJson | null
  start: ReactNode
}) {
  const read = useFlowRun(runId)
  const run = read.data
  const sessions = run ? sessionsOf(run) : []
  const [pickedSession, setPickedSession] = useState<string | null>(null)
  const talk = sessions.find((s) => s.session === pickedSession) ?? sessions[0] ?? null
  return (
    <>
      <section className="work-col" aria-label="Progress">
        <h3 className="work-col__title">Progress</h3>
        {picker}
        <Loading data={run} error={read.error}>
          {run ? <RunSteps run={run} talking={talk?.session ?? null} onTalk={setPickedSession} /> : null}
        </Loading>
      </section>
      <section className="work-col" aria-label="Actions">
        <h3 className="work-col__title">Pull request</h3>
        <PullRequestBox pr={pr} />
        <h3 className="work-col__title">Conversation</h3>
        {talk ? (
          <SessionConversation key={talk.session} sessionId={talk.session} node={talk.node} />
        ) : (
          <Text small muted>
            No agent session on this run yet. A job node that runs an agent shows its conversation here.
          </Text>
        )}
        <h3 className="work-col__title">Actions</h3>
        {start}
        {run ? <RunActionForms run={run} /> : null}
      </section>
    </>
  )
}

/**
 * The agent session of a job node, as the sessions page shows it (ui/patterns/SessionThread): what was sent to it and
 * what it last reported. Instructions are sent from the session's own page, where the composer is.
 */
function SessionConversation({ sessionId, node }: { sessionId: string; node: string }) {
  const read = useSession(sessionId)
  const s = read.data
  const report = s ? lastReportText(s) : null
  return (
    <Loading data={s} error={read.error}>
      {s ? (
        <>
          <span className="work-chips">
            <Badge tone={stateOf(s.state).tone} dot>
              {stateOf(s.state).label}
            </Badge>
            <Text as="span" small muted>
              {node} · <Mono>{s.jobType}</Mono>
            </Text>
            <a href={`#/sessions/${encodeURIComponent(s.id)}`}>
              Open session <Icon name="external-link" />
            </a>
          </span>
          <div className="work-thread">
            <SessionThread
              label={`Conversation of ${node}`}
              instructions={s.instructions}
              report={report ? `${stateOf(s.state).label}: ${report}` : null}
            />
          </div>
        </>
      ) : null}
    </Loading>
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
      {pr.state === 'open' ? <OpenPullRequest pr={pr} /> : null}
    </>
  )
}

// An open pull request's conflicts and merge box in the modal (parity rows 26, 30), the same the pull request panel
// shows, so the task is shipped without leaving the board.
function OpenPullRequest({ pr }: { pr: PullRequestJson }) {
  const map = usePullRequestConflicts(pr.repo).data
  const box = useMergeBox(pr)
  return (
    <>
      {map ? (
        <PullConflicts
          base={pr.mergeable}
          overlaps={overlapsOf(map, pr.id)}
          order={orderOf(map, pr.id)}
          hrefOf={(id) => `#/pulls/${encodeURIComponent(id)}`}
        />
      ) : null}
      <MergeBox {...box} />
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

const ENDED_RUN = new Set(['finished', 'failed', 'stopped', 'orphaned', 'skipped'])
// The most lines a node's log shows in the modal: past it the run page has the rest, so a long agent log never grows
// the column without bound.
const NODE_LOG_LINES = 2000

/** One node's job log, loaded only once opened (useRunLog: first page, then "more", live tail while it runs). */
function NodeLog({ runId, state }: { runId: string; state: string }) {
  const { lines, live, error, loading, more } = useRunLog(runId, ENDED_RUN.has(state))
  const capped = lines.length >= NODE_LOG_LINES
  return (
    <div className="work-log">
      <ErrorBox error={error} />
      <LogView
        label="Node log"
        height={220}
        lines={[...lines.slice(0, NODE_LOG_LINES).map((line) => line.text), ...(capped ? [] : live)]}
        empty={loading ? 'Loading...' : 'No output yet.'}
      />
      <Text as="div" small muted>
        {more !== null && !capped ? (
          <Button size="sm" variant="ghost" icon="chevron-down" disabled={loading} onClick={more}>
            more
          </Button>
        ) : null}
        {capped ? `First ${NODE_LOG_LINES} lines; ` : ''}
        <a href={`#/runs/${encodeURIComponent(runId)}`}>open the job run</a>
      </Text>
    </div>
  )
}

/** The run's stepper over the path of the flow version it started on, its park reason and every node run so far. */
function RunSteps({
  run,
  talking,
  onTalk,
}: {
  run: FlowRunJson
  /** The session whose conversation the modal shows, marked on its node. */
  talking: string | null
  onTalk: (session: string) => void
}) {
  const doc = useFlow(run.flow, run.version).data?.document ?? null
  const [logOf, setLogOf] = useState<string | null>(null)
  const now = useNow()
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
                  <span className="work-step__tools">
                    <Badge tone={runTone(n.run.state)}>{n.run.state}</Badge>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={logOf === node ? 'chevron-down' : 'chevron-right'}
                      aria-expanded={logOf === node}
                      onClick={() => setLogOf(logOf === node ? null : node)}
                    >
                      log
                    </Button>
                    {n.session ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="message-square"
                        aria-pressed={talking === n.session}
                        disabled={talking === n.session}
                        title={talking === n.session ? 'Its conversation is shown' : 'Show its agent conversation'}
                        onClick={() => onTalk(n.session as string)}
                      >
                        conversation
                      </Button>
                    ) : null}
                  </span>
                ) : null}
                {n?.run && logOf === node ? <NodeLog key={n.run.id} runId={n.run.id} state={n.run.state} /> : null}
              </span>
            </li>
          )
        })}
      </ol>
      <h3 className="work-col__title">History</h3>
      {/* Every node run on the run's time axis (parity row 26): where the time went, a rerun or a revisit shows twice. */}
      <Gantt
        label={`Node runs of ${run.flow}`}
        now={now}
        rows={run.nodes.map((n, i) => ({
          key: `${i}`,
          label: `${n.node}${n.branch ? ` (${n.branch})` : ''}`,
          sub: nodeMeta(n),
          span: { start: Date.parse(n.startedAt), end: n.endedAt ? Date.parse(n.endedAt) : null },
          tone: nodeTone(n),
          title: `${n.node}: ${n.endedAt === null ? 'open' : (n.outcome ?? 'ended')}, started ${new Date(n.startedAt).toLocaleString()}`,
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

/**
 * Cancel (running) or dismiss (parked), resume and rerun of one run, each off with its reason when the run's state
 * does not allow it.
 */
function RunActionForms({ run }: { run: FlowRunJson }) {
  const doc = useFlow(run.flow, run.version).data?.document ?? null
  const actions = runActions(run, doc)
  const { cancel } = useWorkWrites()
  const toast = useToast()
  const [dismissing, setDismissing] = useState(false)
  const send = async (what: string, write: () => Promise<unknown>) => {
    try {
      await write()
      toast({ text: `${run.flow} run ${what}.`, tone: 'ok' })
    } catch (err) {
      toast({ text: refusal(err), tone: 'danger' })
    }
  }
  const parked = run.state === 'parked'
  return (
    <>
      <div className="work-actions">
        {parked ? (
          <Button
            variant="danger"
            icon="x"
            disabled={!actions.dismiss.enabled || cancel.pending}
            title="Cancels the parked run with a reason; it leaves Needs a person and no longer resumes."
            onClick={() => setDismissing(true)}
          >
            Dismiss run
          </Button>
        ) : (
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
        )}
      </div>
      {!parked && actions.cancel.why ? (
        <Text small muted>
          {actions.cancel.why}
        </Text>
      ) : null}
      <ResumeForm run={run} doc={doc} why={actions.resume.why} send={send} />
      <RerunForm run={run} why={actions.rerun.why} send={send} />
      <Dialog
        open={dismissing}
        onClose={() => setDismissing(false)}
        title={`Dismiss the parked ${run.flow} run`}
        subtitle={`${run.task} · ${run.reason ?? 'parked'}`}
      >
        {dismissing ? (
          <DismissForm
            pending={cancel.pending}
            onDismiss={(reason) =>
              send('dismissed', async () => {
                await cancel.write({ id: run.id, reason })
                setDismissing(false)
              })
            }
          />
        ) : null}
      </Dialog>
    </>
  )
}

// `devrounds flow cancel <run> --reason`: the reason is the run's and the plan event's, so it is required (DR101).
function DismissForm({ pending, onDismiss }: { pending: boolean; onDismiss: (reason: string) => void }) {
  const [reason, setReason] = useState('')
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (reason.trim() !== '') onDismiss(reason.trim())
  }
  return (
    <form className="work-form" onSubmit={submit} aria-label="Dismiss">
      <Text small muted>
        The run ends cancelled and leaves Needs a person. It no longer resumes; a rerun from a node stays possible.
      </Text>
      <Field label="Reason" hint="Kept on the run and in the task's history.">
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
        <Button type="submit" variant="danger" icon="x" disabled={reason.trim() === '' || pending}>
          Dismiss run
        </Button>
      </div>
    </form>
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
