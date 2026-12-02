import type { RunJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { galleryItem, useArtifacts, useRun, useRunAction, useRunLog, useStepBaselines } from '../../data/resources.ts'
import { formatBytes, formatDuration, formatTokens, formatUsd, when } from '../../lib/format.ts'
import {
  ArtifactGallery,
  Button,
  Card,
  CodeBlock,
  ErrorBox,
  KeyValues,
  Loading,
  LogView,
  Mono,
  Section,
  Stack,
  Table,
  Text,
  useToast,
} from '../../ui/index.ts'
import { RunFeedback } from './RunFeedback.tsx'
import { RunState } from './RunState.tsx'

const ENDED = ['finished', 'failed', 'stopped', 'orphaned', 'skipped']

// Outcome and failure summary first, then timeline, durations, resources, steps, delays, and the log last: the same
// order as `devrounds run show`.
export function RunPage({ runId }: { runId: string }) {
  const run = useRun(runId)
  const r = run.data
  return (
    <Loading data={r} error={run.error}>
      {r ? (
        <Stack gap="lg">
          <Card padding="sm">
            <Stack gap="sm">
              <Section
                title={
                  <>
                    <RunState state={r.state} failureClass={r.outcome.failureClass} cached={r.cachedFrom !== null} />
                    <Mono>{r.id}</Mono>
                  </>
                }
                actions={
                  <>
                    {/* A terminal session's live run: its console opens in the terminal panel (P5-T17). */}
                    {r.terminalSession && r.state === 'running' ? (
                      <Button
                        size="sm"
                        icon="terminal"
                        onClick={() => {
                          location.hash = `#/terminal/${r.terminalSession}`
                        }}
                      >
                        Terminal
                      </Button>
                    ) : null}
                    <RunActions runId={r.id} ended={ENDED.includes(r.state)} queued={r.state === 'queued'} />
                  </>
                }
              />
              {r.cachedFrom ? (
                <Text muted>
                  cached from{' '}
                  <a href={`#/runs/${r.cachedFrom}`}>
                    <Mono>{r.cachedFrom}</Mono>
                  </a>
                  : nothing ran
                </Text>
              ) : null}
              <Text>
                {r.jobType} · queue {r.queue} · on {r.machine ?? 'no machine yet'} · attempt {r.attempt} ({r.cause})
                {r.task ? ` · task ${r.task}` : ''}
                {r.outcome.exitCode === null ? '' : ` · exit ${r.outcome.exitCode}`}
              </Text>
              {r.outcome.failureSummary ? <CodeBlock tone="danger">{r.outcome.failureSummary}</CodeBlock> : null}
              {r.state === 'queued' && new Date(r.notBefore).getTime() > Date.now() ? (
                <Text muted>not placed before {when(r.notBefore)}</Text>
              ) : null}
              {r.state === 'queued' && r.prioritizedAt ? (
                <Text muted>prioritized {when(r.prioritizedAt)}: first in its queue</Text>
              ) : null}
            </Stack>
          </Card>

          {/* A live run has no outcome to judge yet; the server refuses a rating on one (DR351). */}
          {ENDED.includes(r.state) ? <RunFeedback runId={r.id} /> : null}

          <Section title="Timeline and durations">
            <KeyValues
              label="Timeline and durations"
              items={[
                { key: 'queued', label: 'Queued', value: when(r.timeline.queuedAt) },
                { key: 'offered', label: 'Offered', value: when(r.timeline.offeredAt) },
                { key: 'admitted', label: 'Admitted', value: when(r.timeline.admittedAt) },
                { key: 'started', label: 'Started', value: when(r.timeline.startedAt) },
                { key: 'finished', label: 'Finished', value: when(r.timeline.finishedAt) },
                { key: 'wait', label: 'Queue wait', value: formatDuration(r.durations.queueWaitMs) },
                { key: 'admission', label: 'Admission delay', value: formatDuration(r.durations.admissionDelayMs) },
                { key: 'run', label: 'Run time', value: formatDuration(r.durations.runTimeMs) },
                { key: 'total', label: 'Total', value: formatDuration(r.durations.totalMs) },
              ]}
            />
          </Section>

          <Section title="Resources">
            <KeyValues
              label="Resources"
              items={[
                { key: 'peak', label: 'Peak private', value: formatBytes(r.resources.peak) },
                {
                  key: 'p95',
                  label: 'p95 / p50 private',
                  value: `${formatBytes(r.resources.p95)} / ${formatBytes(r.resources.p50)}`,
                },
                {
                  key: 'cpu',
                  label: 'CPU',
                  value: r.resources.cpuSeconds === null ? '—' : `${r.resources.cpuSeconds} s`,
                },
                { key: 'swept', label: 'Processes swept', value: String(r.resources.swept ?? '—') },
                { key: 'windows', label: 'Visible windows', value: String(r.resources.visibleWindows ?? '—') },
              ]}
            />
          </Section>

          {r.agent?.usage ? <RunUsage usage={r.agent.usage} /> : null}

          {r.steps.length > 0 ? <RunSteps runId={r.id} steps={r.steps} /> : null}

          {r.delays.length > 0 ? (
            <Section title="Admission delays">
              <Table>
                <thead>
                  <tr>
                    <th>At</th>
                    <th>Reason</th>
                    <th className="dr-num">Position</th>
                    <th className="dr-num">Need</th>
                    <th className="dr-num">Available</th>
                  </tr>
                </thead>
                <tbody>
                  {r.delays.map((d) => (
                    <tr key={`${d.at}-${d.position}`}>
                      <td className="dr-nowrap">
                        <Text as="span" muted>
                          {when(d.at)}
                        </Text>
                      </td>
                      <td>{d.reason}</td>
                      <td className="dr-num">{d.position}</td>
                      <td className="dr-num">{formatBytes(d.needBytes)}</td>
                      <td className="dr-num">{formatBytes(d.availableBytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </Section>
          ) : null}

          <RunArtifacts runId={r.id} />

          <Section title="Log">
            <RunLog key={r.id} runId={r.id} ended={ENDED.includes(r.state)} />
          </Section>
        </Stack>
      ) : null}
    </Loading>
  )
}

// What an agent run spent, as the runtime reported it once the run ended (P5-T34).
function RunUsage({ usage }: { usage: NonNullable<NonNullable<RunJson['agent']>['usage']> }) {
  return (
    <Section title="Tokens and cost">
      <KeyValues
        label="Tokens and cost"
        items={[
          { key: 'in', label: 'Tokens in', value: formatTokens(usage.tokensIn) },
          { key: 'out', label: 'Tokens out', value: formatTokens(usage.tokensOut) },
          { key: 'read', label: 'Cache read', value: formatTokens(usage.cacheRead) },
          { key: 'write', label: 'Cache write', value: formatTokens(usage.cacheWrite) },
          { key: 'cost', label: 'Cost', value: formatUsd(usage.costUsd) },
          { key: 'source', label: 'Reported by', value: usage.source },
        ]}
      />
    </Section>
  )
}

// Each step with how long the same step took in the job type's other runs of the last week (p50 / p90, P5-T34): a
// step far over its p90 is the slow one. A step no other run had shows no baseline. The baseline sits under the step
// name, so the drawer's narrow table keeps it in view.
function RunSteps({ runId, steps }: { runId: string; steps: RunJson['steps'] }) {
  const baselines = useStepBaselines(runId).data
  const byName = new Map(baselines?.steps.map((b) => [b.name, b]) ?? [])
  return (
    <Section title="Steps">
      <Table>
        <thead>
          <tr>
            <th className="dr-num">#</th>
            <th>Step</th>
            <th>Outcome</th>
            <th>Started</th>
            <th className="dr-num">Took</th>
          </tr>
        </thead>
        <tbody>
          {steps.map((s) => {
            const b = byName.get(s.name)
            return (
              <tr key={s.step}>
                <td className="dr-num">{s.step}</td>
                <td className="dr-nowrap">
                  {s.name}
                  {b ? (
                    <Text as="div" small muted>
                      p50 {formatDuration(b.p50Ms)} · p90 {formatDuration(b.p90Ms)} ({b.samples} in{' '}
                      {baselines?.windowDays} d)
                    </Text>
                  ) : null}
                </td>
                <td>
                  <RunState state={s.outcome ?? 'running'} />
                </td>
                <td className="dr-nowrap">
                  <Text as="span" muted>
                    {when(s.startedAt)}
                  </Text>
                </td>
                <td className="dr-num">
                  {formatDuration(
                    s.finishedAt ? new Date(s.finishedAt).getTime() - new Date(s.startedAt).getTime() : null,
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </Table>
    </Section>
  )
}

// What the run uploaded with artifact_put (P4-T07); most runs upload nothing, so no section then.
function RunArtifacts({ runId }: { runId: string }) {
  const artifacts = useArtifacts(new URLSearchParams({ run: runId })).data?.artifacts ?? []
  if (artifacts.length === 0) return null
  return (
    <Section
      title="Artifacts"
      actions={<a href={`#/artifacts?run=${encodeURIComponent(runId)}`}>All artifacts of this run</a>}
    >
      <ArtifactGallery label="Artifacts of this run" items={artifacts.map(galleryItem)} />
    </Section>
  )
}

// Stop a live run (`run stop`; a second click confirms, as cx-env's destructive buttons do) or retry an ended one: a
// new attempt of the same job, opened here once queued. A failure (DR350 machine unreachable, DR351 already ended)
// shows as a toast with its hint; the live stream then shows the run as it is.
// A queued run can also go first in its queue (`run prioritize`, P5-T34); the queue priority still ranks the queues.
function RunActions({ runId, ended, queued }: { runId: string; ended: boolean; queued: boolean }) {
  const action = useRunAction()
  const toast = useToast()
  const fail = (err: ApiError) =>
    toast({ text: `${err.code} ${err.message}${err.hint ? ` ${err.hint}` : ''}`, tone: 'danger' })
  const stop = (
    <Button
      size="sm"
      variant="danger"
      icon="square"
      confirm="Stop this run?"
      disabled={action.pending}
      onClick={() =>
        action.run({ id: runId, verb: 'stop' }).then(() => toast({ text: 'Run stopped.', tone: 'ok' }), fail)
      }
    >
      Stop
    </Button>
  )
  if (queued) {
    return (
      <>
        <Button
          size="sm"
          icon="arrow-up"
          disabled={action.pending}
          onClick={() =>
            action
              .run({ id: runId, verb: 'prioritize' })
              .then((r) => toast({ text: `First in queue ${r.queue}.`, tone: 'ok' }), fail)
          }
        >
          Prioritize
        </Button>
        {stop}
      </>
    )
  }
  return ended ? (
    <Button
      size="sm"
      icon="rotate-cw"
      disabled={action.pending}
      onClick={() =>
        action.run({ id: runId, verb: 'retry' }).then((next) => {
          toast({ text: `Queued attempt ${next.attempt}.`, tone: 'ok' })
          location.hash = `#/runs/${next.id}`
        }, fail)
      }
    >
      Retry
    </Button>
  ) : (
    stop
  )
}

// The first log page, then one more page per "more", and a running run's lines as they come (useRunLog).
function RunLog({ runId, ended }: { runId: string; ended: boolean }) {
  const { lines, live, error, loading, more } = useRunLog(runId, ended)
  return (
    <>
      <ErrorBox error={error} />
      <LogView
        label="Run log"
        lines={[...lines.map((line) => line.text), ...live]}
        empty={loading ? 'Loading...' : 'No output yet.'}
      />
      {more !== null ? (
        <div>
          <Button size="sm" variant="ghost" icon="chevron-down" disabled={loading} onClick={more}>
            more
          </Button>
        </div>
      ) : null}
    </>
  )
}
