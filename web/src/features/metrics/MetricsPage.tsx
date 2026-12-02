import { useState } from 'react'
import type { IndicatorRow } from '../../data/contract.ts'
import { useDeliveryIndicators, useGateIndicators, useIndicators } from '../../data/resources.ts'
import { formatDuration, formatTokens, formatUsd, sumSet } from '../../lib/format.ts'
import { percent, rate, sumBy } from '../../lib/ops.ts'
import type { Tone } from '../../lib/tones.ts'
import { Loading, ProgressBar, Section, Segmented, Stack, type Stat, StatStrip, Table, Text } from '../../ui/index.ts'

type Period = 'day' | 'week'

const PERIODS = [
  { value: 'day' as const, label: 'Last 14 days' },
  { value: 'week' as const, label: 'Last 12 weeks' },
]

// Past this share of failed runs or red checks the figure turns warn, past twice it danger (cx-env meters: ok/warn/
// danger past a threshold). A judgment, not a goal: the project sets none yet.
const WARN = 0.1
const toneOf = (r: number | null, worse: 'high' | 'low'): Tone | undefined => {
  if (r === null) return undefined
  const bad = worse === 'high' ? r : 1 - r
  return bad > 2 * WARN ? 'danger' : bad > WARN ? 'warn' : 'ok'
}

// Delivery-side numbers of the window: merged pull requests (GET /indicators/pull-requests), runs with their agent
// spend (GET /indicators), gates and their checks (GET /indicators/gates). Per job type and percentile detail per
// period stays on Balance; this page sums the window and shows the trend per period.
export function MetricsPage() {
  const [period, setPeriod] = useState<Period>('day')
  const runs = useIndicators(period)
  const gates = useGateIndicators(period)
  const runRows = runs.data ?? []
  const gateRows = gates.data?.gates ?? []
  const checkRows = gates.data?.checks ?? []

  const ran = runRows.reduce((n, r) => n + r.runs, 0)
  const failed = runRows.reduce((n, r) => n + r.failed, 0)
  const retries = runRows.reduce((n, r) => n + r.retries, 0)
  const gatesPassed = gateRows.reduce((n, r) => n + r.passed, 0)
  const gatesFailed = gateRows.reduce((n, r) => n + r.failed, 0)
  const checks = checkRows.reduce((n, r) => n + r.checks, 0)
  const cached = checkRows.reduce((n, r) => n + r.cached, 0)
  const failRate = rate(failed, ran)
  const passRate = rate(gatesPassed, gatesPassed + gatesFailed)
  const hitRate = rate(cached, checks)
  const rated = runRows.reduce((n, r) => n + r.rated, 0)
  const ratedBad = runRows.reduce((n, r) => n + r.ratedBad, 0)
  const badRate = rate(ratedBad, rated)
  const stats: Stat[] = [
    { key: 'runs', label: 'Runs ended', value: ran },
    {
      key: 'failed',
      label: 'Failed runs',
      value: percent(failRate),
      of: `${failed} of ${ran}`,
      ring: failRate === null ? undefined : { value: failRate, tone: toneOf(failRate, 'high') },
    },
    { key: 'retries', label: 'Retries', value: retries },
    {
      key: 'pass',
      label: 'Gate pass rate',
      value: percent(passRate),
      of: `${gatesPassed} of ${gatesPassed + gatesFailed}`,
      ring: passRate === null ? undefined : { value: passRate, tone: toneOf(passRate, 'low') },
    },
    {
      key: 'cache',
      label: 'Checks from cache',
      value: percent(hitRate),
      of: `${cached} of ${checks}`,
      ring: hitRate === null ? undefined : { value: hitRate },
    },
    {
      key: 'rated-bad',
      label: 'Rated bad',
      value: percent(badRate),
      of: `${ratedBad} of ${rated} rated`,
      ring: badRate === null ? undefined : { value: badRate, tone: toneOf(badRate, 'high') },
    },
    {
      key: 'spend',
      label: 'Agent spend',
      value: formatUsd(sumSet(runRows.map((r) => r.costUsd))),
      of: `${formatTokens(sumSet(runRows.map((r) => r.tokens)))} tokens`,
    },
  ]

  return (
    <Stack gap="lg">
      <div>
        <Segmented label="Window" options={PERIODS} value={period} onChange={setPeriod} />
      </div>
      <Loading data={runs.data && gates.data} error={runs.error ?? gates.error}>
        <StatStrip label="Window totals" stats={stats} />
        <Delivery period={period} />
        <RunTrend rows={runRows} period={period} />
        <SpendTable rows={runRows} />
        <FeedbackTable rows={runRows} />
        <GateTable rows={gateRows} />
        <CheckTable rows={checkRows} />
      </Loading>
    </Stack>
  )
}

