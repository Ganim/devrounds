import type { PlanView } from '../../data/contract.ts'
import type { Remote } from '../../data/resources.ts'
import { Loading, Stack, Table, Text } from '../../ui/index.ts'
import { StackedBar, StatePill } from './TaskState.tsx'

export function Roadmap({ plan }: { plan: PlanView }) {
  return (
    <Stack>
      <Table>
        <thead>
          <tr>
            <th>Phase</th>
            <th>State</th>
            <th>Progress</th>
            <th className="dr-num">%</th>
            <th>Done / total</th>
            <th>Blocked by</th>
          </tr>
        </thead>
        <tbody>
          {plan.phases.map((p) => (
            <tr key={p.key}>
              <td>
                <a href={`#/phase/${p.key}`}>
                  <strong>{p.key}</strong> {p.title}
                </a>
              </td>
              <td>
                <StatePill state={p.state} />
              </td>
              <td>
                <StackedBar progress={p.progress} />
              </td>
              <td className="dr-num">{p.progress.percent}%</td>
              <td>
                <Text as="span" muted>
                  {p.progress.done}/{p.progress.total}
                  {p.progress.inProgress > 0 ? `, ${p.progress.inProgress} in progress` : ''}
                  {p.progress.blocked > 0 ? `, ${p.progress.blocked} blocked` : ''}
                  {p.progress.cancelled > 0 ? `, ${p.progress.cancelled} cancelled` : ''}
                </Text>
              </td>
              <td>
                {p.blockedBy.map((k, i) => (
                  <span key={k}>
                    {i > 0 ? ' ' : ''}
                    <a href={`#/phase/${k}`}>{k}</a>
                  </span>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
      {plan.unphased.length > 0 ? <Text muted>{plan.unphased.length} tasks have no phase.</Text> : null}
    </Stack>
  )
}

export function RoadmapPage({ plan }: { plan: Remote<PlanView> }) {
  return (
    <Loading data={plan.data} error={plan.error}>
      {plan.data ? <Roadmap plan={plan.data} /> : null}
    </Loading>
  )
}
