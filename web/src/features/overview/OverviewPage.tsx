import type { MeasurementJson, PlanView } from '../../data/contract.ts'
import {
  type Remote,
  useAgentBudgets,
  useConventions,
  useImprovementReport,
  useMeasurements,
  useParkedFlowRuns,
  usePatrolMonitor,
  useSessions,
  useVisual,
} from '../../data/resources.ts'
import { formatDuration, when } from '../../lib/format.ts'
import type { Tone } from '../../lib/tones.ts'
import { Badge, EmptyState, ListCard, Loading, Mono, Section, Stack, Table, Text } from '../../ui/index.ts'
import { attentionItems } from './overview.ts'

// The flow home (P5 design §2 row 40, P5-T33): what waits for a person, what got worse yesterday, what the correction
// loop measured (the agent budgets moved to Configurações › Orçamentos, P5-T71). Every figure comes from a route another page or the CLI
// already reads; nothing here writes.
export function OverviewPage({ plan }: { plan: Remote<PlanView> }) {
  return (
    <Stack gap="lg">
      <Attention plan={plan} />
      <Improvement />
      <Measured />
    </Stack>
  )
}

const OPEN_TASK = ['todo', 'in_progress', 'blocked']

function Attention({ plan }: { plan: Remote<PlanView> }) {
  const parked = useParkedFlowRuns()
  const sessions = useSessions()
  const conventions = useConventions()
  const visual = useVisual()
  const patrols = usePatrolMonitor()
  const budgets = useAgentBudgets()
  const ready = parked.data && sessions.data && budgets.data
  const items = attentionItems({
    parkedFlowRuns: parked.data?.length ?? 0,
    sessionsAsking: (sessions.data?.sessions ?? []).filter((s) => s.state === 'question').length,
    conventionsProposal: conventions.data?.proposal?.version ?? null,
    visualProposals: (visual.data?.targets ?? []).reduce((n, t) => n + t.proposed.length, 0),
    patrolsToConfirm: (patrols.data ?? []).filter((p) => p.pending).length,
    overBudget: (budgets.data ?? []).filter((b) => b.held || b.overBudget).map((b) => b.subject.key),
    openFindings: (plan.data?.unphased ?? []).filter(
      (t) => t.key.startsWith('F-') && t.sourceKey !== null && OPEN_TASK.includes(t.state),
    ).length,
  })
  return (
    <Section title="Needs a person">
      <Loading data={ready} error={parked.error ?? sessions.error ?? budgets.error}>
        {items.length === 0 ? (
          <EmptyState
            size="section"
            art="check"
            title="Nada esperando por você"
            text="Aprovações, decisões e terminais parados aparecem aqui quando precisarem de alguém."
          />
        ) : (
          <Stack as="ul" gap="sm">
            {items.map((item) => (
              <li key={item.key}>
                <ListCard
                  href={item.href}
                  status={{ tone: item.tone, label: item.title }}
                  title={item.title}
                  meta={item.meta}
                />
              </li>
            ))}
          </Stack>
        )}
      </Loading>
    </Section>
  )
}

const KIND_TONE: Record<string, Tone> = {
  step_growth: 'warn',
  class_doubled: 'danger',
  retries_doubled: 'warn',
  unclassified_share: 'info',
}

// GET /reports/improvement (runs/improvement.ts): one local day (yesterday) against the 7 before it. The findings it
// lists are what `devrounds report improvement --open-findings` would record.
function Improvement() {
  const report = useImprovementReport()
  const r = report.data
  return (
    <Section
      title="What got worse"
      meta={r ? `${r.day} against the 7 days before it (${r.timeZone})` : 'Yesterday against the 7 days before it'}
    >
      <Loading data={r} error={report.error}>
        {r ? (
          <Stack>
            {r.findings.length === 0 ? (
              <Text muted>Nothing got worse.</Text>
            ) : (
              <Stack as="ul" gap="sm">
                {r.findings.map((f) => (
                  <li key={f.sourceKey}>
                    <Text as="div">
                      <Badge tone={KIND_TONE[f.kind] ?? 'neutral'}>{f.kind.replace('_', ' ')}</Badge> {f.title}
                    </Text>
                    <Text as="div" muted small>
                      {f.evidence}
                    </Text>
                  </li>
                ))}
              </Stack>
            )}
            {r.slowestSteps.length > 0 ? (
              <Table>
                <thead>
                  <tr>
                    <th>Slowest steps</th>
                    <th className="dr-num">p50</th>
                    <th className="dr-num">Runs</th>
                  </tr>
                </thead>
                <tbody>
                  {r.slowestSteps.map((s) => (
                    <tr key={`${s.jobType} ${s.step}`}>
                      <td>
                        {s.jobType} <Mono muted>{s.step}</Mono>
                      </td>
                      <td className="dr-num">{formatDuration(s.p50Ms)}</td>
                      <td className="dr-num">{s.runs}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            ) : null}
          </Stack>
        ) : null}
      </Loading>
    </Section>
  )
}

const VERDICT_TONE: Record<string, Tone> = { improved: 'ok', not_improved: 'danger', insufficient: 'idle' }

const windowText = (w: MeasurementJson['before']) =>
  w.value === null ? 'no samples' : `${Number(w.value.toFixed(1))} (${w.samples})`

// The correction loop's verdicts (P4-T14, flows/correction.ts): each merged fix measured on its indicator, before and
// after, newest first. A fix that did not improve names its revert task.
function Measured() {
  const measured = useMeasurements()
  const rows = measured.data?.measurements ?? []
  return (
    <Section title="Measured changes" meta="Newest 10: the indicator before and after each merged fix (samples)">
      <Loading data={measured.data} error={measured.error}>
        {rows.length === 0 ? (
          <Text muted>No fix was measured yet.</Text>
        ) : (
          <Table>
            <thead>
              <tr>
                <th>Finding</th>
                <th>Indicator</th>
                <th className="dr-num">Before</th>
                <th className="dr-num">After</th>
                <th>Verdict</th>
                <th>Merged</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((m) => (
                <tr key={m.id}>
                  <td>
                    <a href={`#/board/${encodeURIComponent(m.task)}`}>{m.task}</a>
                  </td>
                  <td>
                    <Mono>{m.indicator}</Mono>
                  </td>
                  <td className="dr-num">{windowText(m.before)}</td>
                  <td className="dr-num">{windowText(m.after)}</td>
                  <td>
                    <Badge tone={VERDICT_TONE[m.verdict] ?? 'neutral'}>{m.verdict.replace('_', ' ')}</Badge>
                    {m.revertTask ? (
                      <>
                        {' '}
                        <a href={`#/board/${encodeURIComponent(m.revertTask)}`}>{m.revertTask}</a>
                      </>
                    ) : null}
                  </td>
                  <td className="dr-nowrap">
                    {m.pullRequest.url ? (
                      <a href={m.pullRequest.url} target="_blank" rel="noreferrer">
                        #{m.pullRequest.number}
                      </a>
                    ) : (
                      `#${m.pullRequest.number}`
                    )}{' '}
                    <Text as="span" muted small>
                      {when(m.mergedAt)}
                    </Text>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Loading>
    </Section>
  )
}
