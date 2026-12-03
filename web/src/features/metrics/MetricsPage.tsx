import { useState } from 'react'
import type { IndicatorRow } from '../../data/contract.ts'
import { useGateIndicators, useIndicators } from '../../data/resources.ts'
import { formatBytes, formatDuration, formatTokens, formatUsd, sumSet } from '../../lib/format.ts'
import { percent, rate, sumBy } from '../../lib/ops.ts'
import type { Tone } from '../../lib/tones.ts'
import { Loading, ProgressBar, Section, Segmented, Stack, type Stat, StatStrip, Table, Text } from '../../ui/index.ts'

type Period = 'day' | 'week'

const PERIODS = [
  { value: 'day' as const, label: 'Últimos 14 dias' },
  { value: 'week' as const, label: 'Últimas 12 semanas' },
]
const periodHead = (period: Period) => (period === 'day' ? 'Dia' : 'Semana (segunda)')

// Past this share of failed runs or red checks the figure turns warn, past twice it danger (cx-env meters: ok/warn/
// danger past a threshold). A judgment, not a goal: the project sets none yet.
const WARN = 0.1
const toneOf = (r: number | null, worse: 'high' | 'low'): Tone | undefined => {
  if (r === null) return undefined
  const bad = worse === 'high' ? r : 1 - r
  return bad > 2 * WARN ? 'danger' : bad > WARN ? 'warn' : 'ok'
}

