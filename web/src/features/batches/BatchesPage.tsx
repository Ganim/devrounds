import { useBatches, usePages } from '../../data/resources.ts'
import { shortId, when } from '../../lib/format.ts'
import { countsText, countsTone, redOf, totalOf } from '../../lib/ops.ts'
import { EmptyState, ListCard, Loading, Mono, Pager, Stack } from '../../ui/index.ts'

// Batches newest first (GET /batches): `batch submit` files and the batch behind each gate, with their jobs counted by
// state. A batch opens beside the list (#/batches/<id>).
export function BatchesPage({ selected }: { selected?: string }) {
  const pages = usePages('')
  const query = new URLSearchParams(pages.cursor ? { cursor: pages.cursor } : {})
  const batches = useBatches(query)
  const rows = batches.data?.batches ?? []
  return (
    <Loading data={batches.data} error={batches.error}>
      {rows.length === 0 ? (
        <EmptyState
          art="stack"
          title="Nenhum lote ainda"
          text="Um lote junta os jobs que rodam juntos, como as checagens de um gate. Cada gate novo cria o seu."
          action={{ label: 'Ver gates', icon: 'shield-check', href: '#/gates' }}
        />
      ) : (
        <Stack gap="sm" as="ul">
          {rows.map((b) => {
            const total = totalOf(b.jobs)
            const tone = countsTone(b.jobs)
            return (
              <li key={b.id}>
                <ListCard
                  href={`#/batches/${b.id}`}
                  selected={b.id === selected}
                  status={{ tone, live: tone === 'info', label: tone === 'info' ? 'open' : 'ended' }}
                  title={
                    <>
                      {b.gate ? `gate ${b.gate.key}` : 'batch'} <Mono muted>{shortId(b.id)}</Mono>
                    </>
                  }
                  meta={`${countsText(b.jobs, 'job')} · by ${b.createdBy} · ${when(b.createdAt)}`}
                  progress={
                    total > 0
                      ? { value: (total - b.jobs.open) / total, tone: redOf(b.jobs) > 0 ? 'danger' : undefined }
                      : undefined
                  }
                />
              </li>
            )
          })}
        </Stack>
      )}
      <Pager page={pages.page} onNewer={pages.newer} next={batches.data?.nextCursor ?? null} onOlder={pages.older} />
    </Loading>
  )
}
