import { type FormEvent, useMemo, useState } from 'react'
import type { FlowRunJson } from '../../data/contract.ts'
import { useFlowWrites } from '../../data/flows.ts'
import { useFlow, useFlowRun, useFlowRunsOf, usePlan } from '../../data/resources.ts'
import {
  Badge,
  Button,
  Dialog,
  type EditorSelection,
  EmptyState,
  ErrorBox,
  Field,
  GraphEditor,
  Input,
  Loading,
  Mono,
  Select,
  Stack,
  Text,
  Time,
  useToast,
  type XY,
} from '../../ui/index.ts'

import { asDoc, flowRunTone, flowsHref, inputNamesOf, nodeRunTone, observeGraph } from './flows.ts'

/**
 * Observe mode: one run of the flow (`?run=`, else the newest) painted on the graph of the version it ran, kept live by
 * the `flow` topic; its node runs beside it; and starting a new run (the route `devrounds flow run` calls).
 */
export function ObserveView({
  flowKey,
  filters,
  positions,
  vertical,
  selected,
  onSelect,
}: {
  flowKey: string
  filters: URLSearchParams
  positions: Record<string, XY>
  vertical: boolean
  selected: EditorSelection
  onSelect: (selection: EditorSelection) => void
}) {
  const runs = useFlowRunsOf(flowKey)
  const [starting, setStarting] = useState(false)
  const runId = filters.get('run') ?? runs.data?.[0]?.id ?? null
  const go = (changes: Record<string, string | null>) => {
    location.hash = flowsHref(filters, changes)
  }
  const start = (
    <Button icon="play" variant="primary" onClick={() => setStarting(true)}>
      Start run
    </Button>
  )
  return (
    <Stack gap="md">
      <div className="flows-run-bar">
        <Loading data={runs.data} error={runs.error}>
          {(runs.data ?? []).length > 0 ? (
            <Select
              aria-label="Run"
              value={runId ?? ''}
              options={[
                // A run named in the link but older than the newest page still shows.
                ...(runId && !runs.data?.some((r) => r.id === runId) ? [{ value: runId, label: runId }] : []),
                ...(runs.data ?? []).map((r) => ({
                  value: r.id,
                  label: `${r.task} · v${r.version} · ${r.state} · ${new Date(r.startedAt).toLocaleString()}`,
                })),
              ]}
              onChange={(event) => go({ run: event.target.value })}
            />
          ) : null}
        </Loading>
        {start}
      </div>
      {runId ? (
        <RunOnGraph
          key={runId}
          flowKey={flowKey}
          runId={runId}
          positions={positions}
          vertical={vertical}
          selected={selected}
          onSelect={onSelect}
        />
      ) : runs.data ? (
        <EmptyState
          art="flow"
          title="Este flow ainda não rodou"
          text="Cada execução aparece no grafo enquanto anda, passo a passo."
          action={{ label: 'Iniciar execução', icon: 'play', onClick: () => setStarting(true) }}
        />
      ) : null}
      {starting ? (
        <StartRunDialog
          flowKey={flowKey}
          onClose={() => setStarting(false)}
          onStarted={(run) => {
            setStarting(false)
            go({ run: run.id })
          }}
        />
      ) : null}
    </Stack>
  )
}

function RunOnGraph({
  flowKey,
  runId,
  positions,
  vertical,
  selected,
  onSelect,
}: {
  flowKey: string
  runId: string
  positions: Record<string, XY>
  vertical: boolean
  selected: EditorSelection
  onSelect: (selection: EditorSelection) => void
}) {
  const run = useFlowRun(runId)
  // The graph is the version the run ran, not the latest: an edit since does not repaint an old run.
  const version = useFlow(flowKey, run.data?.version)
  const graph = useMemo(
    () => (run.data && version.data ? observeGraph(asDoc(version.data.document), run.data) : null),
    [run.data, version.data],
  )
  if (run.error || version.error) return <ErrorBox error={run.error ?? version.error} />
  if (!run.data || !graph) return <Text muted>Loading the run…</Text>
  const node = selected?.kind === 'node' ? selected.id : null
  return (
    <div className="flows-body flows-body--observe">
      <div className="flows-canvas">
        <GraphEditor
          label={`Run ${runId} of ${flowKey}`}
          nodes={graph.nodes}
          edges={graph.edges}
          positions={positions}
          editable={false}
          selected={selected}
          onSelect={onSelect}
          fitKey={`${flowKey}:observe:${runId}:${vertical}`}
          vertical={vertical}
        />
      </div>
      <aside className="flows-side" aria-label="Run">
        <RunSummary run={run.data} node={node} onClear={() => onSelect(null)} />
      </aside>
    </div>
  )
}

