import type { GateJson } from '../../data/contract.ts'
import { useArtifacts, useGate, useGates, usePages } from '../../data/resources.ts'
import { formatBytes, formatDuration, shortId } from '../../lib/format.ts'
import { redOf, totalOf } from '../../lib/ops.ts'
import { EmptyState } from '../../ui/v2/EmptyState.tsx'
import { ago, plural } from '../../ui/v2/format.ts'
import { ExecDialog } from './ExecDialog.tsx'
import { Chips, Meter, Pages, Status, Wait } from './parts.tsx'
import { at, FAILURE, GATE_STATE, RUN_STATE, stateOf } from './words.ts'

type Check = GateJson['checks'][number]

const FILTERS: [string, string][] = [
  ['', 'Todos'],
  ['running', 'Rodando'],
  ['passed', 'Passou'],
  ['failed', 'Falhou'],
  ['cancelled', 'Cancelado'],
]

/** The list's filters as a hash query (`?state=failed&gate=pr`), so the open gate's modal closes back onto them. */
function keptOf(filters: URLSearchParams): URLSearchParams {
  const kept = new URLSearchParams()
  for (const name of ['state', 'gate']) {
    const value = filters.get(name)
    if (value) kept.set(name, value)
  }
  return kept
}
const qs = (q: URLSearchParams) => (q.size > 0 ? `?${q}` : '')

