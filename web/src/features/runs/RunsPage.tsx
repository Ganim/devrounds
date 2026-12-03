import { usePages, useRuns } from '../../data/resources.ts'
import { formatDuration, shortId, when } from '../../lib/format.ts'
import {
  Badge,
  Button,
  EmptyState,
  Field,
  Input,
  Loading,
  Mono,
  Pager,
  Select,
  Stack,
  Table,
  Text,
  Toolbar,
} from '../../ui/index.ts'
import { RunState } from './RunState.tsx'

const STATES = ['queued', 'offered', 'admitted', 'running', 'finished', 'failed', 'stopped', 'orphaned', 'skipped']
const STATE_OPTIONS = [{ value: '', label: 'any' }, ...STATES.map((s) => ({ value: s, label: s }))]

// `filters` come from the hash (#/runs?state=failed&jobType=check&queue=nightly); changing one rewrites the hash, so
// a filtered list is a link that can be shared or reloaded. A run opens as #/runs/<id>?<filters>, so the list beside
// it keeps them.
export function RunsPage({ filters }: { filters: URLSearchParams }) {
  const query = new URLSearchParams()
  for (const name of ['state', 'jobType', 'queue']) {
    const value = filters.get(name)
    if (value) query.set(name, value)
  }
  const pages = usePages(query.toString())
  const kept = query.size > 0 ? `?${query}` : ''
  if (pages.cursor) query.set('cursor', pages.cursor)
  const runs = useRuns(query)
  const filter = (name: string, value: string) => {
    const next = new URLSearchParams(filters)
    if (value) next.set(name, value)
    else next.delete(name)
    location.hash = `#/runs${next.size > 0 ? `?${next}` : ''}`
  }
  const rows = runs.data?.runs ?? []
  const queue = filters.get('queue')
  return (
    <Stack>
      <Toolbar label="Run filters">
        <Field label="State">
          {({ id }) => (
            <Select
              id={id}
              options={STATE_OPTIONS}
              value={filters.get('state') ?? ''}
              onChange={(e) => filter('state', e.target.value)}
            />
          )}
        </Field>
        <Field label="Job type">
          {({ id }) => (
            <Input
              id={id}
              key={filters.get('jobType') ?? ''}
              defaultValue={filters.get('jobType') ?? ''}
              placeholder="any"
              onKeyDown={(e) => e.key === 'Enter' && filter('jobType', e.currentTarget.value.trim())}
              onBlur={(e) => filter('jobType', e.currentTarget.value.trim())}
            />
          )}
        </Field>
        {queue ? (
          <span>
            <Badge>queue {queue}</Badge>{' '}
            <Button size="sm" variant="ghost" icon="x" onClick={() => filter('queue', '')}>
              clear
            </Button>
          </span>
        ) : null}
      </Toolbar>
      <Loading data={runs.data} error={runs.error}>
        {rows.length === 0 ? (
          kept ? (
            <EmptyState
              kind="filtered"
              title="Nenhuma execução com esses filtros"
              action={{ label: 'Limpar filtros', icon: 'x', href: '#/runs' }}
            />
          ) : (
            <EmptyState
              art="terminal"
              title="Nenhuma execução ainda"
              text="Cada terminal, gate ou passo de flow que roda numa máquina vira uma execução aqui, com log e resultado."
              action={{ label: 'Ir para Terminais', icon: 'square-terminal', href: '#/sessions' }}
            />
          )
        ) : (
          <Table>
            <thead>
              <tr>
                <th>Run</th>
                <th>State</th>
                <th>Job type</th>
                <th>Queue</th>
                <th>Machine</th>
                <th className="dr-num">Attempt</th>
                <th>Queued</th>
                <th>Finished</th>
                <th className="dr-num">Total</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>
                    <a href={`#/runs/${r.id}${kept}`}>
                      <Mono>{shortId(r.id)}</Mono>
                    </a>
                  </td>
                  <td>
                    <RunState state={r.state} failureClass={r.failureClass} cached={r.cachedFrom !== null} />
                  </td>
                  <td>{r.jobType}</td>
                  <td>{r.queue}</td>
                  <td>
                    {r.machine ?? (
                      <Text as="span" muted>
                        —
                      </Text>
                    )}
                  </td>
                  <td className="dr-num">
                    {r.attempt}
                    {r.cause === 'first' ? (
                      ''
                    ) : (
                      <Text as="span" muted>
                        {' '}
                        {r.cause}
                      </Text>
                    )}
                  </td>
                  <td className="dr-nowrap">
                    <Text as="span" muted>
                      {when(r.queuedAt)}
                    </Text>
                  </td>
                  <td className="dr-nowrap">
                    <Text as="span" muted>
                      {when(r.finishedAt)}
                    </Text>
                  </td>
                  <td className="dr-num">{formatDuration(r.totalMs)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        <Pager page={pages.page} onNewer={pages.newer} next={runs.data?.nextCursor ?? null} onOlder={pages.older} />
      </Loading>
    </Stack>
  )
}
