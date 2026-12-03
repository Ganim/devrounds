import { useState } from 'react'
import type { WorktreeJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import { useEnvironments, useStartRun } from '../../data/resources.ts'
import { formatBytes, shortId } from '../../lib/format.ts'
import { runTone } from '../../lib/tones.ts'
import {
  Badge,
  Button,
  Card,
  CodeBlock,
  EmptyState,
  KeyValues,
  Loading,
  Mono,
  Section,
  Select,
  Stack,
  Table,
  Text,
  Time,
  useToast,
} from '../../ui/index.ts'
import { gateTone, laneTone, safeUrl } from './worktrees.ts'
import './WorktreePanel.css'

// One worktree beside the list (cx-env slot panel): where it is, what runs there now, its last gate and the lane its
// latest environment reading saw. Read from the list's answer, so the panel and the list never disagree.
export function WorktreePanel({ worktreeId }: { worktreeId: string }) {
  const environments = useEnvironments()
  const w = environments.data?.worktrees.find((candidate) => candidate.id === worktreeId)
  return (
    <Loading data={environments.data} error={environments.error}>
      {w ? (
        <Stack gap="lg">
          <Section title={<Mono>{w.cwd}</Mono>} meta={w.machine} />
          <KeyValues
            label="Worktree"
            items={[
              { key: 'machine', label: 'Machine', value: w.machine },
              { key: 'branch', label: 'Branch', value: w.environment?.lane?.branch ?? w.disk?.branch ?? '' },
              {
                key: 'disk',
                label: 'On disk',
                value: w.disk ? (
                  <>
                    {formatBytes(w.disk.bytes)}
                    {w.disk.complete ? '' : '+'}{' '}
                    <Text as="span" muted>
                      scanned <Time at={w.disk.scannedAt} />
                    </Text>
                  </>
                ) : (
                  ''
                ),
              },
              { key: 'runs', label: 'Runs', value: String(w.runs) },
              {
                key: 'last',
                label: 'Last run',
                value: w.lastRun ? (
                  <a href={`#/runs/${w.lastRun.id}`}>
                    {w.lastRun.jobType} <Badge tone={runTone(w.lastRun.state)}>{w.lastRun.state}</Badge>
                  </a>
                ) : (
                  ''
                ),
              },
              {
                key: 'gate',
                label: 'Last gate',
                value: w.lastGate ? (
                  <a href={`#/gates/${w.lastGate.id}`}>
                    {w.lastGate.key} <Badge tone={gateTone(w.lastGate.state)}>{w.lastGate.state}</Badge>
                    {w.lastGate.headSha ? <Mono muted>{` ${w.lastGate.headSha.slice(0, 7)}`}</Mono> : null}
                    {w.lastGate.dirty ? ' (dirty)' : ''}
                  </a>
                ) : (
                  ''
                ),
              },
              { key: 'activity', label: 'Last activity', value: <Time at={w.lastActivity} /> },
            ]}
          />
          <LaneCard worktree={w} />
          <LiveRuns worktree={w} />
          <RunHere worktree={w} jobTypes={environments.data?.jobTypes ?? []} />
        </Stack>
      ) : (
        <EmptyState
          size="section"
          art="branch"
          title="Ambiente não encontrado"
          text="Nada deste projeto rodou nessa worktree recentemente."
          action={{ label: 'Ver ambientes', href: '#/environments' }}
        />
      )}
    </Loading>
  )
}

function LaneCard({ worktree }: { worktree: WorktreeJson }) {
  const env = worktree.environment
  if (!env) {
    return (
      <Card padding="sm">
        <Text muted>
          No run here read its environment. A job type with <Mono>environment</Mono> reads the lane before each run.
        </Text>
      </Card>
    )
  }
  const lane = env.lane
  return (
    <Card padding="sm" className="env-lane">
      <Section
        level={3}
        title={
          lane ? (
            <>
              Lane <Mono>{lane.reference}</Mono> <Badge tone={laneTone(lane.state)}>{lane.state}</Badge>
            </>
          ) : (
            'No lane'
          )
        }
        meta={
          <>
            {env.provider} · mode {env.mode} · read <Time at={env.at} /> by run{' '}
            <a href={`#/runs/${env.runId}`}>
              <Mono>{shortId(env.runId)}</Mono>
            </a>
          </>
        }
      />
      {env.error ? <CodeBlock tone="warn">{env.error}</CodeBlock> : null}
      {lane && lane.units.length > 0 ? (
        <Table dense>
          <thead>
            <tr>
              <th>Unit</th>
              <th>State</th>
              <th>URLs</th>
            </tr>
          </thead>
          <tbody>
            {lane.units.map((u) => (
              <tr key={u.name}>
                <td>
                  <Mono>{u.name}</Mono>
                </td>
                <td>
                  <Badge tone={laneTone(u.state)} dot>
                    {u.state}
                  </Badge>
                </td>
                <td>
                  <span className="env-urls">
                    {u.urls.map((url) => {
                      const href = safeUrl(url)
                      return href ? (
                        <a key={url} href={href} target="_blank" rel="noreferrer">
                          {url}
                        </a>
                      ) : (
                        <Mono key={url}>{url}</Mono>
                      )
                    })}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      ) : null}
    </Card>
  )
}

function LiveRuns({ worktree }: { worktree: WorktreeJson }) {
  if (worktree.live.length === 0) return null
  return (
    <Section title="Running here" level={3}>
      <Table dense>
        <thead>
          <tr>
            <th>Run</th>
            <th>State</th>
            <th>Since</th>
          </tr>
        </thead>
        <tbody>
          {worktree.live.map((r) => (
            <tr key={r.id}>
              <td>
                <a href={`#/runs/${r.id}`}>
                  <Mono>{r.jobType}</Mono>
                </a>
              </td>
              <td>
                <Badge tone={runTone(r.state)}>{r.state}</Badge>
              </td>
              <td>
                <Time at={r.at} />
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Section>
  )
}

// Every action on a worktree is a run of one of the project's job types, pinned to its machine and cwd: reading the
// lane again, starting or stopping it, removing the worktree. The job type says what it does; the page names no tool.
function RunHere({ worktree, jobTypes }: { worktree: WorktreeJson; jobTypes: string[] }) {
  const [jobType, setJobType] = useState('')
  const action = useStartRun()
  const toast = useToast()
  const chosen = jobType || jobTypes[0] || ''
  const fail = (err: ApiError) =>
    toast({ text: `${err.code} ${err.message}${err.hint ? ` ${err.hint}` : ''}`, tone: 'danger' })
  return (
    <Section title="Run here" level={3}>
      {jobTypes.length === 0 ? (
        <Text muted>This project has no job types yet.</Text>
      ) : (
        <div className="env-run">
          <Select
            aria-label="Job type"
            size="sm"
            value={chosen}
            onChange={(event) => setJobType(event.target.value)}
            options={jobTypes.map((key) => ({ value: key, label: key }))}
          />
          <Button
            size="sm"
            icon="play"
            disabled={action.pending || !chosen}
            onClick={() =>
              action.start({ jobType: chosen, cwd: worktree.cwd, machine: worktree.machine }).then((run) => {
                toast({ text: `Queued ${chosen} on ${worktree.machine}.`, tone: 'ok' })
                location.hash = `#/runs/${run.id}`
              }, fail)
            }
          >
            Run
          </Button>
        </div>
      )}
    </Section>
  )
}