// Execução › Gates: newest first as V2 cards, filtered by state with chips; a card opens the gate's modal
// (`#execucao/gates/<id>`) with its checks, the failure of the red one and each check's artifacts.
export function ExecGates({ filters, open }: { filters: URLSearchParams; open: string | null }) {
  const kept = keptOf(filters)
  const state = kept.get('state') ?? ''
  const pages = usePages(kept.toString())
  const query = new URLSearchParams(kept)
  if (pages.cursor) query.set('cursor', pages.cursor)
  const gates = useGates(query)
  const pick = (next: string) => {
    const q = new URLSearchParams(kept)
    if (next) q.set('state', next)
    else q.delete('state')
    location.hash = `#execucao/gates${qs(q)}`
  }
  const now = Date.now()
  return (
    <div className="ex">
      <div className="ex-bar">
        <Chips label="Estado do gate" options={FILTERS} value={state} onPick={pick} />
        {kept.get('gate') ? (
          <button
            type="button"
            className="chip on"
            title="Mostrar todos os gates"
            onClick={() => {
              kept.delete('gate')
              location.hash = `#execucao/gates${qs(kept)}`
            }}
          >
            gate {kept.get('gate')} ✕
          </button>
        ) : null}
      </div>
      <Wait remote={gates}>
        {(data) =>
          data.gates.length === 0 ? (
            kept.size > 0 ? (
              <EmptyState
                kind="filtered"
                title="Nenhum gate com esses filtros"
                action={{ label: 'Ver todos os gates', href: '#execucao/gates' }}
              />
            ) : (
              <EmptyState
                art="shield"
                title="Nenhum gate ainda"
                text="Um gate roda as checagens de uma mudança (testes, tipos, lint) antes do merge. Cada um aparece aqui com o resultado."
                action={{ label: 'Ver pull requests', href: '#prs' }}
              />
            )
          ) : (
            <>
              <div className="slg">
                {data.gates.map((g) => {
                  const [label, dot] = stateOf(GATE_STATE, g.state)
                  const total = totalOf(g.checks)
                  const red = redOf(g.checks)
                  return (
                    <a key={g.id} className="slcard glass" href={`#execucao/gates/${g.id}${qs(kept)}`}>
                      <div className="sl-head">
                        <div className="sl-id">
                          <div className="sl-name">{g.key}</div>
                          <div className="sl-sub">
                            {g.headSha ? <span className="mono">{g.headSha.slice(0, 7)}</span> : 'sem commit'}
                            {g.dirty ? ' · com mudanças locais' : ''} · {g.machine}
                          </div>
                        </div>
                        <Status label={label} dot={dot} />
                      </div>
                      <Meter done={total - g.checks.open} total={total} red={red > 0} />
                      <dl className="sl-kv">
                        <dt>Checagens</dt>
                        <dd>
                          {g.checks.finished} de {total} ok
                          {g.checks.failed > 0 ? <span className="t-bad"> · {g.checks.failed} falharam</span> : null}
                          {g.checks.open > 0 ? ` · ${g.checks.open} em aberto` : ''}
                        </dd>
                        <dt>Quando</dt>
                        <dd>
                          há {ago(g.createdAt, now)}
                          {g.wallMs === null ? '' : ` · levou ${formatDuration(g.wallMs)}`}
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
      {open ? <GateDialog id={open} closeHref={`#execucao/gates${qs(kept)}`} /> : null}
    </div>
  )
}

// Why a queued check waits (scheduler/placeable.ts), in the words of the screen.
function waitsText(u: Check['unplaced']): string | null {
  if (u === null) return null
  switch (u.reason) {
    case 'queue_paused':
      return `a fila ${u.queue} está pausada`
    case 'dispatch_paused':
      return 'o despacho do projeto está pausado'
    case 'no_machine':
      return 'nenhum computador pode rodar'
    case 'budget':
      return 'o orçamento diário dos agentes acabou'
    case 'machine_offline':
      return `${u.machine} está desligado`
    case 'isolation':
      return `nenhum computador ligado roda isolamento ${u.mode}`
    case 'memory':
      return `${u.machine} tem ${formatBytes(u.freeBytes)} livres de ${formatBytes(u.needBytes)}`
    case 'provisioning':
      return `um computador do pool ${u.pool} está a caminho`
    case 'compute_budget':
      return u.cause === 'disabled'
        ? `o pool ${u.pool} está desligado`
        : u.cause === 'pool_limit'
          ? `o pool ${u.pool} atingiu o limite de computadores`
          : `o pool ${u.pool} gastou os minutos de hoje`
  }
}

function GateDialog({ id, closeHref }: { id: string; closeHref: string }) {
  const gate = useGate(id)
  const g = gate.data
  const [label, dot] = g ? stateOf(GATE_STATE, g.state) : ['', '' as const]
  // Failures first, as `gate show` prints them.
  const checks = g
    ? [...g.checks].sort(
        (a, b) => Number(b.state === 'failed') - Number(a.state === 'failed') || a.ref.localeCompare(b.ref),
      )
    : []
  const failed = checks.filter((c) => c.failureSummary)
  return (
    <ExecDialog
      title={g ? g.key : 'Gate'}
      sub={
        g ? (
          <>
            <Status label={label} dot={dot} /> · {g.machine}
            {g.headSha ? (
              <>
                {' · '}
                <span className="mono">{g.headSha.slice(0, 7)}</span>
              </>
            ) : null}
            {g.wallMs === null ? '' : ` · ${formatDuration(g.wallMs)}`}
          </>
        ) : null
      }
      closeHref={closeHref}
      actions={
        g ? (
          <a className="btn" href={`#execucao/lotes/${g.batch}`}>
            Ver o lote
          </a>
        ) : null
      }
    >
      <Wait remote={gate}>
        {() => (
          <>
            {failed.map((c) => (
              <div key={c.ref} className="ex">
                <div className="ex-k">Falha em {c.ref}</div>
                <pre className="ex-log">{c.failureSummary}</pre>
                <div className="ex-bar">
                  <a className="btn sm" href={`#/runs/${c.runId}`}>
                    Ver log completo
                  </a>
                </div>
              </div>
            ))}
            <div className="ex-k">{plural(checks.length, 'checagem', 'checagens')}</div>
            <ul className="ex-rows">
              {checks.map((c) => (
                <CheckRow key={c.ref} check={c} />
              ))}
            </ul>
            {g ? (
              <div className="sl-note">
                Criado em {at(g.createdAt)}
                {g.finishedAt ? `, terminou em ${at(g.finishedAt)}` : ''}.
              </div>
            ) : null}
          </>
        )}
      </Wait>
    </ExecDialog>
  )
}

function CheckRow({ check: c }: { check: Check }) {
  const [label, dot] = stateOf(RUN_STATE, c.runState)
  const waits = waitsText(c.unplaced)
  const notes = [
    c.failureClass ? (FAILURE[c.failureClass] ?? c.failureClass) : null,
    c.cachedFrom !== null ? 'do cache' : null,
    c.attempt > 1 ? `tentativa ${c.attempt}` : null,
    c.exitCode !== null && c.exitCode !== 0 ? `saiu com ${c.exitCode}` : null,
  ].filter(Boolean)
  return (
    <li className="ex-row">
      <Status label={label} dot={dot} />
      <span className="grow">
        {c.ref}
        {c.jobType === c.ref ? null : <span className="dim"> {c.jobType}</span>}
        {notes.length > 0 ? <span className="dim"> · {notes.join(' · ')}</span> : null}
        {waits ? <span className="dim"> · espera: {waits}</span> : null}
      </span>
      <span className="dim">{formatDuration(c.durationMs)}</span>
      <Artifacts run={c.runId} />
      <a className="mono" href={`#/runs/${c.runId}`} title="Abrir o run">
        {shortId(c.runId)}
      </a>
    </li>
  )
}

/** "Artefatos (n)" of one check's run: what it uploaded, opened in Artefatos filtered by the run. */
function Artifacts({ run }: { run: string }) {
  const artifacts = useArtifacts(new URLSearchParams({ run }))
  const n = artifacts.data?.artifacts.length ?? 0
  if (n === 0) return null
  return (
    <a className="btn sm" href={`#/artifacts?run=${run}`}>
      Artefatos ({n})
    </a>
  )
}