// Execução › Indicadores (P5-T74; was Run metrics, `#/metrics/runs`): the runs of the window with their agent spend
// (GET /indicators), gates and their checks (GET /indicators/gates), the trend per period and the detail per job type.
// Delivery (merged pull requests) lives on the Métricas screen.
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
    { key: 'runs', label: 'Runs terminados', value: ran },
    {
      key: 'failed',
      label: 'Runs com falha',
      value: percent(failRate),
      of: `${failed} de ${ran}`,
      ring: failRate === null ? undefined : { value: failRate, tone: toneOf(failRate, 'high') },
    },
    { key: 'retries', label: 'Novas tentativas', value: retries },
    {
      key: 'pass',
      label: 'Gates aprovados',
      value: percent(passRate),
      of: `${gatesPassed} de ${gatesPassed + gatesFailed}`,
      ring: passRate === null ? undefined : { value: passRate, tone: toneOf(passRate, 'low') },
    },
    {
      key: 'cache',
      label: 'Checagens do cache',
      value: percent(hitRate),
      of: `${cached} de ${checks}`,
      ring: hitRate === null ? undefined : { value: hitRate },
    },
    {
      key: 'rated-bad',
      label: 'Avaliados como ruins',
      value: percent(badRate),
      of: `${ratedBad} de ${rated} avaliados`,
      ring: badRate === null ? undefined : { value: badRate, tone: toneOf(badRate, 'high') },
    },
    {
      key: 'spend',
      label: 'Gasto dos agentes',
      value: formatUsd(sumSet(runRows.map((r) => r.costUsd))),
      of: `${formatTokens(sumSet(runRows.map((r) => r.tokens)))} tokens`,
    },
  ]

  return (
    <Stack gap="lg">
      <div>
        <Segmented label="Janela" options={PERIODS} value={period} onChange={setPeriod} />
      </div>
      <Loading data={runs.data && gates.data} error={runs.error ?? gates.error}>
        <StatStrip label="Totais da janela" stats={stats} />
        <RunTrend rows={runRows} period={period} />
        <SpendTable rows={runRows} />
        <FeedbackTable rows={runRows} />
        <GateTable rows={gateRows} />
        <CheckTable rows={checkRows} />
        <RunsByType rows={runRows} period={period} />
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
    <Section title="Runs por período">
      {periods.length === 0 ? (
        <Text muted>Nenhum run terminou nesta janela.</Text>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>{periodHead(period)}</th>
              <th className="dr-num">Runs</th>
              <th />
              <th className="dr-num">Falharam</th>
              <th className="dr-num">Tentativas</th>
            </tr>
          </thead>
          <tbody>
            {periods.map((p) => (
              <tr key={p.key}>
                <td className="dr-nowrap">{p.key}</td>
                <td className="dr-num">{p.runs}</td>
                <td>
                  <ProgressBar
                    label={`${p.finished} concluídos, ${p.failed} falharam, ${p.skipped} pulados`}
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
    <Section
      title="Gasto"
      meta="O custo de agente que cada run registrou; os limites ficam em Configurações › Orçamentos"
    >
      {sorted.length === 0 ? (
        <Text muted>Nenhum run registrou custo nesta janela.</Text>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Tipo de job</th>
              <th className="dr-num">Runs</th>
              <th className="dr-num">Gasto</th>
              <th />
              <th className="dr-num">Por run</th>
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
                    label={`${formatUsd(t.usd)} de ${formatUsd(most)}`}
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
    <Section
      title="Avaliações"
      meta="Runs que alguém avaliou na página do run; um run conta como ruim quando alguém o avaliou assim"
    >
      {byType.length === 0 ? (
        <Text muted>Nenhum run foi avaliado nesta janela.</Text>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Tipo de job</th>
              <th className="dr-num">Runs</th>
              <th className="dr-num">Avaliados</th>
              <th className="dr-num">Ruins</th>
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
                    label={`${t.ratedBad} de ${t.rated} avaliados como ruins`}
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
        <Text muted>Nenhum gate terminou nesta janela.</Text>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Gate</th>
              <th className="dr-num">Gates</th>
              <th className="dr-num">Passaram</th>
              <th className="dr-num">Falharam</th>
              <th className="dr-num">Cancelados</th>
              <th className="dr-num">Aprovação</th>
              <th className="dr-num">Duração p50 / p90 (último)</th>
            </tr>
          </thead>
          <tbody>
            {byKey.map((g) => {
              const last = latest.get(g.key)
              return (
                <tr key={g.key}>
                  <td>
                    <a href={`#execucao/gates?gate=${encodeURIComponent(g.key)}`}>{g.key}</a>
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
    <Section title="Checagens">
      {byType.length === 0 ? (
        <Text muted>Nenhuma checagem de gate nesta janela.</Text>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Tipo da checagem</th>
              <th className="dr-num">Checagens</th>
              <th className="dr-num">Vermelhas</th>
              <th />
              <th className="dr-num">Falharam</th>
              <th className="dr-num">Do cache</th>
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
                    label={`${c.red} de ${c.checks} vermelhas`}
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

const pair = (p50: number | null, p90: number | null) => `${formatDuration(p50)} / ${formatDuration(p90)}`

// Runs that ended in each period by job type with their percentiles (moved here from the old Balance page).
function RunsByType({ rows, period }: { rows: IndicatorRow[]; period: Period }) {
  const sorted = [...rows].sort((a, b) => b.period.localeCompare(a.period) || a.jobType.localeCompare(b.jobType))
  return (
    <Section title="Runs por tipo de job" meta="Espera na fila, admissão, duração e memória de pico por período">
      {sorted.length === 0 ? (
        <Text muted>Nenhum run terminou nesta janela.</Text>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>{periodHead(period)}</th>
              <th>Tipo de job</th>
              <th className="dr-num">Runs</th>
              <th className="dr-num">Falharam</th>
              <th>Classes de falha</th>
              <th className="dr-num">Tentativas</th>
              <th className="dr-num">Voltas à fila</th>
              <th className="dr-num">Fila p50 / p90</th>
              <th className="dr-num">Admissão p50</th>
              <th className="dr-num">Duração p50 / p90</th>
              <th className="dr-num">Pico p50 / máx.</th>
              <th className="dr-num">CPU (s)</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((r) => (
              <tr key={`${r.period} ${r.jobType}`}>
                <td className="dr-nowrap">{r.period}</td>
                <td>{r.jobType}</td>
                <td className="dr-num">{r.runs}</td>
                <td className="dr-num">{r.failed}</td>
                <td>
                  <Text as="span" muted>
                    {Object.entries(r.failureClasses)
                      .map(([failureClass, n]) => `${failureClass} ${n}`)
                      .join(' · ')}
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
      )}
    </Section>
  )
}
