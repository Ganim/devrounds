import { type ReactElement, useState } from 'react'
import type { HubCallJson } from '../../data/contract.ts'
import { useHubCalls } from '../../data/resources.ts'
import { shortId } from '../../lib/format.ts'
import { EmptyState, Loading } from '../../ui/index.ts'
import { ago } from '../../ui/v2/format.ts'
import { GOOGLE_MARK, LINEAR_MARK, SLACK_MARK } from '../../ui/v2/logos.ts'
import { SettingsBadge, type SettingsSectionProps, settingsHref } from '../../ui/v2/settings.tsx'
import { svgOf, V2Icon } from '../../ui/v2/svg.tsx'
import './hub-calls.css'

const PAGE = 100
const MAX = 500
const DAY_MS = 86_400_000

// The result filter: the hash keeps the Portuguese word (`?resultado=falhou`); the API takes the outcome.
const RESULTS = [
  { id: '', label: 'Todas', outcome: null },
  { id: 'falhou', label: 'Falharam', outcome: 'error' },
  { id: 'recusada', label: 'Recusadas', outcome: 'refused' },
] as const
const OUTCOME: Record<string, { label: string; tone: string }> = {
  ok: { label: 'Feita', tone: 'ok' },
  error: { label: 'Falhou', tone: 'bad' },
  refused: { label: 'Recusada', tone: 'warn' },
}
const RISK: Record<string, string> = {
  read: 'leitura',
  'write-internal': 'escrita interna',
  'publish-external': 'publicação externa',
}
// V2 Integrações' search glyph (V2Integrations SEARCH_ICON).
const SEARCH_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>'
const MARK: Record<string, () => ReactElement> = {
  slack: () => svgOf(SLACK_MARK),
  linear: () => svgOf(LINEAR_MARK),
  google: () => svgOf(GOOGLE_MARK),
  github: () => <V2Icon name="prs" />,
  sentry: () => <V2Icon name="alert" />,
  'local-fs': () => <V2Icon name="file" />,
}

/** The API query: the result word, plus the old page's filters (`#/hub-calls?tool=&task=&run=&outcome=`) a link keeps. */
function apiQuery(filters: URLSearchParams, limit: number): URLSearchParams {
  const query = new URLSearchParams()
  for (const name of ['tool', 'task', 'run', 'outcome']) {
    const value = filters.get(name)
    if (value) query.set(name, value)
  }
  const outcome = RESULTS.find((r) => r.id === filters.get('resultado'))?.outcome
  if (outcome) query.set('outcome', outcome)
  query.set('limit', String(limit))
  return query
}

// The hub's audit (GET /api/hub/calls), newest first: every tool call that reached the tenant, refused and failed ones
// included. A row holds what was asked and sent, never a value: each argument's SHA-256 and length (URLs keep their host
// and path), the provider's requests without query, and the error with vault values redacted. Configurações › Registros
// › Chamadas do hub (P5-T72) draws it as a list of rows that open in place; the search narrows the loaded rows by tool,
// provider, task or who called.
export function HubCallsPage({ filters }: { filters: URLSearchParams }) {
  const [limit, setLimit] = useState(PAGE)
  const [open, setOpen] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const calls = useHubCalls(apiQuery(filters, limit))
  const result = filters.get('resultado') ?? ''
  const go = (next: URLSearchParams) => {
    location.hash = settingsHref('chamadas', undefined, next)
  }
  const pick = (id: string) => {
    const next = new URLSearchParams(filters)
    next.delete('outcome')
    if (id) next.set('resultado', id)
    else next.delete('resultado')
    go(next)
  }
  const pinned = ['tool', 'task', 'run'].filter((name) => filters.get(name))
  const loaded = calls.data?.calls ?? []
  const needle = search.trim().toLowerCase()
  const rows = needle
    ? loaded.filter((c) =>
        [c.tool, c.provider, c.task, c.member, c.machine, c.errorCode].some((v) => v?.toLowerCase().includes(needle)),
      )
    : loaded
  const filtered = result !== '' || pinned.length > 0 || filters.get('outcome') !== null
  return (
    <div className="hc">
      <div className="hc-bar">
        <div className="seg" role="tablist" aria-label="Resultado">
          {RESULTS.map((r) => (
            <button
              key={r.id}
              type="button"
              role="tab"
              aria-selected={result === r.id}
              className={result === r.id ? 'on' : undefined}
              onClick={() => pick(r.id)}
            >
              {r.label}
            </button>
          ))}
        </div>
        <label className="hc-search">
          {svgOf(SEARCH_ICON)}
          <input
            type="search"
            value={search}
            placeholder="Buscar ferramenta, tarefa ou máquina"
            aria-label="Buscar nas chamadas"
            spellCheck={false}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
      </div>
      {pinned.length > 0 ? (
        <div className="chips">
          {pinned.map((name) => (
            <button
              key={name}
              type="button"
              className="chip hc-pin"
              title="Tirar este filtro"
              onClick={() => {
                const next = new URLSearchParams(filters)
                next.delete(name)
                go(next)
              }}
            >
              {name === 'tool' ? 'Ferramenta' : name === 'task' ? 'Tarefa' : 'Execução'}: {filters.get(name)}
              <V2Icon name="close" />
            </button>
          ))}
        </div>
      ) : null}
      <Loading data={calls.data} error={calls.error}>
        {rows.length === 0 ? (
          filtered || needle ? (
            <EmptyState
              kind="filtered"
              size="section"
              title={needle ? `Nenhuma chamada com “${search.trim()}”` : 'Nenhuma chamada com esses filtros'}
              action={{
                label: 'Ver todas',
                icon: 'x',
                onClick: () => {
                  setSearch('')
                  go(new URLSearchParams())
                },
              }}
            />
          ) : (
            <EmptyState
              art="plug"
              title="Nenhuma chamada ainda"
              text="Toda vez que um agente ou esta tela usa uma integração, a chamada fica registrada aqui para auditoria."
              action={{ label: 'Ver integrações', icon: 'plug', href: settingsHref('integracoes') }}
            />
          )
        ) : (
          <>
            <ol className="hc-list">
              {rows.map((c) => (
                <CallRow
                  key={c.id}
                  call={c}
                  open={open === c.id}
                  onToggle={() => setOpen(open === c.id ? null : c.id)}
                />
              ))}
            </ol>
            {loaded.length >= limit && limit < MAX ? (
              <button type="button" className="btn hc-more" onClick={() => setLimit(Math.min(MAX, limit + PAGE))}>
                Mostrar mais {PAGE}
              </button>
            ) : null}
          </>
        )}
      </Loading>
    </div>
  )
}

