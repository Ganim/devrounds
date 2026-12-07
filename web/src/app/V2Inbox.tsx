import { useEffect, useRef, useState } from 'react'
import type { DockItemJson, DockSourceJson } from '../data/contract.ts'
import { useAgentBudgets, useNotificationActions, useNotifications, useSetAgentBudget } from '../data/resources.ts'
import { callHref, countLabel, itemHref } from '../features/notifications/notifications.ts'
import { useToast } from '../ui/index.ts'
import { ago, plural } from '../ui/v2/format.ts'
import { V2_ICONS } from '../ui/v2/icons.ts'
import { CALENDAR_LOGO, LINEAR_MARK, MAIL_LOGO, SLACK_MARK } from '../ui/v2/logos.ts'
import { svgOf } from '../ui/v2/svg.tsx'

// The notification dock at the bottom right (P5-T51), a copy of cx-env page-v2.html @7d69dd2 `v2InboxHtml`: one
// overlapping logo bubble per source with its red count, and the open source's list above them. Only the data differs:
// sources come from control-plane notifications/dock.ts, and an item opens its DevRounds screen (a chat message in
// Messages, a mail thread in Mail) where the panel opened its Slack modal, so Mail, Calendar and Messages stay one
// click away without the old round bubbles.

// The marks the panel draws (ui/v2/logos.ts). Chat wears Slack's
// mark as on the panel; DevRounds' own sources take the panel glyph closest to them, else its `integrations` fallback.
const LOGOS: Record<string, string> = {
  calendar: CALENDAR_LOGO,
  linear: LINEAR_MARK,
  mail: MAIL_LOGO,
  messages: SLACK_MARK,
  'flow-runs': V2_ICONS.flow,
  questions: V2_ICONS.terminal,
  waiting: V2_ICONS.alert,
}
const logoOf = (id: string) => svgOf(LOGOS[id] ?? V2_ICONS.integrations)

const initials = (name: string) =>
  name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w.charAt(0).toUpperCase())
    .join('') || '?'

/** A meeting reads by its time ("agora", "em 12 min", "às 14:30"); everything else by its age. */
function whenOf(source: string, item: DockItemJson, now: number): string {
  if (source !== 'calendar') return `há ${ago(item.at, now)}`
  const at = Date.parse(item.at)
  if (at <= now) return 'agora'
  if (at - now < 60 * 60_000) return `em ${Math.max(1, Math.round((at - now) / 60_000))} min`
  const d = new Date(at)
  const sameDay = d.toDateString() === new Date(now).toDateString()
  return `${sameDay ? '' : `${d.toLocaleDateString('pt-BR', { weekday: 'short' })} `}às ${d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`
}

