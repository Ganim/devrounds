import type { GateJson } from '../../data/contract.ts'
import { useGate } from '../../data/resources.ts'
import { formatBytes, formatDuration, shortId, when } from '../../lib/format.ts'
import { runTone } from '../../lib/tones.ts'
import { Badge, Card, CodeBlock, KeyValues, Loading, Mono, Section, Stack, Table, Text } from '../../ui/index.ts'
import { GateState } from './GateState.tsx'

// Why a queued check waits, as `gate show` prints it (scheduler/placeable.ts).
function unplacedText(u: GateJson['checks'][number]['unplaced']): string | null {
  if (u === null) return null
  switch (u.reason) {
    case 'queue_paused':
      return `queue ${u.queue} is paused`
    case 'no_machine':
      return 'no machine can take it'
    case 'budget':
      return "the project's daily agent budget is spent"
    case 'machine_offline':
      return `${u.machine} is offline`
    case 'memory':
      return `${u.machine} has ${formatBytes(u.freeBytes)} free of ${formatBytes(u.needBytes)} needed`
  }
}

// A gate and its checks (GET /gates/:id): failures first, as `gate show` prints them, each linking to its run.
export function GatePage({ gateId }: { gateId: string }) {
  const gate = useGate(gateId)
  const g = gate.data
  const checks = g
    ? [...g.checks].sort(
        (a, b) => Number(b.state === 'failed') - Number(a.state === 'failed') || a.ref.localeCompare(b.ref),
      )
    : []
  return (
    <Loading data={g} error={gate.error}>
      {g ? (
        <Stack gap="lg">
          <Card padding="sm">
            <Stack gap="sm">
              <Section
                title={
                  <>
                    <GateState state={g.state} /> {g.key}
                  </>
                }
                meta={`${g.machine} · ${g.cwd}`}
              />
              {checks
                .filter((c) => c.failureSummary)
                .map((c) => (
                  <CodeBlock key={c.ref} tone="danger">
                    {`${c.ref}: ${c.failureSummary}`}
                  </CodeBlock>
                ))}
            </Stack>
          </Card>
          <KeyValues
            label="Gate"
            items={[
              { key: 'head', label: 'Head', value: g.headSha ? <Mono>{g.headSha}</Mono> : '—' },
              { key: 'dirty', label: 'Dirty', value: g.dirty === null ? 'not reported' : g.dirty ? 'yes' : 'no' },
              {
                key: 'batch',
                label: 'Batch',
                value: (
                  <a href={`#/batches/${g.batch}`}>
                    <Mono>{shortId(g.batch)}</Mono>
                  </a>
                ),
              },
              { key: 'created', label: 'Created', value: when(g.createdAt) },
              { key: 'finished', label: 'Finished', value: when(g.finishedAt) || '—' },
              { key: 'wall', label: 'Wall time', value: formatDuration(g.wallMs) },
            ]}
          />
          <Section title="Checks">
            <Table>
              <thead>
                <tr>
                  <th>Check</th>
                  <th>State</th>
                  <th className="dr-num">Attempt</th>
                  <th className="dr-num">Exit</th>
                  <th className="dr-num">Took</th>
                  <th>Run</th>
                </tr>
              </thead>
              <tbody>
                {checks.map((c) => {
                  const waits = unplacedText(c.unplaced)
                  return (
                    <tr key={c.ref}>
                      <td>
                        {c.ref}
                        {c.jobType === c.ref ? null : (
                          <Text as="span" muted small>
                            {' '}
                            {c.jobType}
                          </Text>
                        )}
                        {waits ? (
                          <Text muted small>
                            waits: {waits}
                          </Text>
                        ) : null}
                      </td>
                      <td>
                        <Badge tone={runTone(c.runState)} notes={[c.failureClass, c.cachedFrom !== null && 'cached']}>
                          {c.runState}
                        </Badge>
                      </td>
                      <td className="dr-num">{c.attempt}</td>
                      <td className="dr-num">{c.exitCode ?? '—'}</td>
                      <td className="dr-num">{formatDuration(c.durationMs)}</td>
                      <td>
                        <a href={`#/runs/${c.runId}`}>
                          <Mono>{shortId(c.runId)}</Mono>
                        </a>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </Table>
          </Section>
        </Stack>
      ) : null}
    </Loading>
  )
}
