import type { CriterionView, LinkView, PlanView, TaskView } from '../../data/contract.ts'
import type { Remote } from '../../data/resources.ts'
import { when } from '../../lib/format.ts'
import { Card, Loading, Mono, Section, Stack, Table, Text } from '../../ui/index.ts'
import { DependencyGraph } from './DependencyGraph.tsx'
import { StackedBar, StatePill } from './TaskState.tsx'

function Criteria({ items }: { items: CriterionView[] }) {
  if (items.length === 0) return <Text muted>No exit criteria.</Text>
  return (
    <Stack as="ul" gap="sm">
      {items.map((c) => (
        <li key={c.position}>
          {c.checked ? '[x]' : '[ ]'} {c.text}
          {c.checked ? (
            <Text as="div" muted small>
              <Mono>
                {c.evidence} {c.checkedBy ? `by ${c.checkedBy}` : ''} {when(c.checkedAt)}
              </Mono>
            </Text>
          ) : null}
        </li>
      ))}
    </Stack>
  )
}

export function Links({ items }: { items: LinkView[] }) {
  if (items.length === 0) return null
  return (
    <Stack as="ul" gap="xs">
      {items.map((l) => (
        <li key={`${l.kind}:${l.ref}`}>
          <Text as="span" muted>
            {l.kind}
          </Text>{' '}
          {/^https?:\/\//.test(l.ref) ? (
            <a href={l.ref} target="_blank" rel="noreferrer">
              {l.title ?? l.ref}
            </a>
          ) : (
            <span>
              {l.title ? `${l.title} ` : ''}
              <Mono muted>{l.ref}</Mono>
            </span>
          )}
        </li>
      ))}
    </Stack>
  )
}

function TaskRows({ tasks }: { tasks: TaskView[] }) {
  return (
    <Table>
      <thead>
        <tr>
          <th>Task</th>
          <th>State</th>
          <th>Assignee</th>
          <th className="dr-num">Criteria</th>
          <th>Blocked by</th>
          <th>Parent</th>
        </tr>
      </thead>
      <tbody>
        {tasks.map((t) => (
          <tr key={t.key}>
            <td>
              <strong>{t.key}</strong> {t.title}
              {t.criteria
                .filter((c) => c.checked && c.evidence)
                .map((c) => (
                  <Text key={c.position} as="div" small>
                    <Mono muted>{c.evidence}</Mono>
                  </Text>
                ))}
              <Links items={t.links} />
            </td>
            <td>
              <StatePill state={t.state} />
            </td>
            <td>{t.assignee ?? ''}</td>
            <td className="dr-num">
              {t.criteria.filter((c) => c.checked).length}/{t.criteria.length}
            </td>
            <td>{t.blockedBy.join(', ')}</td>
            <td>{t.parent ?? ''}</td>
          </tr>
        ))}
      </tbody>
    </Table>
  )
}

export function PhasePage({ phaseKey, plan }: { phaseKey: string; plan: Remote<PlanView> }) {
  const phase = plan.data?.phases.find((p) => p.key === phaseKey)
  return (
    <Loading data={plan.data} error={plan.error}>
      {phase ? (
        <Stack gap="lg">
          <Card padding="sm">
            <Stack gap="sm">
              <Text>
                <a href="#/">Roadmap</a> / <strong>{phase.key}</strong> {phase.title} <StatePill state={phase.state} />
              </Text>
              <Text>{phase.goal}</Text>
              <StackedBar progress={phase.progress} />
              <Text muted small>
                {phase.progress.percent}% done, {phase.progress.done}/{phase.progress.total} tasks
                {phase.blockedBy.length > 0 ? `, blocked by ${phase.blockedBy.join(', ')}` : ''}
                {phase.deliveredAt ? `, delivered ${when(phase.deliveredAt)} by ${phase.deliveredBy}` : ''}
              </Text>
            </Stack>
          </Card>
          <Section title="Exit criteria">
            <Criteria items={phase.criteria} />
            <Links items={phase.links} />
          </Section>
          <Section title="Tasks">
            <TaskRows tasks={phase.tasks} />
          </Section>
          <Section title="Dependencies">
            <DependencyGraph tasks={phase.tasks} />
          </Section>
        </Stack>
      ) : (
        <Text>
          No phase {phaseKey}. <a href="#/">Back to the roadmap</a>
        </Text>
      )}
    </Loading>
  )
}