function CallRow({ call: c, open, onToggle }: { call: HubCallJson; open: boolean; onToggle: () => void }) {
  const outcome = OUTCOME[c.outcome] ?? { label: c.outcome, tone: '' }
  const mark = c.provider ? MARK[c.provider] : undefined
  return (
    <li className={`hc-item${open ? ' open' : ''}`}>
      <button type="button" className="hc-row" aria-expanded={open} onClick={onToggle}>
        <span className="hc-mark" aria-hidden="true">
          {mark ? mark() : (c.provider ?? c.tool).charAt(0).toUpperCase()}
        </span>
        <span className="hc-main">
          <span className="hc-tool">{c.tool}</span>
          <span className="hc-meta">
            {c.run === null ? `${c.member} pela web` : `agente${c.task ? ` em ${c.task}` : ''}`}
            {c.machine ? ` · ${c.machine}` : ''} · {RISK[c.risk ?? ''] ?? 'risco desconhecido'} · {c.durationMs} ms
          </span>
        </span>
        <span className={`chip ${outcome.tone}`}>
          {outcome.label}
          {c.errorCode ? ` ${c.errorCode}` : ''}
        </span>
        <time className="hc-time" dateTime={c.at} title={new Date(c.at).toLocaleString('pt-BR')}>
          há {ago(c.at)}
        </time>
        <span className="hc-chev">
          <V2Icon name="chevronDown" />
        </span>
      </button>
      {open ? <Details call={c} /> : null}
    </li>
  )
}

function Details({ call: c }: { call: HubCallJson }) {
  const args = Object.entries(c.argsDigest)
  return (
    <div className="hc-detail">
      {c.run !== null ? (
        <p className="hc-links">
          <a href={`#/runs/${c.run}`}>Abrir a execução {shortId(c.run)}</a>
          {c.task ? <a href={`#plano/quadro/${encodeURIComponent(c.task)}`}>Abrir {c.task}</a> : null}
        </p>
      ) : null}
      <h4>Argumentos</h4>
      {args.length === 0 ? (
        <p className="hc-dim">Sem argumentos.</p>
      ) : (
        <>
          <p className="hc-dim">Guardados só como resumo: o SHA-256 e o tamanho de cada valor.</p>
          <dl className="hc-args">
            {args.map(([name, digest]) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>
                  {digest.url ? <span>{digest.url} · </span> : null}
                  {digest.length} caracteres · <code>{digest.sha256.slice(0, 16)}</code>
                </dd>
              </div>
            ))}
          </dl>
        </>
      )}
      <h4>Requisições</h4>
      {c.requests.length === 0 ? (
        <p className="hc-dim">Nenhuma requisição saiu do control plane.</p>
      ) : (
        <ul className="hc-reqs">
          {c.requests.map((r) => (
            <li key={`${r.method} ${r.url} ${r.ms}`}>
              <code>
                {r.method} {r.url}
              </code>
              <span className={`chip ${r.status !== null && r.status < 400 ? 'ok' : 'bad'}`}>
                {r.status ?? 'sem resposta'}
              </span>
              <span className="hc-dim">{r.ms} ms</span>
            </li>
          ))}
        </ul>
      )}
      {c.errorCode ? (
        <>
          <h4>Erro</h4>
          <pre className="hc-err">{`${c.errorCode}${c.errorData ? `\n${JSON.stringify(c.errorData, null, 2)}` : ''}`}</pre>
        </>
      ) : null}
    </div>
  )
}

// Configurações › Registros › Chamadas do hub (P5 IA spec §4): the audit above, its filters kept in the hash's query.
export function HubCallsSection({ query }: SettingsSectionProps) {
  return <HubCallsPage filters={query} />
}

/** "2 com erro" when calls failed or were refused in the last day; the same first page the section loads. */
export function HubCallsBadge() {
  const calls = useHubCalls(apiQuery(new URLSearchParams(), PAGE))
  const since = Date.now() - DAY_MS
  const bad = (calls.data?.calls ?? []).filter((c) => c.outcome !== 'ok' && Date.parse(c.at) >= since).length
  return bad > 0 ? <SettingsBadge tone="bad">{bad} com erro</SettingsBadge> : null
}
