import { useState } from 'react'
import type { IndicatorRow } from '../../data/contract.ts'
import { useBalance, useIndicators, useIndicatorsNow } from '../../data/resources.ts'
import { formatBytes, formatDuration } from '../../lib/format.ts'
import { Loading, ProgressBar, Section, Segmented, Stack, Table, Text } from '../../ui/index.ts'

type Period = 'day' | 'week'

const PERIODS = [
  { value: 'day' as const, label: 'Daily' },
  { value: 'week' as const, label: 'Weekly' },
]

export function BalancePage() {
  const [period, setPeriod] = useState<Period>('day')
  const balance = useBalance(period)
  const rows = [...(balance.data ?? [])].reverse()
  const maxDone = Math.max(1, ...rows.map((r) => r.done))
  const maxHours = Math.max(1, ...rows.map((r) => r.hoursInProgress))
  return (
    <Stack gap="lg">
      <Stack>
        <div>
          <Segmented label="Period" options={PERIODS} value={period} onChange={setPeriod} />
        </div>
        <Loading data={balance.data} error={balance.error}>
          <Table>
            <thead>
              <tr>
                <th>{period === 'day' ? 'Day' : 'Week of (Monday)'}</th>
                <th className="dr-num">Done</th>
                <th />
                <th className="dr-num">Opened</th>
                <th className="dr-num">Cancelled</th>
                <th className="dr-num">Hours in progress</th>
                <th />
                <th className="dr-num">Avg cycle (h)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.periodStart}>
                  <td className="dr-nowrap">{r.periodStart}</td>
                  <td className="dr-num">{r.done}</td>
                  <td>
                    <ProgressBar label={`${r.done} done`} tone="ok" value={r.done / maxDone} />
                  </td>
                  <td className="dr-num">{r.opened}</td>
                  <td className="dr-num">{r.cancelled}</td>
                  <td className="dr-num">{r.hoursInProgress}</td>
                  <td>
                    <ProgressBar
                      label={`${r.hoursInProgress} hours in progress`}
                      tone="info"
                      value={r.hoursInProgress / maxHours}
                    />
                  </td>
                  <td className="dr-num">{r.avgCycleHours ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Loading>
      </Stack>
      <RunsSection period={period} />
    </Stack>
  )
}

const pair = (p50: number | null, p90: number | null) => `${formatDuration(p50)} / ${formatDuration(p90)}`
const classes = (r: IndicatorRow) =>
  Object.entries(r.failureClasses)
    .map(([failureClass, n]) => `${failureClass} ${n}`)
    .join(' · ')

// Runs that ended in each local period, by job type, then queues, machines and learned needs as they stand.
function RunsSection({ period }: { period: Period }) {
  const indicators = useIndicators(period)
  const now = useIndicatorsNow()
  const rows = [...(indicators.data ?? [])].sort(
    (a, b) => b.period.localeCompare(a.period) || a.jobType.localeCompare(b.jobType),
  )
  return (
    <>
      <Section title="Runs">
        <Loading data={indicators.data} error={indicators.error}>
          <Table>
            <thead>
              <tr>
                <th>{period === 'day' ? 'Day' : 'Week of (Monday)'}</th>
                <th>Job type</th>
                <th className="dr-num">Runs</th>
                <th className="dr-num">Failed</th>
                <th>Failure classes</th>
                <th className="dr-num">Retries</th>
                <th className="dr-num">Requeues</th>
                <th className="dr-num">Queue wait p50 / p90</th>
                <th className="dr-num">Admission p50</th>
                <th className="dr-num">Run time p50 / p90</th>
                <th className="dr-num">Peak p50 / max</th>
                <th className="dr-num">CPU (s)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.period} ${r.jobType}`}>
                  <td className="dr-nowrap">{r.period}</td>
                  <td>{r.jobType}</td>
                  <td className="dr-num">{r.runs}</td>
                  <td className="dr-num">{r.failed}</td>
                  <td>
                    <Text as="span" muted>
                      {classes(r)}
                    </Text>
                  </td>
                  <td className="dr-num">{r.retries}</td>
                  <td className="dr-num">{r.requeues}</td>
                  <td className="dr-num">{pair(r.queueWaitP50Ms, r.queueWaitP90Ms)}</td>
                  <td className="dr-num">{formatDuration(r.admissionDelayP50Ms)}</td>
                  <td className="dr-num">{pair(r.runTimeP50Ms, r.runTimeP90Ms)}</td>
                  <td className="dr-num">
                    {formatBytes(r.peakP50Bytes)} / {formatBytes(r.peakMaxBytes)}
                  </td>
                  <td className="dr-num">{r.cpuSeconds === null ? '—' : Number(r.cpuSeconds.toFixed(1))}</td>
                </tr>
              ))}
            </tbody>
          </Table>
          {rows.length === 0 ? <Text muted>No runs ended in this window.</Text> : null}
        </Loading>
      </Section>
      <Section title="Now">
        <Loading data={now.data} error={now.error}>
          <Table>
            <thead>
              <tr>
                <th>Queue</th>
                <th className="dr-num">Depth</th>
                <th className="dr-num">Oldest wait</th>
              </tr>
            </thead>
            <tbody>
              {now.data?.queues.map((q) => (
                <tr key={q.key}>
                  <td>{q.key}</td>
                  <td className="dr-num">{q.depth}</td>
                  <td className="dr-num">{formatDuration(q.oldestWaitMs)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
          <Table>
            <thead>
              <tr>
                <th>Machine</th>
                <th className="dr-num">Free</th>
                <th className="dr-num">Reserved</th>
                <th className="dr-num">Reserve</th>
              </tr>
            </thead>
            <tbody>
              {now.data?.machines.map((m) => (
                <tr key={m.name}>
                  <td>{m.name}</td>
                  <td className="dr-num">{formatBytes(m.freeBytes)}</td>
                  <td className="dr-num">{formatBytes(m.reservedBytes)}</td>
                  <td className="dr-num">{formatBytes(m.reserveBytes)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
          <Table>
            <thead>
              <tr>
                <th>Learned need: job type</th>
                <th>Machine</th>
                <th className="dr-num">Need</th>
                <th className="dr-num">Samples</th>
              </tr>
            </thead>
            <tbody>
              {now.data?.learnedNeeds.map((n) => (
                <tr key={`${n.jobType} ${n.machine}`}>
                  <td>{n.jobType}</td>
                  <td>{n.machine}</td>
                  <td className="dr-num">{formatBytes(n.needBytes)}</td>
                  <td className="dr-num">{n.samples}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Loading>
      </Section>
    </>
  )
}
