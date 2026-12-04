import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import type { CalendarEventJson, MailThreadJson, MailThreadRowJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import {
  useCalendarEvents,
  useMailboxes,
  useMailCalendarActions,
  useMailCalendarStatus,
  useMailList,
  useMailThread,
} from '../../data/resources.ts'
import { EmptyState, useToast } from '../../ui/index.ts'
import { cssVar } from '../../ui/v2/css-var.ts'
import { htmlOf } from '../../ui/v2/html.tsx'
import { V2Icon } from '../../ui/v2/svg.tsx'
import { NotConnected } from './Connect.tsx'
import './google.css'

// cx-env V2's Google screen (page-v2.html @44fc265 `googleScreen`, `ggTitle`, `ggSideHtml`, `ggMailListHtml`,
// `ggReaderHtml`, `ggComposeOpen`, `ggAgendaHtml`) over DevRounds' mail-calendar engine: the same markup and classes,
// so v2.css draws it as the panel does. E-mail (folders | list | reader) and Agenda (the week). Every change is one
// click (archive, unread, star); reply and forward open the V2 compose dialog. Opening a conversation reads it.

const go = (hash: string) => {
  location.hash = hash
}
const errorText = (err: unknown) => {
  const e = err as ApiError
  return e.code ? `${e.code} ${e.message}` : String(e.message ?? err)
}

const svg = (d: string, fill = 'none') =>
  `<svg class="gg-ic" viewBox="0 0 24 24" fill="${fill}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`
const STAR = '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"/>'
const INBOX = '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5h13L22 12v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-6z"/>'
/** cx-env `GG_IC`: the screen's own glyphs (`.gg-ic`), drawn from the same paths. */
const IC = {
  mail: svg('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>'),
  agenda: svg('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>'),
  video: svg('<rect x="2" y="6" width="14" height="12" rx="2"/><path d="m16 10 6-3v10l-6-3"/>'),
  inbox: svg(INBOX),
  unread: svg(
    '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/><circle cx="19" cy="6" r="3" fill="currentColor"/>',
  ),
  star: svg(STAR),
  starOn: svg(STAR, 'currentColor'),
  primary: svg('<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>'),
  sent: svg('<path d="M22 2 11 13"/><path d="m22 2-7 20-4-9-9-4z"/>'),
  all: svg('<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>'),
  archive: svg(
    '<rect x="2" y="4" width="20" height="5" rx="1"/><path d="M4 9v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9M10 13h4"/>',
  ),
  toInbox: svg(`${INBOX}<path d="M12 2v7m-3-3 3 3 3-3"/>`),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>'),
  refresh: svg('<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>'),
  ext: svg('<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'),
  clip: svg('<path d="m21 11-8.5 8.5a5 5 0 0 1-7-7L14 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 7"/>'),
  people: svg(
    '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14a6.5 6.5 0 0 1 3.5 6"/>',
  ),
  pin: svg('<path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>'),
  left: svg('<path d="m15 18-6-6 6-6"/>'),
  reply: svg('<path d="M9 17 4 12l5-5"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/>'),
  right: svg('<path d="m9 18 6-6-6-6"/>'),
}
const ic = (markup: string) => htmlOf(markup)

const TABS = [
  ['mail', 'E-mail', IC.mail],
  ['agenda', 'Agenda', IC.agenda],
] as const
// "Principal" is Gmail's category tab: empty on accounts with the tabs off, so the screen opens on the inbox.
const BOXES = [
  ['inbox', 'Caixa de entrada', IC.inbox],
  ['unread', 'Não lidas', IC.unread],
  ['starred', 'Com estrela', IC.star],
  ['primary', 'Principal', IC.primary],
  ['sent', 'Enviados', IC.sent],
  ['all', 'Todos os e-mails', IC.all],
] as const

const time = (ms: number) => new Date(ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
const host = (u: string) => {
  try {
    return new URL(u).host
  } catch {
    return u
  }
}
/** An https link only: a crafted event location never becomes a script URL. */
const safe = (u: string | null | undefined) => {
  try {
    return u && new URL(u).protocol === 'https:' ? u : undefined
  } catch {
    return undefined
  }
}
/** The room of an event: its video call, else a link typed as the location. */
const roomOf = (e: CalendarEventJson) =>
  e.meetUrl ?? (/^https:\/\/\S+$/.test((e.location ?? '').trim()) ? (e.location ?? '').trim() : null)
function when(ms: number) {
  const d = new Date(ms)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) return time(ms)
  if (now.getTime() - d.getTime() < 6 * 86_400_000) return d.toLocaleDateString('pt-BR', { weekday: 'short' })
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' })
}
/** Day label for list separators: Hoje, Ontem, the weekday within a week, else the date. */
function dayLabel(ms: number) {
  const d = new Date(ms)
  const today = new Date()
  const days = Math.round(
    (new Date(today.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000,
  )
  if (days === 0) return 'Hoje'
  if (days === 1) return 'Ontem'
  if (days > 1 && days < 7) return d.toLocaleDateString('pt-BR', { weekday: 'long' })
  return d.toLocaleDateString('pt-BR', {
    day: 'numeric',
    month: 'long',
    ...(d.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
  })
}
function weekRange(week: number) {
  const today = new Date()
  const monday = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - ((today.getDay() + 6) % 7) + week * 7,
  )
  return {
    from: monday.getTime(),
    to: new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 7).getTime(),
  }
}
/** A Google URL opened on the connected account (`authuser`), not on whichever account the browser has first. */
const accountUrl = (url: string, email: string | null) =>
  email ? `${url}${url.includes('?') ? '&' : '?'}authuser=${encodeURIComponent(email)}` : url

/** Initials on a hue taken from the name, so a sender keeps its color across rows and messages (cx-env `ggAvatar`). */
function Avatar({ name, small }: { name: string; small?: boolean }) {
  let h = 0
  for (const ch of String(name ?? '')) h = (h * 31 + (ch.codePointAt(0) ?? 0)) % 360
  const words = String(name ?? '')
    .replace(/[<@].*$/, '')
    .replace(/[._-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  const ini =
    words
      .slice(0, 2)
      .map((w) => w.charAt(0).toUpperCase())
      .join('') || '?'
  return (
    <span className={`gg-av${small ? ' sm' : ''}`} ref={cssVar('--h', String(h))} aria-hidden="true">
      {ini}
    </span>
  )
}

function Empty({ icon, title, text }: { icon: string; title: string; text?: string }) {
  return (
    <div className="gg-empty">
      <span className="gg-emptyic">{ic(icon)}</span>
      <b>{title}</b>
      {text ? <span>{text}</span> : null}
    </div>
  )
}

const ErrNote = ({ error }: { error: ApiError | null }) =>
  error ? <div className="gg-note bad">{errorText(error)}</div> : null

/** The account the screen reads, for the title and the `authuser` of Google's own pages. */
function useAccount() {
  const status = useMailCalendarStatus()
  const boxes = useMailboxes(status.data?.ready === true)
  return { status, email: boxes.data?.account ?? status.data?.account ?? null }
}

/** The title row: Google, the account, the E-mail | Agenda switch and Nova reunião (cx-env `ggTitle`). */
export function V2GoogleTitle({ tab }: { tab: string }) {
  const { email } = useAccount()
  const current = tab === 'agenda' ? 'agenda' : 'mail'
  return (
    <>
      <h1>Google</h1>
      {email ? <span className="count">{email}</span> : null}
      <nav className="gg-seg" aria-label="Google">
        {TABS.map(([id, label, icon]) => (
          <button
            key={id}
            type="button"
            className={current === id ? 'on' : ''}
            aria-pressed={current === id}
            onClick={() => go(`#google/${id}`)}
          >
            {ic(icon)}
            <span>{label}</span>
          </button>
        ))}
      </nav>
      <a
        className="gg-new"
        href={accountUrl('https://meet.google.com/new', email)}
        target="_blank"
        rel="noreferrer"
        title="Abre uma sala nova do Google Meet e entra nela"
      >
        {ic(IC.video)}
        <span>Nova reunião</span>
      </a>
    </>
  )
}

export function V2Google({ tab, box, thread }: { tab: string; box: string; thread: string }) {
  const { status, email } = useAccount()
  const [search, setSearch] = useState('')
  const [week, setWeek] = useState(0)
  if (status.data && !status.data.ready) {
    return <NotConnected status={status.data} screen={tab === 'agenda' ? 'Calendar' : 'Mail'} />
  }
  const ready = status.data?.ready === true
  if (tab === 'agenda') {
    return (
      <div className="slk-app gg-app wide">
        <Agenda week={week} setWeek={setWeek} email={email} ready={ready} />
      </div>
    )
  }
  const folder = box || 'inbox'
  return (
    <div className="slk-app gg-app mail">
      <Folders box={folder} ready={ready} />
      <MailList
        box={folder}
        thread={thread}
        search={search}
        ready={ready}
        onSearch={(q) => {
          setSearch(q)
          if (thread) go(`#google/mail/${folder}`)
        }}
      />
      <Reader box={folder} id={thread} />
    </div>
  )
}

const listQuery = (box: string, search: string) => new URLSearchParams(search ? { box, q: search } : { box })

/** The e-mail folders; the inbox shows how many of its loaded conversations are unread. */
function Folders({ box, ready }: { box: string; ready: boolean }) {
  const inbox = useMailList(listQuery('inbox', ''), ready)
  const unread = inbox.threads.filter((t) => t.unread).length
  return (
    <aside className="slk-side gg-side glass">
      <div className="slk-groups scroll">
        {BOXES.map(([id, label, icon]) => (
          <button
            key={id}
            type="button"
            className={`slk-row${box === id ? ' on' : ''}`}
            onClick={() => go(`#google/mail/${id}`)}
          >
            {ic(icon)}
            <span className="slk-name">{label}</span>
            {id === 'inbox' && unread ? <span className="gg-cnt">{unread}</span> : null}
          </button>
        ))}
        <div className="gg-sidenote">
          Nada é apagado daqui: arquivar tira da entrada e a mensagem continua em Todos os e-mails.
        </div>
      </div>
    </aside>
  )
}

/** Rows with a day separator before each new day (the list comes newest first). */
function grouped<T>(items: T[], at: (item: T) => number, row: (item: T) => ReactNode): ReactNode[] {
  let last = ''
  return items.flatMap((item) => {
    const label = dayLabel(at(item))
    const sep =
      label === last
        ? []
        : [
            <div className="gg-sep" key={`sep-${label}`}>
              {label}
            </div>,
          ]
    last = label
    return [...sep, row(item)]
  })
}

function MailList(props: {
  box: string
  thread: string
  search: string
  ready: boolean
  onSearch: (q: string) => void
}) {
  const list = useMailList(listQuery(props.box, props.search), props.ready)
  const [draft, setDraft] = useState(props.search)
  const label = BOXES.find(([id]) => id === props.box)?.[1] ?? 'E-mail'
  const row = (t: MailThreadRowJson) => (
    <button
      key={t.id}
      type="button"
      className={`gg-mrow${t.unread ? ' unread' : ''}${t.id === props.thread ? ' on' : ''}`}
      onClick={() => go(`#google/mail/${props.box}/${t.id}`)}
    >
      <Avatar name={t.from} />
      <div className="gg-mbody">
        <div className="gg-mtop">
          <span className="gg-from">
            {t.from || '(sem remetente)'}
            {t.count > 1 ? <span className="gg-n">{t.count}</span> : null}
          </span>
          {t.starred ? (
            <span className="gg-star" title="Com estrela">
              {ic(IC.starOn)}
            </span>
          ) : null}
          <span className="gg-when">{when(t.at)}</span>
        </div>
        <div className="gg-subj">{t.subject || '(sem assunto)'}</div>
        <div className="gg-snip">{t.snippet}</div>
      </div>
    </button>
  )
  const rows = grouped(list.threads, (t) => t.at, row)
  const empty = list.data ? (
    <Empty
      icon={IC.inbox}
      title={props.search ? 'Nada encontrado' : 'Tudo em dia'}
      text={props.search ? `Nenhum e-mail em ${label} com “${props.search}”.` : `${label} está vazia.`}
    />
  ) : list.error ? null : (
    <Empty icon={IC.mail} title="Lendo o Gmail…" />
  )
  return (
    <section className="gg-list glass">
      <header className="slk-head">
        <form
          className="gg-find"
          onSubmit={(e: FormEvent) => {
            e.preventDefault()
            props.onSearch(draft.trim())
          }}
        >
          {ic(IC.search)}
          <input
            type="search"
            className="dlg-input"
            name="q"
            placeholder={`Buscar em ${label.toLowerCase()}`}
            value={draft}
            aria-label="Buscar no Gmail"
            title="Aceita a sintaxe do Gmail: from:, has:attachment, older_than:7d…"
            onChange={(e) => setDraft(e.target.value)}
          />
        </form>
        <button
          type="button"
          className="gg-ibtn"
          title="Consultar o Gmail agora"
          aria-label="Atualizar"
          onClick={list.refresh}
        >
          {ic(IC.refresh)}
        </button>
      </header>
      <ErrNote error={list.error} />
      <div className="gg-scroll scroll">
        {rows.length ? rows : empty}
        {list.next ? (
          <button
            type="button"
            className="btn sm gg-more"
            disabled={list.loadingMore}
            onClick={() => void list.loadMore()}
          >
            Carregar mais
          </button>
        ) : null}
      </div>
    </section>
  )
}

type Compose = { kind: 'reply' | 'forward'; thread: MailThreadJson }

function Reader({ box, id }: { box: string; id: string }) {
  const t = useMailThread(id)
  const actions = useMailCalendarActions()
  const toast = useToast()
  const [compose, setCompose] = useState<Compose | null>(null)
  const [busy, setBusy] = useState(false)
  // Opening a conversation reads it, like Gmail; "Não lida" sends it back to the list so it is not re-marked at once.
  const marked = useRef(new Set<string>())
  const data = t.data
  const change = actions.change
  useEffect(() => {
    if (!data || marked.current.has(data.id) || !data.messages.some((m) => m.unread)) return
    marked.current.add(data.id)
    change({ id: data.id, change: 'read' }).catch((err: unknown) => {
      marked.current.delete(data.id)
      toast({ text: `Marcar como lida: ${errorText(err)}`, tone: 'danger' })
    })
  }, [data, change, toast])
  if (!id) {
    return (
      <section className="gg-read glass">
        <EmptyState
          size="section"
          art="mail"
          title="Nenhum e-mail aberto"
          text="Escolha um e-mail na lista para ler e responder."
        />
      </section>
    )
  }
  if (!data) {
    return (
      <section className="gg-read glass">
        {t.error ? <ErrNote error={t.error} /> : <Empty icon={IC.mail} title="Abrindo…" />}
      </section>
    )
  }
  const run = async (what: 'archive' | 'inbox' | 'unread' | 'star' | 'unstar') => {
    setBusy(true)
    try {
      await actions.change({ id: data.id, change: what })
      if (what === 'archive' || what === 'unread') {
        marked.current.delete(data.id)
        toast({ text: what === 'archive' ? 'Arquivado.' : 'Marcado como não lido.', tone: 'ok' })
        go(`#google/mail/${box}`)
      }
    } catch (err) {
      toast({ text: `Gmail: ${errorText(err)}`, tone: 'danger' })
    } finally {
      setBusy(false)
    }
  }
  const act = (what: 'archive' | 'inbox' | 'unread' | 'star' | 'unstar', icon: string, title: string, cls = '') => (
    <button
      type="button"
      className={`gg-ibtn${cls}`}
      title={title}
      aria-label={title}
      disabled={busy}
      onClick={() => void run(what)}
    >
      {ic(icon)}
    </button>
  )
  return (
    <section className="gg-read glass">
      <header className="gg-rhead">
        <h2 className="gg-rtitle" title={data.subject}>
          {data.subject || '(sem assunto)'}
        </h2>
        <div className="gg-rbar">
          <button type="button" className="gg-rbtn" onClick={() => setCompose({ kind: 'reply', thread: data })}>
            {ic(IC.reply)}Responder
          </button>
          <button type="button" className="gg-rbtn" onClick={() => setCompose({ kind: 'forward', thread: data })}>
            <V2Icon name="forward" />
            Encaminhar
          </button>
          <span className="gg-rsep" />
          {data.inbox
            ? act('archive', IC.archive, 'Arquivar (sai da entrada, continua em Todos os e-mails)')
            : act('inbox', IC.toInbox, 'Mover para a caixa de entrada')}
          {act('unread', IC.unread, 'Marcar como não lida e voltar à lista')}
          {data.starred
            ? act('unstar', IC.starOn, 'Tirar a estrela', ' star-on')
            : act('star', IC.star, 'Marcar com estrela')}
          <a
            className="gg-ibtn"
            href={safe(data.url)}
            target="_blank"
            rel="noreferrer"
            title="Abrir no Gmail"
            aria-label="Abrir no Gmail"
          >
            {ic(IC.ext)}
          </a>
        </div>
      </header>
      <div className="gg-scroll scroll gg-msgs">
        {data.messages.map((m) => (
          <article className="gg-msg" key={m.id}>
            <header className="gg-mhead">
              <Avatar name={m.from || m.fromEmail} small />
              <div className="gg-mwho" title={`para ${m.to}${m.cc ? ` · cc ${m.cc}` : ''}`}>
                <b>{m.from || m.fromEmail}</b>
                {m.from && m.from !== m.fromEmail ? (
                  <>
                    {' '}
                    <span className="dim">{m.fromEmail}</span>
                  </>
                ) : null}
                <span className="dim gg-to">
                  {' '}
                  · para {m.to}
                  {m.cc ? ` · cc ${m.cc}` : ''}
                </span>
              </div>
              <time title={new Date(m.at).toLocaleString('pt-BR', { dateStyle: 'full', timeStyle: 'short' })}>
                {`${dayLabel(m.at)}, ${time(m.at)}`}
              </time>
            </header>
            <div className="gg-text">{m.text}</div>
            {m.attachments.length ? (
              <div className="gg-att">
                {m.attachments.map((a) => (
                  <span key={a.id}>
                    {ic(IC.clip)}
                    {a.name}
                  </span>
                ))}
              </div>
            ) : null}
          </article>
        ))}
      </div>
      {compose ? <ComposeDialog compose={compose} onClose={() => setCompose(null)} /> : null}
    </section>
  )
}

/** Reply and forward as the V2 modal, so the reader keeps the whole pane for the mail (cx-env `ggComposeOpen`). */
function ComposeDialog({ compose, onClose }: { compose: Compose; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const actions = useMailCalendarActions()
  const toast = useToast()
  const [text, setText] = useState('')
  const [to, setTo] = useState('')
  const [all, setAll] = useState(false)
  const [sending, setSending] = useState(false)
  useEffect(() => {
    const dlg = ref.current
    dlg?.showModal()
    dlg?.querySelector<HTMLElement>(compose.kind === 'reply' ? 'textarea' : 'input[name=to]')?.focus()
  }, [compose.kind])
  const t = compose.thread
  const last = t.messages.at(-1)
  const subject = t.subject || '(sem assunto)'
  const who = last?.from || last?.fromEmail || ''
  const reply = compose.kind === 'reply'
  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    if (sending || (reply ? text.trim() === '' : to.trim() === '')) return
    setSending(true)
    try {
      if (reply) await actions.reply({ id: t.id, text, all })
      else await actions.forward({ id: t.id, to: to.trim(), text })
      toast({ text: reply ? 'Resposta enviada.' : 'E-mail encaminhado.', tone: 'ok' })
      onClose()
    } catch (err) {
      toast({ text: `${reply ? 'Responder' : 'Encaminhar'}: ${errorText(err)}`, tone: 'danger' })
    } finally {
      setSending(false)
    }
  }
  const hint = reply
    ? 'Ctrl+Enter envia, em texto simples'
    : last?.attachments.length
      ? 'Os anexos não vão junto: para encaminhar com anexo, use o Gmail'
      : 'Ctrl+Enter envia'
  return (
    <dialog
      ref={ref}
      className="dlg"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.stopPropagation()
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault()
          void submit()
        }
      }}
    >
      <form method="dialog" className="dlg-form gg-cform" onSubmit={submit}>
        <div className="dlg-head">
          <div className="gg-dlg-title">
            <h3>{reply ? 'Responder' : 'Encaminhar'}</h3>
            <div className="sub2">{reply ? `${subject} · para ${who}` : `${subject} · mensagem de ${who}`}</div>
          </div>
          <button type="button" className="iconbtn" title="Fechar" onClick={onClose}>
            <V2Icon name="close" />
          </button>
        </div>
        {reply ? null : (
          <>
            <label className="dlg-label" htmlFor="gg-fwd-to">
              Para
            </label>
            <input
              id="gg-fwd-to"
              className="dlg-input"
              name="to"
              type="text"
              autoComplete="email"
              placeholder="nome@empresa.com, outra@empresa.com"
              required
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </>
        )}
        <textarea
          className="dlg-input"
          name="text"
          rows={reply ? 10 : 6}
          placeholder={reply ? 'Escreva a resposta…' : 'Mensagem (opcional)'}
          aria-label={reply ? 'Resposta' : 'Mensagem'}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="gg-cfoot">
          {reply ? (
            <label className="dim gg-all">
              <input type="checkbox" name="all" checked={all} onChange={(e) => setAll(e.target.checked)} /> Responder a
              todos
            </label>
          ) : null}
          <span className="dim gg-hint">{hint}</span>
          <button type="button" className="btn" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn primary" type="submit" disabled={sending}>
            <V2Icon name="send" />
            Enviar
          </button>
        </div>
      </form>
    </dialog>
  )
}

function Agenda(props: { week: number; setWeek: (week: number) => void; email: string | null; ready: boolean }) {
  const { from, to } = weekRange(props.week)
  const c = useCalendarEvents(from, to, props.ready)
  const first = new Date(from)
  const last = new Date(first.getFullYear(), first.getMonth(), first.getDate() + 6)
  const sameMonth = first.getMonth() === last.getMonth()
  const range = `${first.getDate()}${sameMonth ? '' : ` de ${first.toLocaleDateString('pt-BR', { month: 'short' }).replace('.', '')}`} – ${last.toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric' })}`
  const bar = (
    <header className="slk-head gg-calbar">
      <button
        type="button"
        className="gg-ibtn"
        title="Semana anterior"
        aria-label="Semana anterior"
        onClick={() => props.setWeek(props.week - 1)}
      >
        {ic(IC.left)}
      </button>
      <button
        type="button"
        className="gg-ibtn"
        title="Próxima semana"
        aria-label="Próxima semana"
        onClick={() => props.setWeek(props.week + 1)}
      >
        {ic(IC.right)}
      </button>
      <button type="button" className="gg-today" onClick={() => props.setWeek(0)}>
        Hoje
      </button>
      <span className="gg-range">{range}</span>
      <a
        className="gg-ext gg-sched"
        href={accountUrl('https://calendar.google.com/calendar/r/eventedit', props.email)}
        target="_blank"
        rel="noreferrer"
        title="Abre o editor de evento do Google Agenda (o link do Meet entra pelo próprio Agenda)"
      >
        {ic(IC.agenda)}Agendar reunião
      </a>
      <button
        type="button"
        className="gg-ibtn"
        title="Consultar a agenda agora"
        aria-label="Atualizar"
        onClick={c.refresh}
      >
        {ic(IC.refresh)}
      </button>
    </header>
  )
  if (!c.data) {
    return (
      <section className="gg-wide glass">
        {bar}
        {c.error ? <ErrNote error={c.error} /> : <Empty icon={IC.agenda} title="Lendo a agenda…" />}
      </section>
    )
  }
  const events = c.data.events
  const now = Date.now()
  const todayKey = new Date().toDateString()
  const all = Array.from({ length: 7 }, (_, i) => new Date(first.getFullYear(), first.getMonth(), first.getDate() + i))
  const dayEvents = (d: Date) => {
    const start = d.getTime()
    const end = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()
    return events
      .filter((e) => e.start < end && e.end > start)
      .sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start - b.start)
  }
  // Saturday and Sunday only take a column when they have something (or are today): five wide columns read better.
  const days = all.filter((d, i) => i < 5 || dayEvents(d).length > 0 || d.toDateString() === todayKey)
  return (
    <section className="gg-wide glass">
      {bar}
      <div className="gg-week scroll" key={from} ref={cssVar('--days', String(days.length))}>
        {days.map((d) => (
          <section className={`gg-day${d.toDateString() === todayKey ? ' today' : ''}`} key={d.getTime()}>
            <header className="gg-dayh">
              <span className="gg-dow">{d.toLocaleDateString('pt-BR', { weekday: 'short' }).replace('.', '')}</span>
              <span className="gg-dnum">{d.getDate()}</span>
            </header>
            {dayEvents(d).length ? (
              dayEvents(d).map((e) => <Event key={e.id} e={e} now={now} />)
            ) : (
              <div className="gg-free">Livre</div>
            )}
          </section>
        ))}
      </div>
    </section>
  )
}

