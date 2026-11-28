import { useBatch } from '../../data/resources.ts'
import { shortId } from '../../lib/format.ts'
import { runTone } from '../../lib/tones.ts'
import { Badge, Loading, Mono, Section, Table } from '../../ui/index.ts'

// A batch's jobs by ref, each with its latest run (GET /batches/:id, `batch show`).
export function BatchPage({ batchId }: { batchId: string }) {
  const batch = useBatch(batchId)
  const b = batch.data
  return (
    <Loading data={b} error={batch.error}>
      {b ? (
        <Section title="Jobs" meta={<Mono muted>{b.id}</Mono>}>
          <Table>
            <thead>
              <tr>
                <th>Job</th>
                <th>Job type</th>
                <th>State</th>
                <th>Run</th>
              </tr>
            </thead>
            <tbody>
              {b.jobs.map((j) => (
                <tr key={j.jobId}>
                  <td>{j.ref}</td>
                  <td>{j.jobType}</td>
                  <td>
                    <Badge tone={runTone(j.state)} notes={[j.cachedFrom !== null && 'cached']}>
                      {j.state}
                    </Badge>
                  </td>
                  <td>
                    <a href={`#/runs/${j.runId}`}>
                      <Mono>{shortId(j.runId)}</Mono>
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Section>
      ) : null}
    </Loading>
  )
}
