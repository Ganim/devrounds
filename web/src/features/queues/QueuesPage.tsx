import { useQueues } from '../../data/resources.ts'
import { formatDuration } from '../../lib/format.ts'
import { EmptyState, Loading, Table, Text, useNow } from '../../ui/index.ts'

export function QueuesPage() {
  const queues = useQueues()
  const rows = queues.data ?? []
  // The shared 10 s clock moves the ages along between live updates.
  const now = useNow()
  return (
    <Loading data={queues.data} error={queues.error}>
      {rows.length === 0 ? (
        <EmptyState title="No queues yet." icon="list-ordered">
          The default queue appears with the first job.
        </EmptyState>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Queue</th>
              <th className="dr-num">Priority</th>
              <th className="dr-num">Concurrency</th>
              <th className="dr-num">Per machine</th>
              <th>Job types</th>
              <th className="dr-num">Queued</th>
              <th className="dr-num">In flight</th>
              <th className="dr-num">Oldest wait</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((q) => (
              <tr key={q.key}>
                <td>
                  <a href={`#/runs?queue=${encodeURIComponent(q.key)}`}>
                    <strong>{q.key}</strong>
                  </a>
                </td>
                <td className="dr-num">{q.priority}</td>
                <td className="dr-num">{q.concurrency ?? 'no cap'}</td>
                <td className="dr-num">{q.machineConcurrency ?? 'no cap'}</td>
                <td>
                  {q.jobTypes.length > 0 ? (
                    q.jobTypes.join(', ')
                  ) : (
                    <Text as="span" muted>
                      any
                    </Text>
                  )}
                </td>
                <td className="dr-num">{q.depth}</td>
                <td className="dr-num">{q.inFlight}</td>
                <td className="dr-num">
                  {formatDuration(q.oldestQueuedAt ? now - new Date(q.oldestQueuedAt).getTime() : null)}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Loading>
  )
}
