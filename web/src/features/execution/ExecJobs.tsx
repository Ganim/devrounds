import type { RunSummaryJson } from '../../data/contract.ts'
import { useJobs, usePages, useRunAction, useRuns } from '../../data/resources.ts'
import { shortId } from '../../lib/format.ts'
import { useToast } from '../../ui/index.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { ago, plural } from '../../ui/v2/format.ts'
import { Chips, Pages, Status, Wait } from './parts.tsx'
import { JOB_STATE, RUN_STATE, stateOf } from './words.ts'

// GET /runs filters one state at a time; these are the runs that hold or wait for a machine.
const LIVE = ['running', 'admitted', 'offered', 'queued'] as const
const NO_MACHINE = 'Na fila, sem computador ainda'

// Execução › Jobs: what runs now and what waits, one card per machine, each run stopped in one click; under it the
// jobs by state (GET /jobs), newest first.
export function ExecJobs({ filters }: { filters: URLSearchParams }) {
  const running = useRuns(new URLSearchParams({ state: 'running' }))
  const admitted = useRuns(new URLSearchParams({ state: 'admitted' }))
  const offered = useRuns(new URLSearchParams({ state: 'offered' }))
  const queued = useRuns(new URLSearchParams({ state: 'queued' }))
  const reads = [running, admitted, offered, queued]
  const error = reads.find((r) => r.error)?.error ?? null
  const ready = reads.every((r) => r.data !== null)
  const live = { data: ready ? reads.flatMap((r) => r.data?.runs ?? []) : null, error }
  return (
    <div className="ex">
      <Wait remote={live}>
        {(runs) => {
          if (runs.length === 0)
            return (
              <EmptyState
                size="section"
                art="machine"
                title="Nada rodando agora"
                text="Os computadores estão livres. Quando um gate ou um agente puser trabalho na fila, ele aparece aqui por computador."
                action={{ label: 'Ver gates', href: '#execucao/gates' }}
              />
            )
          const byMachine = new Map<string, RunSummaryJson[]>()
          for (const r of runs) {
            const key = r.machine ?? NO_MACHINE
            byMachine.set(key, [...(byMachine.get(key) ?? []), r])
          }
          const order = (s: string) => LIVE.indexOf(s as (typeof LIVE)[number])
          return (
            <div className="slg">
              {[...byMachine].map(([machine, list]) => (
                <article key={machine} className="slcard glass" aria-label={machine}>
                  <div className="sl-head">
                    <div className="sl-id">
                      <div className="sl-name">{machine}</div>
                      <div className="sl-sub">
                        {plural(list.filter((r) => r.state === 'running').length, 'rodando', 'rodando')} ·{' '}
                        {plural(list.filter((r) => r.state !== 'running').length, 'esperando', 'esperando')}
                      </div>
                    </div>
                  </div>
                  <ul className="ex-rows">
                    {[...list]
                      .sort((a, b) => order(a.state) - order(b.state) || a.queuedAt.localeCompare(b.queuedAt))
                      .map((r) => (
                        <LiveRun key={r.id} run={r} />
                      ))}
                  </ul>
                </article>
              ))}
            </div>
          )
        }}
      </Wait>
      <History filters={filters} />
    </div>
  )
}

function LiveRun({ run: r }: { run: RunSummaryJson }) {
  const toast = useToast()
  const { run, pending } = useRunAction()
  const [label, dot] = stateOf(RUN_STATE, r.state)
  const stop = () =>
    run({ id: r.id, verb: 'stop' }).then(
      () => toast({ text: `${r.jobType}: cancelado.`, tone: 'ok' }),
      (err: { code?: string; message: string }) =>
        toast({ text: `Não deu para cancelar: ${`${err.code ?? ''} ${err.message}`.trim()}`, tone: 'danger' }),
    )
  return (
    <li className="ex-row">
      <Status label={label} dot={dot} />
      <span className="grow">
        <a href={`#/runs/${r.id}`}>{r.jobType}</a>
        <span className="dim">
          {' '}
          · fila {r.queue} · há {ago(r.queuedAt, Date.now())}
          {r.attempt > 1 ? ` · tentativa ${r.attempt}` : ''}
        </span>
      </span>
      <button type="button" className="btn sm" disabled={pending} onClick={stop}>
        Cancelar
      </button>
    </li>
  )
}

const JOB_FILTERS: [string, string][] = [
  ['', 'Todos'],
  ['open', 'Em aberto'],
  ['finished', 'Concluídos'],
  ['failed', 'Falharam'],
  ['stopped', 'Parados'],
  ['skipped', 'Pulados'],
]

function History({ filters }: { filters: URLSearchParams }) {
  const state = filters.get('state') ?? ''
  const query = new URLSearchParams(state ? { state } : {})
  const pages = usePages(query.toString())
  if (pages.cursor) query.set('cursor', pages.cursor)
  const jobs = useJobs(query)
  return (
    <>
      <div className="ex-k">Histórico de jobs</div>
      <Chips
        label="Estado do job"
        options={JOB_FILTERS}
        value={state}
        onPick={(v) => {
          location.hash = `#execucao/jobs${v ? `?state=${v}` : ''}`
        }}
      />
      <Wait remote={jobs}>
        {(data) =>
          data.jobs.length === 0 ? (
            state ? (
              <EmptyState
                size="section"
                kind="filtered"
                title="Nenhum job neste estado"
                action={{ label: 'Ver todos', href: '#execucao/jobs' }}
              />
            ) : (
              <EmptyState
                size="section"
                art="stack"
                title="Nenhum job ainda"
                text="Cada passo que um gate, um agente ou um fluxo põe na fila vira um job aqui."
              />
            )
          ) : (
            <>
              <ul className="ex-rows glass slcard">
                {data.jobs.map((j) => {
                  const [label, dot] = stateOf(JOB_STATE, j.state)
                  const [last] = stateOf(RUN_STATE, j.lastRun.state)
                  return (
                    <li key={j.id} className="ex-row">
                      <Status label={label} dot={dot} />
                      <span className="grow">
                        {j.ref ?? j.jobType}
                        <span className="dim">
                          {j.ref ? ` ${j.jobType}` : ''}
                          {j.attempts > 1 ? ` · ${j.attempts} tentativas` : ''}
                          {j.dependsOn.length > 0 ? ` · depois de ${j.dependsOn.join(', ')}` : ''}
                          {` · último run: ${last.toLowerCase()}`}
                        </span>
                      </span>
                      {j.batch ? (
                        <a className="btn sm" href={`#execucao/lotes/${j.batch}`}>
                          Lote
                        </a>
                      ) : null}
                      <a className="mono" href={`#/runs/${j.lastRun.id}`} title="Abrir o último run">
                        {shortId(j.lastRun.id)}
                      </a>
                    </li>
                  )
                })}
              </ul>
              <Pages page={pages.page} next={data.nextCursor} onNewer={pages.newer} onOlder={pages.older} />
            </>
          )
        }
      </Wait>
    </>
  )
}
