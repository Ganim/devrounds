import { useBatch, useBatches, usePages } from '../../data/resources.ts'
import { shortId } from '../../lib/format.ts'
import { redOf, totalOf } from '../../lib/ops.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { ago, plural } from '../../ui/v2/format.ts'
import { ExecDialog } from './ExecDialog.tsx'
import { Meter, Pages, Status, Wait } from './parts.tsx'
import { JOB_STATE, stateOf } from './words.ts'

// Execução › Lotes: the jobs submitted together (each gate's checks, a `batch submit`) as V2 cards counting their jobs
// by state; a card opens the lote's modal (`#execucao/lotes/<id>`) with each job and its latest run.
export function ExecLotes({ open }: { open: string | null }) {
  const pages = usePages('')
  const batches = useBatches(new URLSearchParams(pages.cursor ? { cursor: pages.cursor } : {}))
  const now = Date.now()
  return (
    <div className="ex">
      <Wait remote={batches}>
        {(data) =>
          data.batches.length === 0 ? (
            <EmptyState
              art="stack"
              title="Nenhum lote ainda"
              text="Um lote junta os jobs que rodam juntos, como as checagens de um gate. Cada gate novo cria o seu."
              action={{ label: 'Ver gates', href: '#execucao/gates' }}
            />
          ) : (
            <>
              <div className="slg">
                {data.batches.map((b) => {
                  const total = totalOf(b.jobs)
                  const red = redOf(b.jobs)
                  const running = b.jobs.open > 0
                  return (
                    <a key={b.id} className="slcard glass" href={`#execucao/lotes/${b.id}`}>
                      <div className="sl-head">
                        <div className="sl-id">
                          <div className="sl-name">{b.gate ? `Gate ${b.gate.key}` : 'Lote avulso'}</div>
                          <div className="sl-sub">
                            <span className="mono">{shortId(b.id)}</span> · por {b.createdBy} · há{' '}
                            {ago(b.createdAt, now)}
                          </div>
                        </div>
                        <Status
                          label={running ? 'Em aberto' : red > 0 ? 'Com falhas' : 'Concluído'}
                          dot={running ? 'run' : red > 0 ? 'bad' : 'ok'}
                        />
                      </div>
                      <Meter done={total - b.jobs.open} total={total} red={red > 0} />
                      <dl className="sl-kv">
                        <dt>Jobs</dt>
                        <dd>
                          {b.jobs.finished} de {total} concluídos
                          {b.jobs.failed > 0 ? <span className="t-bad"> · {b.jobs.failed} falharam</span> : null}
                          {b.jobs.open > 0 ? ` · ${b.jobs.open} em aberto` : ''}
                        </dd>
                      </dl>
                    </a>
                  )
                })}
              </div>
              <Pages page={pages.page} next={data.nextCursor} onNewer={pages.newer} onOlder={pages.older} />
            </>
          )
        }
      </Wait>
      {open ? <BatchDialog id={open} /> : null}
    </div>
  )
}

function BatchDialog({ id }: { id: string }) {
  const batch = useBatch(id)
  const jobs = batch.data?.jobs ?? []
  return (
    <ExecDialog
      title={`Lote ${shortId(id)}`}
      sub={batch.data ? plural(jobs.length, 'job', 'jobs') : null}
      closeHref="#execucao/lotes"
    >
      <Wait remote={batch}>
        {() =>
          jobs.length === 0 ? (
            <EmptyState size="section" art="stack" title="Este lote não tem jobs" />
          ) : (
            <ul className="ex-rows">
              {jobs.map((j) => {
                const [label, dot] = stateOf(JOB_STATE, j.state)
                return (
                  <li key={j.jobId} className="ex-row">
                    <Status label={label} dot={dot} />
                    <span className="grow">
                      {j.ref}
                      {j.jobType === j.ref ? null : <span className="dim"> {j.jobType}</span>}
                      {j.cachedFrom !== null ? <span className="dim"> · do cache</span> : null}
                    </span>
                    <a className="mono" href={`#/runs/${j.runId}`} title="Abrir o run">
                      {shortId(j.runId)}
                    </a>
                  </li>
                )
              })}
            </ul>
          )
        }
      </Wait>
    </ExecDialog>
  )
}
