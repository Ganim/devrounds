import { useState } from 'react'
import type { AgentBudgetJson, MeasurementJson, PlanView } from '../../data/contract.ts'
import {
  type BudgetInput,
  type Remote,
  useAgentBudgets,
  useConventions,
  useImprovementReport,
  useMeasurements,
  useParkedFlowRuns,
  usePatrolMonitor,
  useSessions,
  useSetAgentBudget,
  useVisual,
} from '../../data/resources.ts'
import { formatDuration, formatTokens, formatUsd, when } from '../../lib/format.ts'
import type { Tone } from '../../lib/tones.ts'
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  ErrorBox,
  Field,
  Input,
  ListCard,
  Loading,
  Mono,
  Section,
  Select,
  Stack,
  Table,
  Text,
  Toolbar,
  useToast,
} from '../../ui/index.ts'
import { attentionItems, capOf } from './overview.ts'

// The flow home (P5 design §2 row 40, P5-T33): what waits for a person, what got worse yesterday, what the correction
// loop measured, and the agent budgets with their hold. Every figure comes from a route another page or the CLI
// already reads; only setting a budget writes, and that is a human's (DR453).
export function OverviewPage({ plan }: { plan: Remote<PlanView> }) {
  return (
    <Stack gap="lg">
      <Attention plan={plan} />
      <Budgets />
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

const capText = (b: AgentBudgetJson) =>
  [
    b.usdPerDay === null ? null : `${formatUsd(b.usdPerDay)} a day`,
    b.tokensPerDay === null ? null : `${formatTokens(b.tokensPerDay)} tokens a day`,
    b.usdPerRun === null ? null : `${formatUsd(b.usdPerRun)} a run`,
  ]
    .filter(Boolean)
    .join(' · ')

function Budgets() {
  const budgets = useAgentBudgets()
  const { set, pending, error } = useSetAgentBudget()
  const toast = useToast()
  const [editing, setEditing] = useState<AgentBudgetJson | 'new' | null>(null)
  const rows = budgets.data ?? []
  const subjectOf = (b: AgentBudgetJson) =>
    b.subject.kind === 'job_type' ? { jobType: b.subject.key } : { member: b.subject.key }
  // The hold keeps the caps (0055_budget_hold): placement keeps every queued run of the subject waiting and running
  // ones finish (a budget delays a run, it never kills one); a release goes back to the caps.
  const hold = (b: AgentBudgetJson, held: boolean) =>
    set({ ...subjectOf(b), usdPerDay: b.usdPerDay, tokensPerDay: b.tokensPerDay, usdPerRun: b.usdPerRun, held }).then(
      () =>
        toast({
          text: held ? `Runs of ${b.subject.key} are held.` : `Runs of ${b.subject.key} are released.`,
          tone: 'ok',
        }),
      () => undefined,
    )
  const remove = (b: AgentBudgetJson) =>
    set({ ...subjectOf(b), usdPerDay: null, tokensPerDay: null, usdPerRun: null, held: false }).then(
      () => toast({ text: `Budget of ${b.subject.key} removed.`, tone: 'ok' }),
      () => undefined,
    )
  return (
    <Section
      title="Agent budgets"
      meta="Today's spend in the team's time zone. A spent or held budget keeps queued runs waiting; running ones finish."
      actions={
        <Button size="sm" variant="ghost" icon="plus" onClick={() => setEditing('new')}>
          Add
        </Button>
      }
    >
      <Loading data={budgets.data} error={budgets.error}>
        {rows.length === 0 ? (
          <Text muted>No agent budget: agent runs are not capped.</Text>
        ) : (
          <Table>
            <thead>
              <tr>
                <th>For</th>
                <th>Caps</th>
                <th className="dr-num">Today</th>
                <th />
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((b) => (
                <tr key={`${b.subject.kind} ${b.subject.key}`}>
                  <td>
                    <Mono>{b.subject.key}</Mono>{' '}
                    <Text as="span" muted small>
                      {b.subject.kind === 'job_type' ? 'job type' : 'member'}
                    </Text>
                  </td>
                  <td>{capText(b)}</td>
                  <td className="dr-num">
                    {formatUsd(b.today.usd)} · {formatTokens(b.today.tokens)}
                  </td>
                  <td>
                    {b.held ? (
                      <Badge tone="warn">held</Badge>
                    ) : b.overBudget ? (
                      <Badge tone="danger">spent</Badge>
                    ) : (
                      <Badge tone="ok">running</Badge>
                    )}
                  </td>
                  <td>
                    <Toolbar label={`Budget of ${b.subject.key}`}>
                      <Button size="sm" variant="ghost" icon="pencil" disabled={pending} onClick={() => setEditing(b)}>
                        Edit
                      </Button>
                      {b.held ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="play"
                          disabled={pending}
                          onClick={() => void hold(b, false)}
                        >
                          Release
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="danger"
                          disabled={pending}
                          confirm="Hold all its runs?"
                          onClick={() => void hold(b, true)}
                        >
                          Hold
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="x"
                        disabled={pending}
                        confirm="Remove the budget?"
                        onClick={() => void remove(b)}
                      >
                        Remove
                      </Button>
                    </Toolbar>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        <ErrorBox error={error} />
      </Loading>
      <BudgetDialog
        key={editing === null ? '' : editing === 'new' ? 'new' : `${editing.subject.kind} ${editing.subject.key}`}
        editing={editing}
        onClose={() => setEditing(null)}
      />
    </Section>
  )
}

const KINDS = [
  { value: 'jobType', label: 'Job type' },
  { value: 'member', label: 'Member who makes the jobs' },
]

const capField = (n: number | null) => (n === null ? '' : String(n))

/** `devrounds budget set`: one subject and its caps, replaced whole; a blank cap is none. */
function BudgetDialog({ editing, onClose }: { editing: AgentBudgetJson | 'new' | null; onClose: () => void }) {
  const existing = editing === 'new' ? null : editing
  const { set, pending, error } = useSetAgentBudget()
  const toast = useToast()
  const [kind, setKind] = useState<'jobType' | 'member'>(existing?.subject.kind === 'member' ? 'member' : 'jobType')
  const [key, setKey] = useState(existing?.subject.key ?? '')
  const [usdPerDay, setUsdPerDay] = useState(capField(existing?.usdPerDay ?? null))
  const [tokensPerDay, setTokensPerDay] = useState(capField(existing?.tokensPerDay ?? null))
  const [usdPerRun, setUsdPerRun] = useState(capField(existing?.usdPerRun ?? null))
  const caps = { usdPerDay: capOf(usdPerDay), tokensPerDay: capOf(tokensPerDay), usdPerRun: capOf(usdPerRun) }
  const tokensInvalid =
    caps.tokensPerDay === 'invalid' || (caps.tokensPerDay !== null && !Number.isInteger(caps.tokensPerDay))
  const invalid = caps.usdPerDay === 'invalid' || caps.usdPerRun === 'invalid' || tokensInvalid
  const save = () => {
    if (invalid || key.trim() === '') return
    const body: BudgetInput = {
      ...(kind === 'jobType' ? { jobType: key.trim() } : { member: key.trim() }),
      usdPerDay: caps.usdPerDay as number | null,
      tokensPerDay: caps.tokensPerDay as number | null,
      usdPerRun: caps.usdPerRun as number | null,
    }
    set(body).then(
      (answer) => {
        toast({
          text: answer.budget ? `Budget of ${key.trim()} saved.` : `Budget of ${key.trim()} removed.`,
          tone: 'ok',
        })
        onClose()
      },
      () => undefined,
    )
  }
  return (
    <Dialog
      open={editing !== null}
      onClose={onClose}
      title={existing ? `Budget of ${existing.subject.key}` : 'Add an agent budget'}
      subtitle="Leave a cap blank for none; every cap blank removes the budget unless it is held. A hold is kept."
      actions={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={pending || invalid || key.trim() === ''} onClick={save}>
            Save
          </Button>
        </>
      }
    >
      <Stack>
        {existing ? null : (
          <>
            <Field label="For">
              {({ id }) => (
                <Select
                  id={id}
                  options={KINDS}
                  value={kind}
                  onChange={(e) => setKind(e.target.value as 'jobType' | 'member')}
                />
              )}
            </Field>
            <Field label={kind === 'jobType' ? 'Job type key' : 'Member name'}>
              {({ id }) => <Input id={id} value={key} autoFocus onChange={(e) => setKey(e.target.value)} />}
            </Field>
          </>
        )}
        <Field label="Dollars a day" hint="A spent day holds queued runs until the next day.">
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              inputMode="decimal"
              value={usdPerDay}
              invalid={caps.usdPerDay === 'invalid'}
              onChange={(e) => setUsdPerDay(e.target.value)}
            />
          )}
        </Field>
        <Field label="Tokens a day">
          {({ id }) => (
            <Input
              id={id}
              inputMode="numeric"
              value={tokensPerDay}
              invalid={tokensInvalid}
              onChange={(e) => setTokensPerDay(e.target.value)}
            />
          )}
        </Field>
        <Field label="Dollars a run" hint="Passed to the agent runtime as its cap for one run.">
          {({ id, describedBy }) => (
            <Input
              id={id}
              aria-describedby={describedBy}
              inputMode="decimal"
              value={usdPerRun}
              invalid={caps.usdPerRun === 'invalid'}
              onChange={(e) => setUsdPerRun(e.target.value)}
            />
          )}
        </Field>
        <ErrorBox error={error} />
      </Stack>
    </Dialog>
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
