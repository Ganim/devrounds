import type { ApiError } from '../../data/http.ts'
import { galleryItem, useArtifacts, useRun, useRunAction, useRunLog } from '../../data/resources.ts'
import { formatBytes, formatDuration, when } from '../../lib/format.ts'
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
                    <RunActions runId={r.id} ended={ENDED.includes(r.state)} />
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

          {r.steps.length > 0 ? (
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
                  {r.steps.map((s) => (
                    <tr key={s.step}>
                      <td className="dr-num">{s.step}</td>
                      <td>{s.name}</td>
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
                  ))}
                </tbody>
              </Table>
            </Section>
          ) : null}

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
function RunActions({ runId, ended }: { runId: string; ended: boolean }) {
  const action = useRunAction()
  const toast = useToast()
  const fail = (err: ApiError) =>
    toast({ text: `${err.code} ${err.message}${err.hint ? ` ${err.hint}` : ''}`, tone: 'danger' })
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
}

// The first log page, then one more page per "more" (useRunLog).
function RunLog({ runId, ended }: { runId: string; ended: boolean }) {
  const { lines, error, loading, more } = useRunLog(runId, ended)
  return (
    <>
      <ErrorBox error={error} />
      <LogView
        label="Run log"
        lines={lines.map((line) => line.text)}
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