function Event({ e, now }: { e: CalendarEventJson; now: number }) {
  const room = roomOf(e)
  const live = !e.allDay && e.start <= now && e.end > now
  const past = e.end <= now
  const soon = !past && e.start - now < 15 * 60_000
  const answer = past ? null : e.response === 'needsAction' ? (
    <span className="gg-badge warn">Sem resposta</span>
  ) : e.response === 'tentative' ? (
    <span className="gg-badge">Talvez</span>
  ) : null
  const where = e.meetUrl ? 'Google Meet' : room ? host(room) : e.location
  const people = e.attendees > 1 ? `${e.attendees} pessoas` : ''
  const desc = e.description ? String(e.description).slice(0, 600) : undefined
  return (
    <article className={`gg-ev${live ? ' live' : ''}${past ? ' past' : ''}${e.allDay ? ' allday' : ''}`} title={desc}>
      <div className="gg-evtime">
        {e.allDay ? 'Dia inteiro' : `${time(e.start)} – ${time(e.end)}`}
        {live ? <span className="gg-live">agora</span> : null}
        {e.htmlLink ? (
          <a
            href={safe(e.htmlLink)}
            target="_blank"
            rel="noreferrer"
            title="Abrir no Google Agenda"
            aria-label="Abrir no Google Agenda"
          >
            {ic(IC.ext)}
          </a>
        ) : null}
      </div>
      <div className="gg-evtitle">{e.title || '(sem título)'}</div>
      {where ? (
        <div className="gg-evmeta">
          {ic(e.meetUrl || room ? IC.video : IC.pin)}
          <span>{where}</span>
        </div>
      ) : null}
      {people ? (
        <div className="gg-evmeta">
          {ic(IC.people)}
          <span title={e.organizer ? `organizado por ${e.organizer}` : ''}>{people}</span>
        </div>
      ) : null}
      <div className="gg-evacts">
        {answer}
        {room && !past ? (
          <a className={`gg-join${live || soon ? '' : ' ghost'}`} href={safe(room)} target="_blank" rel="noreferrer">
            {ic(IC.video)}Entrar
          </a>
        ) : null}
      </div>
    </article>
  )
}
