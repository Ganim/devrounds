import { useGates, usePages } from '../../data/resources.ts'
import { formatDuration, when } from '../../lib/format.ts'
import { countsText, redOf, totalOf } from '../../lib/ops.ts'
import { EmptyState, ListCard, Loading, Mono, Pager, Segmented, Stack, Text } from '../../ui/index.ts'
import { gateTone } from './GateState.tsx'

const STATES = ['running', 'passed', 'failed', 'cancelled']
const FILTERS = ['', ...STATES].map((s) => ({ value: s, label: s || 'all' }))

// Gates newest first (GET /gates), as cards: the cx-env gates queue is a card list, and a gate's row is short enough.
// The filters live in the hash (#/gates?state=failed&gate=pr; Metrics links a gate key) so the list beside an open
// gate keeps them.
export function GatesPage({ filters, selected }: { filters: URLSearchParams; selected?: string }) {
  const state = filters.get('state') ?? ''
  const query = new URLSearchParams()
  for (const name of ['state', 'gate']) {
    const value = filters.get(name)
    if (value) query.set(name, value)
  }
  const kept = query.size > 0 ? `?${query}` : ''
  const withState = (next: string) => {
    const q = new URLSearchParams(query)
    if (next) q.set('state', next)
    else q.delete('state')
    return q.size > 0 ? `?${q}` : ''
  }
  const pages = usePages(query.toString())
  if (pages.cursor) query.set('cursor', pages.cursor)
  const gates = useGates(query)
  const rows = gates.data?.gates ?? []
  return (
    <Stack>
      <div>
        <Segmented
          label="Gate state"
          options={FILTERS}
          value={state}
          onChange={(next) => {
            location.hash = `#/gates${withState(next)}`
          }}
        />
        {filters.get('gate') ? (
          <Text as="span" muted>
            {' '}
            gate {filters.get('gate')} · <a href={`#/gates${state ? `?state=${state}` : ''}`}>clear</a>
          </Text>
        ) : null}
      </div>
      <Loading data={gates.data} error={gates.error}>
        {rows.length === 0 ? (
          kept ? (
            <EmptyState
              kind="filtered"
              title="Nenhum gate com esses filtros"
              action={{ label: 'Limpar filtros', icon: 'x', href: '#/gates' }}
            />
          ) : (
            <EmptyState
              art="shield"
              title="Nenhum gate ainda"
              text="Um gate roda as checagens de uma mudança (testes, tipos, lint) antes do merge e mostra o resultado aqui."
              action={{ label: 'Ver pull requests', icon: 'git-pull-request', href: '#/pulls' }}
            />
          )
        ) : (
          <Stack gap="sm" as="ul">
            {rows.map((g) => {
              const total = totalOf(g.checks)
              return (
                <li key={g.id}>
                  <ListCard
                    href={`#/gates/${g.id}${kept}`}
                    selected={g.id === selected}
                    status={{ tone: gateTone(g.state), live: g.state === 'running', label: g.state }}
                    title={
                      <>
                        {g.key} {g.headSha ? <Mono muted>{g.headSha.slice(0, 7)}</Mono> : null}
                        {g.dirty ? ' (dirty)' : ''}
                      </>
                    }
                    meta={`${g.state} · ${countsText(g.checks, 'check')} · ${g.machine} · ${when(g.createdAt)}${
                      g.wallMs === null ? '' : ` · ${formatDuration(g.wallMs)}`
                    }`}
                    progress={
                      total > 0
                        ? { value: (total - g.checks.open) / total, tone: redOf(g.checks) > 0 ? 'danger' : undefined }
                        : undefined
                    }
                  />
                </li>
              )
            })}
          </Stack>
        )}
        <Pager page={pages.page} onNewer={pages.newer} next={gates.data?.nextCursor ?? null} onOlder={pages.older} />
      </Loading>
    </Stack>
  )
}
