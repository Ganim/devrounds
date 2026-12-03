import { useEffect, useRef, useState } from 'react'
import type { DockItemJson, DockSourceJson } from '../../data/contract.ts'
import { useNotificationActions, useNotifications } from '../../data/resources.ts'
import { useToast } from '../../ui/index.ts'
import { ago, plural } from '../../ui/v2/format.ts'
import { V2_ICONS } from '../../ui/v2/icons.ts'
import { svgOf } from '../../ui/v2/svg.tsx'
import { callHref, countLabel, itemHref } from './notifications.ts'

// The notification dock at the bottom right (P5-T51), a copy of cx-env page-v2.html @7d69dd2 `v2InboxHtml`: one
// overlapping logo bubble per source with its red count, and the open source's list above them. Only the data differs:
// sources come from control-plane notifications/dock.ts, and an item opens its DevRounds screen (a chat message in
// Messages, a mail thread in Mail) where the panel opened its Slack modal, so Mail, Calendar and Messages stay one
// click away without the old round bubbles.

// The marks the panel draws (`INBOX_CALENDAR_LOGO`, `INT_LOGO.gmail`, `SLACK_MARK`), verbatim. Chat wears Slack's
// mark as on the panel; DevRounds' own sources take the panel glyph closest to them, else its `integrations` fallback.
const CALENDAR_LOGO =
  '<svg viewBox="-6 -14 99.5 100"><path fill="#00832d" d="M49.5 36l8.53 9.75 11.47 7.33 2-17.02-2-16.64-11.69 6.44z"/><path fill="#0066da" d="M0 51.5V66c0 3.315 2.685 6 6 6h14.5l3-10.96-3-9.54-9.95-3z"/><path fill="#e94235" d="M20.5 0L0 20.5l10.55 3 9.95-3 2.95-9.41z"/><path fill="#2684fc" d="M20.5 20.5H0v31h20.5z"/><path fill="#00ac47" d="M82.6 8.68L69.5 19.42v33.66l13.16 10.79c1.97 1.54 4.85.135 4.85-2.37V11c0-2.535-2.945-3.925-4.91-2.32zM49.5 36v15.5h-29V72h43c3.315 0 6-2.685 6-6V53.08z"/><path fill="#ffba00" d="M63.5 0h-43v20.5h29V36l20-16.57V6c0-3.315-2.685-6-6-6z"/></svg>'
const MAIL_LOGO =
  '<svg viewBox="0 0 32 32"><path fill="#4285F4" d="M4 10v14.5A1.5 1.5 0 0 0 5.5 26H9V13.8z"/><path fill="#34A853" d="M23 26h3.5a1.5 1.5 0 0 0 1.5-1.5V10l-5 3.8z"/><path fill="#EA4335" d="M9 13.8 16 19l7-5.2V8l-7 5.2L9 8z"/><path fill="#FBBC04" d="M23 8v5.8l5-3.8V8.6c0-1.6-1.9-2.6-3.2-1.6z"/><path fill="#C5221F" d="M4 10l5 3.8V8L7.2 6.9C5.9 6 4 7 4 8.6z"/></svg>'
const SLACK_MARK =
  '<svg viewBox="0 0 122.8 122.8" class="brand"><path fill="#E01E5A" d="M25.8 77.6c0 7.1-5.8 12.9-12.9 12.9S0 84.7 0 77.6s5.8-12.9 12.9-12.9h12.9zm6.5 0c0-7.1 5.8-12.9 12.9-12.9s12.9 5.8 12.9 12.9v32.3c0 7.1-5.8 12.9-12.9 12.9s-12.9-5.8-12.9-12.9z"/><path fill="#36C5F0" d="M45.2 25.8c-7.1 0-12.9-5.8-12.9-12.9S38.1 0 45.2 0s12.9 5.8 12.9 12.9v12.9zm0 6.5c7.1 0 12.9 5.8 12.9 12.9s-5.8 12.9-12.9 12.9H12.9C5.8 58.1 0 52.3 0 45.2s5.8-12.9 12.9-12.9z"/><path fill="#2EB67D" d="M97 45.2c0-7.1 5.8-12.9 12.9-12.9s12.9 5.8 12.9 12.9-5.8 12.9-12.9 12.9H97zm-6.5 0c0 7.1-5.8 12.9-12.9 12.9s-12.9-5.8-12.9-12.9V12.9C64.7 5.8 70.5 0 77.6 0s12.9 5.8 12.9 12.9z"/><path fill="#ECB22E" d="M77.6 97c7.1 0 12.9 5.8 12.9 12.9s-5.8 12.9-12.9 12.9-12.9-5.8-12.9-12.9V97zm0-6.5c-7.1 0-12.9-5.8-12.9-12.9s5.8-12.9 12.9-12.9h32.3c7.1 0 12.9 5.8 12.9 12.9s-5.8 12.9-12.9 12.9z"/></svg>'
const LOGOS: Record<string, string> = {
  calendar: CALENDAR_LOGO,
  mail: MAIL_LOGO,
  messages: SLACK_MARK,
  'flow-runs': V2_ICONS.flow,
  questions: V2_ICONS.terminal,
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