// One row per period, newest first: runs that ended, as finished / failed / skipped.
function RunTrend({ rows, period }: { rows: IndicatorRow[]; period: Period }) {
  const periods = sumBy(rows, (r) => r.period, ['runs', 'finished', 'failed', 'skipped', 'retries']).sort((a, b) =>
    b.key.localeCompare(a.key),
  )
  const most = Math.max(1, ...periods.map((p) => p.runs))
  return (
    <Section title="Runs per period" meta="Per job type and percentiles: Balance">
      {periods.length === 0 ? (
        <Text muted>No runs ended in this window.</Text>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>{period === 'day' ? 'Day' : 'Week of (Monday)'}</th>
              <th className="dr-num">Runs</th>
              <th />
              <th className="dr-num">Failed</th>
              <th className="dr-num">Retries</th>
            </tr>
          </thead>
          <tbody>
            {periods.map((p) => (
              <tr key={p.key}>
                <td className="dr-nowrap">{p.key}</td>
                <td className="dr-num">{p.runs}</td>
                <td>
                  <ProgressBar
                    label={`${p.finished} finished, ${p.failed} failed, ${p.skipped} skipped`}
                    segments={[
                      { key: 'finished', value: p.finished, tone: 'ok' },
                      { key: 'failed', value: p.failed, tone: 'danger' },
                      { key: 'skipped', value: p.skipped, tone: 'idle' },
                      { key: 'rest', value: most - p.runs, tone: 'rest' },
                    ]}
                  />
                </td>
                <td className="dr-num">{percent(rate(p.failed, p.runs))}</td>
                <td className="dr-num">{p.retries}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Section>
  )
}

// Pull requests merged per period (GET /indicators/pull-requests, P5-T33): how many, how long from the task's start to
// the merge, how many came back for another round, and what the agents spent on their tasks.
function Delivery({ period }: { period: Period }) {
  const delivery = useDeliveryIndicators(period)
  const rows = [...(delivery.data?.periods ?? [])].sort((a, b) => b.period.localeCompare(a.period))
  const merged = rows.reduce((n, r) => n + r.merged, 0)
  const reworked = rows.reduce((n, r) => n + r.reworked, 0)
  const spent = sumSet(rows.map((r) => r.costUsd))
  const days = period === 'day' ? 14 : 84
  const stats: Stat[] = [
    { key: 'merged', label: 'Pull requests merged', value: merged, of: `${(merged / days).toFixed(1)} a day` },
    { key: 'open', label: 'Open now', value: delivery.data?.open ?? '—' },
    {
      key: 'rework',
      label: 'Came back',
      value: percent(rate(reworked, merged)),
      of: `${reworked} of ${merged}`,
      ring: merged === 0 ? undefined : { value: reworked / merged, tone: toneOf(rate(reworked, merged), 'high') },
    },
    {
      key: 'spend',
      label: 'Spend per merged',
      value: spent === null || merged === 0 ? '—' : formatUsd(spent / merged),
    },
  ]
  return (
    <Section title="Delivery" meta="Lead time: task started to merged. Came back: more than one flow run or a rerun">
      <Loading data={delivery.data} error={delivery.error}>
        <Stack>
          <StatStrip label="Delivery totals" stats={stats} />
          {rows.length === 0 ? (
            <Text muted>No pull request was merged in this window.</Text>
          ) : (
            <Table>
              <thead>
                <tr>
                  <th>{period === 'day' ? 'Day' : 'Week of (Monday)'}</th>
                  <th className="dr-num">Merged</th>
                  <th className="dr-num">Lead time p50 / p90</th>
                  <th className="dr-num">Came back</th>
                  <th className="dr-num">Spend</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.period}>
                    <td className="dr-nowrap">{r.period}</td>
                    <td className="dr-num">{r.merged}</td>
                    <td className="dr-num">
                      {formatDuration(r.leadTimeP50Ms)} / {formatDuration(r.leadTimeP90Ms)}
                    </td>
                    <td className="dr-num">{r.reworked}</td>
                    <td className="dr-num">{formatUsd(r.costUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </Stack>
      </Loading>
    </Section>
  )
}

// Agent spend by job type over the window (runs.cost_usd and tokens as the runtime recorded them); job types whose runs
// recorded nothing are left out, they ran no agent.
function SpendTable({ rows }: { rows: IndicatorRow[] }) {
  const byType = new Map<string, { runs: number; usd: number | null; tokens: number | null }>()
  for (const r of rows) {
    if (r.costUsd === null && r.tokens === null) continue
    const t = byType.get(r.jobType) ?? { runs: 0, usd: null, tokens: null }
    byType.set(r.jobType, {
      runs: t.runs + r.runs,
      usd: sumSet([t.usd, r.costUsd]),
      tokens: sumSet([t.tokens, r.tokens]),
    })
  }
  const sorted = [...byType].sort(([a, x], [b, y]) => (y.usd ?? 0) - (x.usd ?? 0) || a.localeCompare(b))
  const most = Math.max(0, ...sorted.map(([, t]) => t.usd ?? 0))
  return (
    <Section title="Spend" meta="Agent cost the runtime recorded on each run; budgets on Overview">
      {sorted.length === 0 ? (
        <Text muted>No run recorded a cost in this window.</Text>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Job type</th>
              <th className="dr-num">Runs</th>
              <th className="dr-num">Spend</th>
              <th />
              <th className="dr-num">Per run</th>
              <th className="dr-num">Tokens</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map(([key, t]) => (
              <tr key={key}>
                <td>
                  <a href={`#/runs?jobType=${encodeURIComponent(key)}`}>{key}</a>
                </td>
                <td className="dr-num">{t.runs}</td>
                <td className="dr-num">{formatUsd(t.usd)}</td>
                <td>
                  <ProgressBar
                    label={`${formatUsd(t.usd)} of ${formatUsd(most)}`}
                    value={most > 0 ? (t.usd ?? 0) / most : 0}
                  />
                </td>
                <td className="dr-num">{t.usd === null ? '—' : formatUsd(t.usd / t.runs)}</td>
                <td className="dr-num">{formatTokens(t.tokens)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Section>
  )
}

// People's verdicts by job type (run page, P5-T26): of the runs someone rated, how many at least one member rated bad.
// A job type whose runs pass their checks but get rated bad is where the checks miss what people care about.
function FeedbackTable({ rows }: { rows: IndicatorRow[] }) {
  const byType = sumBy(rows, (r) => r.jobType, ['runs', 'rated', 'ratedBad'])
    .filter((t) => t.rated > 0)
    .sort((a, b) => b.ratedBad / b.rated - a.ratedBad / a.rated || a.key.localeCompare(b.key))
  return (
    <Section title="Feedback" meta="Runs people rated on the run page; a run counts as bad when anyone rated it bad">
      {byType.length === 0 ? (
        <Text muted>No run was rated in this window.</Text>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Job type</th>
              <th className="dr-num">Runs</th>
              <th className="dr-num">Rated</th>
              <th className="dr-num">Rated bad</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {byType.map((t) => (
              <tr key={t.key}>
                <td>
                  <a href={`#/runs?jobType=${encodeURIComponent(t.key)}`}>{t.key}</a>
                </td>
                <td className="dr-num">{t.runs}</td>
                <td className="dr-num">{t.rated}</td>
                <td className="dr-num">
                  {t.ratedBad} ({percent(rate(t.ratedBad, t.rated))})
                </td>
                <td>
                  <ProgressBar
                    label={`${t.ratedBad} of ${t.rated} rated bad`}
                    tone={toneOf(rate(t.ratedBad, t.rated), 'high')}
                    value={rate(t.ratedBad, t.rated) ?? 0}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Section>
  )
}

type GateRow = NonNullable<ReturnType<typeof useGateIndicators>['data']>['gates'][number]
type CheckRow = NonNullable<ReturnType<typeof useGateIndicators>['data']>['checks'][number]

// Gates by key over the window; wall time percentiles are per period, so the newest period's are shown.
function GateTable({ rows }: { rows: GateRow[] }) {
  const byKey = sumBy(rows, (r) => r.gate, ['gates', 'passed', 'failed', 'cancelled'])
  const latest = new Map<string, GateRow>()
  for (const r of rows) if ((latest.get(r.gate)?.period ?? '') < r.period) latest.set(r.gate, r)
  return (
    <Section title="Gates">
      {byKey.length === 0 ? (
        <Text muted>No gate ended in this window.</Text>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Gate</th>
              <th className="dr-num">Gates</th>
              <th className="dr-num">Passed</th>
              <th className="dr-num">Failed</th>
              <th className="dr-num">Cancelled</th>
              <th className="dr-num">Pass rate</th>
              <th className="dr-num">Wall p50 / p90 (latest)</th>
            </tr>
          </thead>
          <tbody>
            {byKey.map((g) => {
              const last = latest.get(g.key)
              return (
                <tr key={g.key}>
                  <td>
                    <a href={`#/gates?gate=${encodeURIComponent(g.key)}`}>{g.key}</a>
                  </td>
                  <td className="dr-num">{g.gates}</td>
                  <td className="dr-num">{g.passed}</td>
                  <td className="dr-num">{g.failed}</td>
                  <td className="dr-num">{g.cancelled}</td>
                  <td className="dr-num">{percent(rate(g.passed, g.passed + g.failed))}</td>
                  <td className="dr-num">
                    {formatDuration(last?.wallP50Ms ?? null)} / {formatDuration(last?.wallP90Ms ?? null)}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </Table>
      )}
    </Section>
  )
}

// Checks by job type: how often each goes red (check_red) or fails otherwise, and how often the cache answered.
function CheckTable({ rows }: { rows: CheckRow[] }) {
  const byType = sumBy(rows, (r) => r.jobType, ['checks', 'red', 'failed', 'cached']).sort(
    (a, b) => b.red / b.checks - a.red / a.checks || a.key.localeCompare(b.key),
  )
  return (
    <Section title="Checks">
      {byType.length === 0 ? (
        <Text muted>No gate checks in this window.</Text>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Check job type</th>
              <th className="dr-num">Checks</th>
              <th className="dr-num">Red</th>
              <th />
              <th className="dr-num">Failed</th>
              <th className="dr-num">Cached</th>
            </tr>
          </thead>
          <tbody>
            {byType.map((c) => (
              <tr key={c.key}>
                <td>{c.key}</td>
                <td className="dr-num">{c.checks}</td>
                <td className="dr-num">{percent(rate(c.red, c.checks))}</td>
                <td>
                  <ProgressBar
                    label={`${c.red} of ${c.checks} red`}
                    tone={toneOf(rate(c.red, c.checks), 'high')}
                    value={rate(c.red, c.checks) ?? 0}
                  />
                </td>
                <td className="dr-num">{c.failed}</td>
                <td className="dr-num">{c.cached}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Section>
  )
}