export function V2Inbox() {
  const dock = useNotifications()
  const actions = useNotificationActions()
  const toast = useToast()
  const [open, setOpen] = useState<string | null>(null)
  // "Ler todas" arms on the first click for 5 s and marks on the second, as on the panel.
  const [armed, setArmed] = useState<string | null>(null)
  const root = useRef<HTMLElement>(null)
  const sources = dock.data?.sources ?? []
  const shown = sources.find((s) => s.id === open) ?? null

  // A click outside closes the list; a click on a row opens its item (delegated, as on the panel). The row's own
  // buttons stop the event in React, so it never reaches here.
  const handlers = useRef({ openRow: (_id: string) => {} })
  useEffect(() => {
    if (open === null) return
    const rowOf = (e: Event) => (e.target as Element).closest?.('[data-inbox-open]') as HTMLElement | null
    const outside = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) return setOpen(null)
      const row = rowOf(e)
      if (row?.dataset.inboxOpen) handlers.current.openRow(row.dataset.inboxOpen)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(null)
    }
    document.addEventListener('click', outside)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('click', outside)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  useEffect(() => {
    if (armed === null) return
    const timer = setTimeout(() => setArmed(null), 5000)
    return () => clearTimeout(timer)
  }, [armed])

  const failed = (err: { code?: string; message: string }) =>
    toast({ text: `Notificações: ${`${err.code ?? ''} ${err.message}`.trim()}`, tone: 'danger' })
  const read = (source: string, item: string) => void actions.read({ source, item }).catch(failed)
  const readAll = (source: DockSourceJson) => {
    if (armed !== source.id) return setArmed(source.id)
    setArmed(null)
    actions.readAll({ source: source.id }).catch(failed)
  }
  const openItem = (source: string, item: DockItemJson) => {
    const href = itemHref(source, item)
    if (href.startsWith('#')) window.location.hash = href
    else window.open(href, '_blank', 'noopener')
    setOpen(null)
    // Opening an item reads it; meetings stay until they are over.
    if (source !== 'calendar') read(source, item.id)
  }
  // "Aguardando você" items carry their decision (control-plane notifications/dock.ts waitingSource): a held budget is
  // released here with its caps kept, anything else opens where it is decided.
  const budgets = useAgentBudgets()
  const setBudget = useSetAgentBudget()
  const act = (source: string, item: DockItemJson) => {
    const action = item.action
    if (!action) return
    if (action.kind === 'open') return openItem(source, { ...item, url: action.href })
    const b = (budgets.data ?? []).find(
      (x) => x.subject.kind === action.subject.kind && x.subject.key === action.subject.key,
    )
    if (!b) return toast({ text: 'Esse orçamento mudou. Abra Configurações › Orçamentos.', tone: 'danger' })
    const subject = b.subject.kind === 'job_type' ? { jobType: b.subject.key } : { member: b.subject.key }
    setBudget
      .set({ ...subject, usdPerDay: b.usdPerDay, tokensPerDay: b.tokensPerDay, usdPerRun: b.usdPerRun, held: false })
      .then(() => {
        toast({ text: `${b.subject.key} liberado: a fila volta a andar.`, tone: 'ok' })
        read(source, item.id)
      }, failed)
  }
  handlers.current.openRow = (id) => {
    const item = shown?.items.find((it) => it.id === id)
    if (shown && item) openItem(shown.id, item)
  }

  const now = Date.now()
  const readable = shown !== null && shown.id !== 'calendar'
  return (
    <aside className="v2-inbox" id="v2-inbox" aria-label="Notificações" ref={root}>
      {sources.length > 0 ? (
        <div className="ibubs">
          {sources.map((s, i) => {
            const on = s.id === open
            const tip =
              s.error && !s.count
                ? `${s.label}: falha ao consultar`
                : `${s.label} · ${s.id === 'calendar' ? plural(s.count, 'reunião próxima', 'reuniões próximas') : plural(s.count, 'não lida', 'não lidas')}`
            return (
              <button
                key={s.id}
                type="button"
                className={`ibub${on ? ' open' : ''}`}
                // Stacked right to left like the projects group mirrored: the first source sits on top.
                style={{ zIndex: on ? sources.length + 1 : sources.length - i }}
                aria-expanded={on}
                title={tip}
                aria-label={tip}
                onClick={() => setOpen(on ? null : s.id)}
              >
                {logoOf(s.id)}
                {s.count ? (
                  <span className="cnt">{countLabel(s.count)}</span>
                ) : s.error ? (
                  <span className="cnt err">!</span>
                ) : null}
              </button>
            )
          })}
        </div>
      ) : null}
      {shown ? (
        <div className="ipop" role="dialog" aria-label={shown.label}>
          <div className="ipop-h">
            {logoOf(shown.id)}
            <b>{shown.label}</b>
            <span className="dim">
              {shown.id === 'calendar'
                ? plural(shown.count, 'próxima', 'próximas')
                : plural(shown.count, 'não lida', 'não lidas')}
            </span>
            <span className="spacer" />
            {readable && shown.count > 0 ? (
              <button
                type="button"
                className={`ireadall${armed === shown.id ? ' armed' : ''}`}
                disabled={actions.pending}
                title="Marcar como lidas as que estão na lista"
                onClick={() => readAll(shown)}
              >
                {actions.pending ? 'Lendo…' : armed === shown.id ? `Confirmar ${shown.items.length}` : 'Ler todas'}
              </button>
            ) : null}
            <button type="button" title="Consultar agora" onClick={dock.refresh}>
              Atualizar
            </button>
          </div>
          {shown.error ? <div className="ipop-err">Falha na última consulta: {shown.error}</div> : null}
          <div className="ipop-list scroll">
            {shown.items.length > 0 ? (
              shown.items.map((it) => {
                const join = callHref(it)
                return (
                  // The row holds its own buttons, so it is a div opened through the delegated listener above.
                  <div key={it.id} className="irow" data-inbox-open={it.id}>
                    {it.image !== null || it.author !== null ? (
                      <span className="iav">
                        {it.image ? (
                          <img src={it.image} alt="" loading="lazy" referrerPolicy="no-referrer" />
                        ) : (
                          initials(it.author ?? '?')
                        )}
                        {it.more ? <span className="imore">+{it.more}</span> : null}
                      </span>
                    ) : (
                      <span className="idot" />
                    )}
                    <div className="ibody">
                      <div className="it">{it.title}</div>
                      {it.subtitle ? <div className="is">{it.subtitle}</div> : null}
                    </div>
                    <span className="iwhen">{whenOf(shown.id, it, now)}</span>
                    {join ? (
                      <button
                        type="button"
                        className="ijoin"
                        title={`Entrar na reunião (${join})`}
                        onClick={(e) => {
                          e.stopPropagation()
                          window.open(join, '_blank', 'noopener')
                        }}
                      >
                        Entrar
                      </button>
                    ) : null}
                    {it.action ? (
                      <button
                        type="button"
                        className="ijoin"
                        disabled={setBudget.pending}
                        onClick={(e) => {
                          e.stopPropagation()
                          act(shown.id, it)
                        }}
                      >
                        {it.action.label}
                      </button>
                    ) : null}
                    {readable ? (
                      <button
                        type="button"
                        className="iread"
                        title="Marcar como lida"
                        aria-label="Marcar como lida"
                        onClick={(e) => {
                          e.stopPropagation()
                          read(shown.id, it.id)
                        }}
                      >
                        ✓
                      </button>
                    ) : null}
                  </div>
                )
              })
            ) : (
              <div className="ipop-empty">Nada na lista agora.</div>
            )}
          </div>
        </div>
      ) : null}
    </aside>
  )
}