function RunSummary({ run, node, onClear }: { run: FlowRunJson; node: string | null; onClear: () => void }) {
  const shown = node ? run.nodes.filter((n) => n.node === node) : run.nodes
  return (
    <Stack gap="sm">
      <div className="flows-panel-head">
        <h3 className="flows-label">Run</h3>
        <Badge tone={flowRunTone(run.state)} dot>
          {run.state}
        </Badge>
        <Badge mono>v{run.version}</Badge>
      </div>
      <Text small>
        <Mono>{run.task}</Mono> · started <Time at={run.startedAt} />
        {run.endedAt ? (
          <>
            {' '}
            · ended <Time at={run.endedAt} />
          </>
        ) : null}
      </Text>
      {run.reason ? (
        <Text small muted>
          {run.reason}
        </Text>
      ) : null}
      {Object.keys(run.input).length > 0 ? (
        <Text small muted>
          {Object.entries(run.input)
            .map(([k, v]) => `${k}=${v}`)
            .join(' · ')}
        </Text>
      ) : null}
      <div className="flows-panel-head">
        <h3 className="flows-label">{node ? `Visits of ${node}` : 'Steps'}</h3>
        {node ? (
          <Button size="sm" variant="ghost" onClick={onClear}>
            All
          </Button>
        ) : null}
      </div>
      {shown.length === 0 ? (
        <Text small muted>
          Not reached.
        </Text>
      ) : (
        <ol className="flows-steps">
          {shown.map((n) => (
            <li key={`${n.node}:${n.visit}:${n.rerun}:${n.branch ?? ''}`} className="flows-step">
              <Badge tone={nodeRunTone(n)} dot>
                {n.endedAt === null ? 'running' : (n.outcome ?? 'ended')}
              </Badge>
              <Mono>{n.node}</Mono>
              <Text as="span" small muted>
                {n.kind}
                {n.visit > 1 ? ` · visit ${n.visit}` : ''}
                {n.branch ? ` · ${n.branch}` : ''}
                {n.run ? ` · job ${n.run.state}` : ''}
              </Text>
            </li>
          ))}
        </ol>
      )}
    </Stack>
  )
}

// Starting a run is a person's here: the page is signed in with a member's session (the server checks the inputs, the
// job types, requires_link and that the task has no live run of the flow).
function StartRunDialog({
  flowKey,
  onClose,
  onStarted,
}: {
  flowKey: string
  onClose: () => void
  onStarted: (run: FlowRunJson) => void
}) {
  const latest = useFlow(flowKey)
  const plan = usePlan()
  const { start } = useFlowWrites()
  const toast = useToast()
  const tasks = useMemo(
    () =>
      plan.data
        ? [...plan.data.phases.flatMap((p) => p.tasks), ...plan.data.unphased].filter(
            (t) => t.state !== 'done' && t.state !== 'cancelled',
          )
        : [],
    [plan.data],
  )
  const names = useMemo(() => (latest.data ? inputNamesOf(asDoc(latest.data.document)) : []), [latest.data])
  const [task, setTask] = useState('')
  const [input, setInput] = useState<Record<string, string>>({})
  const chosen = task || tasks[0]?.key || ''
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!chosen) return
    start
      .write({ flow: flowKey, task: chosen, input })
      .then((run) => {
        toast({ text: `Started ${flowKey} on ${chosen}.`, tone: 'ok' })
        onStarted(run)
      })
      // The refusal shows in the dialog's error box.
      .catch(() => undefined)
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Start ${flowKey}`}
      subtitle={latest.data ? `Runs v${latest.data.version}, the latest.` : undefined}
      actions={
        <Button variant="primary" icon="play" type="submit" form="start-run" disabled={!chosen || start.pending}>
          Start
        </Button>
      }
    >
      <form id="start-run" className="flows-form" onSubmit={submit}>
        <Loading data={plan.data} error={plan.error}>
          <Field label="Task" hint="The run belongs to it; one live run of a flow per task.">
            {({ id, describedBy }) => (
              <Select
                id={id}
                aria-describedby={describedBy}
                value={chosen}
                options={tasks.map((t) => ({ value: t.key, label: `${t.key} · ${t.title}` }))}
                onChange={(event) => setTask(event.target.value)}
              />
            )}
          </Field>
        </Loading>
        {names.map((name) => (
          <Field key={name} label={`input.${name}`} hint="Read by the flow's templates.">
            {({ id, describedBy }) => (
              <Input
                id={id}
                aria-describedby={describedBy}
                value={input[name] ?? ''}
                onChange={(event) => setInput((all) => ({ ...all, [name]: event.target.value }))}
              />
            )}
          </Field>
        ))}
        <ErrorBox error={start.error} />
      </form>
    </Dialog>
  )
}
