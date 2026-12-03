import { useState } from 'react'
import { useJobs, usePages } from '../../data/resources.ts'
import { shortId } from '../../lib/format.ts'
import { runTone } from '../../lib/tones.ts'
import { Badge, EmptyState, Loading, Mono, Pager, Segmented, Stack, Table, Text } from '../../ui/index.ts'

const STATES = ['open', 'finished', 'failed', 'stopped', 'skipped']
const FILTERS = ['', ...STATES].map((s) => ({ value: s, label: s || 'all' }))

export function JobsPage() {
  const [state, setState] = useState('')
  const query = new URLSearchParams(state ? { state } : {})
  const pages = usePages(query.toString())
  if (pages.cursor) query.set('cursor', pages.cursor)
  const jobs = useJobs(query)
  const rows = jobs.data?.jobs ?? []
  return (
    <Stack>
      <div>
        <Segmented label="Job state" options={FILTERS} value={state} onChange={setState} />
      </div>
      <Loading data={jobs.data} error={jobs.error}>
        {rows.length === 0 ? (
          state ? (
            <EmptyState
              kind="filtered"
              title="Nenhum job neste estado"
              action={{ label: 'Ver todos', onClick: () => setState('') }}
            />
          ) : (
            <EmptyState
              art="stack"
              title="Nenhum job ainda"
              text="Cada passo que uma execução, um gate ou um flow põe na fila vira um job aqui."
              action={{ label: 'Ver execuções', icon: 'activity', href: '#/runs' }}
            />
          )
        ) : (
          <Table>
            <thead>
              <tr>
                <th>Job</th>
                <th>Batch</th>
                <th>Job type</th>
                <th>State</th>
                <th className="dr-num">Attempts</th>
                <th>Depends on</th>
                <th>Last run</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((j) => (
                <tr key={j.id}>
                  <td>{j.ref ?? <Mono muted>{shortId(j.id)}</Mono>}</td>
                  <td>
                    {j.batch ? (
                      <a href={`#/batches/${j.batch}`}>
                        <Mono>{shortId(j.batch)}</Mono>
                      </a>
                    ) : (
                      <Mono muted>—</Mono>
                    )}
                  </td>
                  <td>{j.jobType}</td>
                  <td>
                    <Badge tone={runTone(j.state)}>{j.state}</Badge>
                  </td>
                  <td className="dr-num">{j.attempts}</td>
                  <td>
                    {j.dependsOn.length > 0 ? (
                      j.dependsOn.join(', ')
                    ) : (
                      <Text as="span" muted>
                        —
                      </Text>
                    )}
                  </td>
                  <td>
                    <a href={`#/runs/${j.lastRun.id}`}>
                      <Mono>{shortId(j.lastRun.id)}</Mono>
                    </a>{' '}
                    <Badge tone={runTone(j.lastRun.state)} notes={[j.lastRun.failureClass]}>
                      {j.lastRun.state}
                    </Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        <Pager page={pages.page} onNewer={pages.newer} next={jobs.data?.nextCursor ?? null} onOlder={pages.older} />
      </Loading>
    </Stack>
  )
}
