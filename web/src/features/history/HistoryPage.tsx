import type { EventView } from '../../data/contract.ts'
import { useEvents } from '../../data/resources.ts'
import { EmptyState, Loading } from '../../ui/index.ts'
import { settingsHref } from '../../ui/v2/settings.tsx'
import { clock, dayLabel, describe, EVENT_GROUPS, type EventGroup, groupOf, hrefOf, toneOf } from './events.ts'
import './events.css'

const LIMIT = '200'

/**
 * Configurações › Registros › Eventos (P5-T72): the project's newest 200 events as a timeline grouped by day, each one a
 * sentence ("guilherme moveu P5-T72 de a fazer para em andamento") that opens its task or flow run. The group filter
 * lives in the hash (`?tipo=fluxos`), so a filtered view is a link; older history has no UI.
 */
export function HistoryPage({ query = new URLSearchParams() }: { query?: URLSearchParams }) {
  const events = useEvents(new URLSearchParams({ order: 'desc', limit: LIMIT }))
  const all = events.data ?? []
  const group = (query.get('tipo') ?? 'todos') as EventGroup | 'todos'
  const rows = group === 'todos' ? all : all.filter((e) => groupOf(e.kind) === group)
  const count = (id: EventGroup | 'todos') =>
    id === 'todos' ? all.length : all.filter((e) => groupOf(e.kind) === id).length
  const pick = (id: string) => {
    const next = new URLSearchParams(query)
    if (id === 'todos') next.delete('tipo')
    else next.set('tipo', id)
    location.hash = settingsHref('eventos', undefined, next)
  }
  return (
    <Loading data={events.data} error={events.error}>
      {all.length === 0 ? (
        <EmptyState
          art="clock"
          title="Nada aconteceu ainda"
          text="Cada mudança no projeto, de quem fez e quando, entra nesta linha do tempo: tarefas, critérios, fluxos e serviços."
          action={{ label: 'Abrir o plano', icon: 'kanban', href: '#plano/quadro' }}
        />
      ) : (
        <div className="ev">
          <div className="seg ev-seg" role="tablist" aria-label="Tipo de evento">
            {EVENT_GROUPS.map((g) => (
              <button
                key={g.id}
                type="button"
                role="tab"
                aria-selected={group === g.id}
                className={group === g.id ? 'on' : undefined}
                onClick={() => pick(g.id)}
              >
                {g.label} <span className="ev-n">{count(g.id)}</span>
              </button>
            ))}
          </div>
          {rows.length === 0 ? (
            <EmptyState
              kind="filtered"
              size="section"
              title="Nenhum evento deste tipo entre os 200 mais recentes"
              action={{ label: 'Ver todos', onClick: () => pick('todos') }}
            />
          ) : (
            byDay(rows).map(([day, list]) => (
              <section key={day} className="ev-day" aria-label={day}>
                <h3 className="ev-dayname">{day}</h3>
                <ol className="ev-list">
                  {list.map((e) => (
                    <EventRow key={e.id} e={e} />
                  ))}
                </ol>
              </section>
            ))
          )}
          {all.length >= Number(LIMIT) ? <p className="ev-foot">Mostrando os {LIMIT} eventos mais recentes.</p> : null}
        </div>
      )}
    </Loading>
  )
}

function byDay(rows: EventView[]): [string, EventView[]][] {
  const days = new Map<string, EventView[]>()
  for (const e of rows) {
    const day = dayLabel(e.at)
    days.set(day, [...(days.get(day) ?? []), e])
  }
  return [...days]
}

function EventRow({ e }: { e: EventView }) {
  const { text, detail, byActor } = describe(e)
  const reason = e.reason && e.reason !== detail ? e.reason : null
  const href = hrefOf(e)
  const body = (
    <>
      <span className={`ev-dot ${toneOf(e)}`} aria-hidden="true" />
      <span className="ev-body">
        <span className="ev-text">
          {byActor ? (
            <>
              <b>{e.actor}</b>
              {e.actorKind === 'agent' ? <span className="ev-agent">agente</span> : null} {text}
            </>
          ) : (
            text
          )}
        </span>
        {detail ? <span className="ev-detail">{detail}</span> : null}
        {reason ? <span className="ev-detail">Motivo: {reason}</span> : null}
      </span>
      <time className="ev-time" dateTime={e.at} title={new Date(e.at).toLocaleString('pt-BR')}>
        {clock(e.at)}
      </time>
    </>
  )
  return (
    <li>
      {href ? (
        <a className="ev-row" href={href}>
          {body}
        </a>
      ) : (
        <div className="ev-row">{body}</div>
      )}
    </li>
  )
}
