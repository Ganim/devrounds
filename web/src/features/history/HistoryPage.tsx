import { useEvents } from '../../data/resources.ts'
import { when } from '../../lib/format.ts'
import { EmptyState, Loading, Table, Text } from '../../ui/index.ts'

// The newest 200 events; older history has no UI in P0.
export function HistoryPage() {
  const events = useEvents(new URLSearchParams({ order: 'desc', limit: '200' }))
  const rows = events.data ?? []
  return (
    <Loading data={events.data} error={events.error}>
      {rows.length === 0 ? (
        <EmptyState
          art="clock"
          title="Nada aconteceu ainda"
          text="Cada coisa que muda no projeto, de quem fez e quando, entra nesta linha do tempo."
        />
      ) : (
        <Table>
          <thead>
            <tr>
              <th>When</th>
              <th>Actor</th>
              <th>Kind</th>
              <th>Target</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.id}>
                <td className="dr-nowrap">
                  <Text as="span" muted>
                    {when(e.at)}
                  </Text>
                </td>
                <td>
                  {e.actor}{' '}
                  <Text as="span" muted>
                    ({e.actorKind})
                  </Text>
                </td>
                <td>{e.kind}</td>
                <td>{e.taskKey ?? e.phaseKey ?? ''}</td>
                <td>{e.reason ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Loading>
  )
}
