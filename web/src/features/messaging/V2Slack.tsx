import { type FormEvent, type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ChatMessageJson, ConversationRowJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import {
  useChatThread,
  useConversation,
  useConversations,
  useMessagingActions,
  useMessagingStatus,
} from '../../data/resources.ts'
import { EmptyState, useToast } from '../../ui/index.ts'
import { plural } from '../../ui/v2/format.ts'
import { htmlOf } from '../../ui/v2/html.tsx'
import { V2Icon } from '../../ui/v2/svg.tsx'
import { SLACK_EMOJI, SLACK_QUICK } from './slack-emoji.ts'
import { clock, emojiText, fold, initials, slackText, slackWhen } from './slack-text.ts'
import './slack.css'

// cx-env V2's Slack screen (page-v2.html @7d69dd2 `slackScreen`, `slkSidebarHtml`, `slkPaneHtml`, `slackListHtml`,
// `slkToolsHtml`, `slkComposerHtml`, the menu, picker and forward dialog) over DevRounds' messaging engine: the same
// markup and classes, so v2.css draws it as the panel does. Sidebar | conversation | the thread beside it; every
// action is one click (react, open the thread, forward, edit, mark unread); Enter sends as the person.

const go = (hash: string) => {
  location.hash = hash
}
const errorText = (err: unknown) => {
  const e = err as ApiError
  return e.code ? `${e.code} ${e.message}` : String(e.message ?? err)
}
const isChannel = (row: { kind: string }) => row.kind === 'channel' || row.kind === 'private'
// The engine names a channel `#name` and the self-DM "(you)"; the V2 sidebar shows the bare name and "(você)".
/** Keys for a message's files: a name, numbered from its second time (two files may share a name). */
const fileKeys = (files: string[]) => {
  const seen = new Map<string, number>()
  return files.map((f) => {
    const n = (seen.get(f) ?? 0) + 1
    seen.set(f, n)
    return [n === 1 ? f : `${f}#${n}`, f] as const
  })
}

const rowLabel = (row: ConversationRowJson) =>
  isChannel(row) ? row.label.replace(/^#/, '') : row.label.replace(/ \(you\)$/, ' (você)')
const kindLabel = (kind: string) =>
  kind === 'dm' ? 'Mensagem direta' : kind === 'group' ? 'Mensagem em grupo' : 'Canal'

const HASH_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18"/></svg>'
const LOCK_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>'
const PICKER_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="12" r="8"/><path d="M8 14s1.2 1.6 3 1.6 3-1.6 3-1.6M8.5 9.5h.01M13.5 9.5h.01M19 2v5M16.5 4.5h5"/></svg>'
const THREAD_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z"/></svg>'
const FORWARD_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 5 6 6-6 6"/><path d="M21 11H10a6 6 0 0 0-6 6v2"/></svg>'
const MENU_ICON =
  '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>'

/** The message a menu, the picker or the forward dialog acts on. */
type Ref = {
  channel: string
  id: string
  mine: boolean
  thread: string | null
  text: string
  author: string
  files: string[]
}
type Pop = { kind: 'menu' | 'picker'; ref: Ref; top: number; left: number }

/** The title row: Slack and the workspace's name (cx-env `slkTitle`). */
export function V2SlackTitle() {
  const status = useMessagingStatus()
  const list = useConversations(status.data?.ready === true)
  const team = list.data?.me.workspace
  return (
    <>
      <h1>Slack</h1>
      {team ? <span className="count">{team}</span> : null}
    </>
  )
}

export function V2Slack({ channel, thread }: { channel: string | null; thread: string | null }) {
  const status = useMessagingStatus()
  if (status.data && !status.data.ready) {
    return (
      <EmptyState
        kind="offline"
        art="chat"
        title="As mensagens ainda não foram configuradas"
        text="Guarde no cofre o token do seu workspace do Slack e libere para a integração: suas conversas aparecem aqui."
        action={{
          label: 'Configurar integração',
          icon: 'plug',
          href: `#/integrations/${encodeURIComponent(status.data.provider)}`,
        }}
        secondary={{ label: 'Abrir cofre', href: '#/vault' }}
      />
    )
  }
  return <SlackApp channel={channel} thread={thread} ready={status.data?.ready === true} />
}

function SlackApp({ channel, thread, ready }: { channel: string | null; thread: string | null; ready: boolean }) {
  const list = useConversations(ready)
  const actions = useMessagingActions()
  const toast = useToast()
  const [pop, setPop] = useState<Pop | null>(null)
  const [forward, setForward] = useState<Ref | null>(null)
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  // Channels marked unread here: not marked read again until the person leaves them (cx-env `slkHoldUnread`).
  const hold = useRef(new Set<string>())
  const [lastChannel, setLastChannel] = useState(channel)
  if (channel !== lastChannel) {
    hold.current.clear()
    setEditing(null)
    setLastChannel(channel)
  }
  useEffect(() => {
    if (!pop) return
    const close = (e: PointerEvent) => {
      if (!(e.target as Element).closest('.slk-pop, [data-slk-act="menu"], [data-slk-act="picker"]')) setPop(null)
    }
    const esc = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setPop(null)
    }
    addEventListener('pointerdown', close)
    addEventListener('keydown', esc)
    return () => {
      removeEventListener('pointerdown', close)
      removeEventListener('keydown', esc)
    }
  }, [pop])

  const act = async <T,>(run: () => Promise<T>, ok?: string) => {
    try {
      const out = await run()
      if (ok) toast({ text: ok, tone: 'ok' })
      return out
    } catch (err) {
      toast({ text: errorText(err), tone: 'danger' })
      return null
    }
  }
  const tools: Tools = {
    editing,
    popFor: pop?.ref.id ?? null,
    react: (ref, name, add) => void act(() => actions.react({ id: ref.channel, message: ref.id, name, add })),
    openPop: (kind, ref, button) => {
      if (pop && pop.ref.id === ref.id && pop.kind === kind) {
        setPop(null)
        return
      }
      // The popover's own size is known once drawn; cx-env places it under the button, flipped up near the bottom.
      const r = button.getBoundingClientRect()
      const w = kind === 'picker' ? 320 : 220
      const h = kind === 'picker' ? 260 : 170
      const top = r.bottom + 6 + h > innerHeight - 8 ? Math.max(8, r.top - h - 6) : r.bottom + 6
      setPop({ kind, ref, top, left: Math.min(innerWidth - w - 8, Math.max(8, r.right - w)) })
    },
    thread: (ref) => go(`#slack/${ref.channel}/${ref.id}`),
    forward: (ref) => setForward(ref),
    edit: (id, text) => setEditing(text === null ? null : { id, text }),
    save: async (ref, text) => {
      if (text.trim() === '' || text === ref.text) {
        setEditing(null)
        return
      }
      if ((await act(() => actions.edit({ id: ref.channel, message: ref.id, text }))) !== null) setEditing(null)
    },
    send: (conversation, text, inThread) =>
      act(() => actions.send({ id: conversation, text, ...(inThread ? { thread: inThread } : {}) })).then(
        (out) => out !== null,
      ),
    mark: (conversation, message) => {
      if (!hold.current.has(conversation)) void actions.mark({ id: conversation, message }).catch(() => {})
    },
  }

  const menuAct = async (what: 'edit' | 'unread' | 'copy-text', ref: Ref, previous: string | null) => {
    setPop(null)
    if (what === 'edit') setEditing({ id: ref.id, text: ref.text })
    if (what === 'copy-text') {
      try {
        await navigator.clipboard.writeText(ref.text)
        toast({ text: 'Mensagem copiada.', tone: 'ok' })
      } catch {
        toast({ text: 'O navegador não deixou copiar.', tone: 'danger' })
      }
    }
    if (what === 'unread') {
      // Unread from this message: the read mark goes back to the message before it.
      if (previous === null) {
        toast({ text: 'Não há mensagem anterior para marcar como lida.', tone: 'danger' })
        return
      }
      if (
        (await act(
          () => actions.mark({ id: ref.channel, message: previous }),
          'Marcada como não lida a partir desta mensagem.',
        )) !== null
      )
        hold.current.add(ref.channel)
    }
  }

  const head = useConversation(channel ?? '')
  const d = channel ? head.data : null
  const label = d?.conversation.label
  return (
    <div className={`slk-app${channel && thread ? ' has-thread' : ''}`}>
      <Sidebar rows={list.data?.conversations ?? null} error={list.error} channel={channel} />
      {channel === null ? (
        <section className="slk-main glass">
          <EmptyState
            size="section"
            art="conversation"
            title="Nenhuma conversa aberta"
            text="Escolha um canal ou uma pessoa à esquerda."
          />
        </section>
      ) : (
        <section className="slk-main glass">
          <header className="slk-head">
            <div className="slk-title">
              <b>{label ?? '…'}</b>
              {d ? <span className="dim">{kindLabel(d.conversation.kind)}</span> : null}
            </div>
            {d ? (
              <a className="slk-open" href={d.conversation.url} target="_blank" rel="noreferrer">
                Abrir no Slack
              </a>
            ) : null}
          </header>
          <MainPane channel={channel} conv={head} tools={tools} />
        </section>
      )}
      {channel && thread ? (
        <section className="slk-thread glass" key={thread}>
          <header className="slk-head">
            <div className="slk-title">
              <b>Thread</b>
              <span className="dim">{label ?? ''}</span>
            </div>
            <button
              type="button"
              className="iconbtn"
              title="Fechar a thread"
              aria-label="Fechar a thread"
              onClick={() => go(`#slack/${channel}`)}
            >
              <V2Icon name="close" />
            </button>
          </header>
          <ThreadPane channel={channel} thread={thread} tools={tools} />
        </section>
      ) : null}
      {pop
        ? createPortal(
            <PopOver
              pop={pop}
              onPick={(name) => {
                setPop(null)
                tools.react(pop.ref, name, true)
              }}
              onMenu={(what) => {
                const all = head.messages
                const at = all.findIndex((m) => m.id === pop.ref.id)
                void menuAct(what, pop.ref, at > 0 ? all[at - 1].id : null)
              }}
            />,
            document.body,
          )
        : null}
      {forward ? (
        <ForwardDialog
          from={forward}
          rows={list.data?.conversations ?? []}
          onClose={() => setForward(null)}
          onSend={async (target, comment) => {
            const out = await act(
              () =>
                actions.forward({ id: forward.channel, message: forward.id, target, ...(comment ? { comment } : {}) }),
              'Mensagem encaminhada.',
            )
            if (out !== null) setForward(null)
          }}
        />
      ) : null}
    </div>
  )
}

type Tools = {
  editing: { id: string; text: string } | null
  popFor: string | null
  react: (ref: Ref, name: string, add: boolean) => void
  openPop: (kind: 'menu' | 'picker', ref: Ref, button: HTMLElement) => void
  thread: (ref: Ref) => void
  forward: (ref: Ref) => void
  edit: (id: string, text: string | null) => void
  save: (ref: Ref, text: string) => Promise<void>
  send: (conversation: string, text: string, thread: string | null) => Promise<boolean>
  mark: (conversation: string, message: string) => void
}

function Sidebar({
  rows,
  error,
  channel,
}: {
  rows: ConversationRowJson[] | null
  error: ApiError | null
  channel: string | null
}) {
  const [filter, setFilter] = useState('')
  if (rows === null) {
    return (
      <aside className="slk-side glass">
        <div className="slk-note">{error ? errorText(error) : 'Lendo seus canais…'}</div>
      </aside>
    )
  }
  const q = fold(filter)
  const pass = (row: ConversationRowJson) => q === '' || fold(rowLabel(row)).includes(q)
  // Unread first inside each section, like Slack's "unreads on top"; channels by name, as the V2 lists them.
  const order = (list: ConversationRowJson[]) => [
    ...list.filter((x) => x.unread > 0),
    ...list.filter((x) => x.unread === 0),
  ]
  const channels = order(
    rows.filter((r) => isChannel(r) && pass(r)).sort((a, b) => rowLabel(a).localeCompare(rowLabel(b))),
  )
  const directs = order(rows.filter((r) => !isChannel(r) && pass(r)))
  return (
    <aside className="slk-side glass">
      <div className="slk-search">
        <input
          type="search"
          className="dlg-input"
          placeholder="Buscar canal ou pessoa"
          value={filter}
          aria-label="Buscar canal ou pessoa"
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>
      <div className="slk-groups scroll">
        <div className="slk-sec">Canais</div>
        {channels.length ? (
          channels.map((row) => <Row key={row.id} row={row} on={row.id === channel} />)
        ) : (
          <div className="slk-note">Nenhum canal.</div>
        )}
        <div className="slk-sec">Mensagens diretas</div>
        {directs.length ? (
          directs.map((row) => <Row key={row.id} row={row} on={row.id === channel} />)
        ) : (
          <div className="slk-note">Ninguém.</div>
        )}
      </div>
    </aside>
  )
}

function RowIcon({ row }: { row: ConversationRowJson }) {
  if (row.kind === 'channel') return <span className="slk-ic">{htmlOf(HASH_ICON)}</span>
  if (row.kind === 'private') return <span className="slk-ic">{htmlOf(LOCK_ICON)}</span>
  if (row.image) return <img className="slk-mini" src={row.image} alt="" loading="lazy" referrerPolicy="no-referrer" />
  return (
    <span className="slk-mini">
      {row.kind === 'group' ? String(row.label.split(',').length) : initials(rowLabel(row))}
    </span>
  )
}

function Row({ row, on }: { row: ConversationRowJson; on: boolean }) {
  const label = rowLabel(row)
  return (
    <button
      type="button"
      className={`slk-row${on ? ' on' : ''}${row.unread > 0 ? ' unread' : ''}`}
      title={label}
      onClick={() => go(`#slack/${row.id}`)}
    >
      <RowIcon row={row} />
      <span className="slk-name">{label}</span>
      {row.unread > 0 ? <span className="slk-dot" /> : null}
    </button>
  )
}

type Conv = ReturnType<typeof useConversation>

function MainPane({ channel, conv, tools }: { channel: string; conv: Conv; tools: Tools }) {
  const d = conv.data
  const newest = conv.messages.at(-1)?.id
  const mark = useRef(tools.mark)
  mark.current = tools.mark
  // Something past the read mark on screen: the service's read state follows, as the Slack app does on view.
  useEffect(() => {
    if (d?.unread && newest) mark.current(channel, newest)
  }, [d?.unread, newest, channel])
  if (!d) {
    return <div className="slk-note">{conv.error ? errorText(conv.error) : 'Lendo a conversa…'}</div>
  }
  return (
    <Pane
      channel={channel}
      thread={null}
      messages={conv.messages}
      more={conv.more}
      loadingOlder={conv.loadingOlder}
      onOlder={() => void conv.loadOlder()}
      tools={tools}
      placeholder={`Mensagem para ${d.conversation.label}`}
    />
  )
}

function ThreadPane({ channel, thread, tools }: { channel: string; thread: string; tools: Tools }) {
  const t = useChatThread(channel, thread)
  if (!t.data) return <div className="slk-note">{t.error ? errorText(t.error) : 'Lendo a thread…'}</div>
  return (
    <Pane
      channel={channel}
      thread={thread}
      messages={t.data.messages}
      more={false}
      loadingOlder={false}
      onOlder={() => {}}
      tools={tools}
      placeholder="Responder na thread…"
    />
  )
}

const AWAY_PX = 240

function Pane(props: {
  channel: string
  thread: string | null
  messages: ChatMessageJson[]
  more: boolean
  loadingOlder: boolean
  onOlder: () => void
  tools: Tools
  placeholder: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const last = useRef<{ height: number; top: number; bottom: boolean } | null>(null)
  const [away, setAway] = useState(false)
  // A conversation opens on its newest message; reading at the bottom follows new ones down; older messages prepended
  // keep the same message under the eye (cx-env `slkRestoreScroll`). Runs on each new message list, read from the DOM;
  // an empty list records nothing, so the first messages to arrive still open at the bottom.
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || props.messages.length === 0) return
    const was = last.current
    if (was === null || was.bottom) el.scrollTop = el.scrollHeight
    else if (el.scrollHeight !== was.height && was.top < 80) el.scrollTop = was.top + (el.scrollHeight - was.height)
    last.current = {
      height: el.scrollHeight,
      top: el.scrollTop,
      bottom: el.scrollHeight - el.scrollTop - el.clientHeight < 48,
    }
  }, [props.messages])
  const onScroll = () => {
    const el = ref.current
    if (!el) return
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    last.current = { height: el.scrollHeight, top: el.scrollTop, bottom: gap < 48 }
    setAway(gap > AWAY_PX)
  }
  return (
    <>
      <div className="slk-msgs scroll" data-slk-pane={props.thread ?? 'main'} ref={ref} onScroll={onScroll}>
        <div className="slk-jump-wrap">
          <button
            type="button"
            className="slk-jump"
            hidden={!away}
            onClick={() => ref.current?.scrollTo({ top: ref.current.scrollHeight, behavior: 'smooth' })}
          >
            ↓ Ir para as mensagens mais recentes
          </button>
        </div>
        {props.more ? (
          <button type="button" className="slk-more" onClick={props.onOlder}>
            {props.loadingOlder ? 'Carregando…' : 'Carregar mensagens anteriores'}
          </button>
        ) : null}
        <div className="slk-list">
          <MessageList channel={props.channel} thread={props.thread} messages={props.messages} tools={props.tools} />
        </div>
      </div>
      <Composer
        key={`${props.channel}|${props.thread ?? ''}`}
        placeholder={props.placeholder}
        onSend={(text) => props.tools.send(props.channel, text, props.thread)}
      />
    </>
  )
}

function MessageList({
  channel,
  thread,
  messages,
  tools,
}: {
  channel: string
  thread: string | null
  messages: ChatMessageJson[]
  tools: Tools
}) {
  if (!messages.length) return <div className="slk-loading">Sem mensagens para mostrar.</div>
  // Like Slack: a message right after the same person's (within 5 min) drops the photo and the name line.
  return (
    <>
      {messages.map((m, i) => {
        const prev = messages[i - 1]
        const cont = prev !== undefined && prev.author === m.author && m.at - prev.at < 5 * 60_000
        return <Message key={m.id} m={m} cont={cont} channel={channel} thread={thread} tools={tools} />
      })}
    </>
  )
}

function Message({
  m,
  cont,
  channel,
  thread,
  tools,
}: {
  m: ChatMessageJson
  cont: boolean
  channel: string
  thread: string | null
  tools: Tools
}) {
  const editing = tools.editing?.id === m.id
  const ref: Ref = { channel, id: m.id, mine: m.mine, thread, text: m.text, author: m.author, files: m.files }
  const text = useMemo(() => htmlOf(slackText(m.text, m.mentions)), [m.text, m.mentions])
  // The task keys are buttons inside the parsed text: one native listener on the text opens the one clicked.
  const textRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = textRef.current
    if (!el) return
    const open = (e: Event) => {
      const tag = (e.target as Element).closest<HTMLElement>('[data-slk-issue]')
      if (tag) go(`#tarefas/${tag.dataset.slkIssue}`)
    }
    el.addEventListener('click', open)
    return () => el.removeEventListener('click', open)
  })
  return (
    <div
      className={`slk-msg${cont ? ' cont' : ''}${editing ? ' editing' : ''}${tools.popFor === m.id ? ' popped' : ''}`}
    >
      {cont ? (
        <time className="slk-av slk-t" title={slackWhen(m.at)}>
          {clock(m.at)}
        </time>
      ) : m.image ? (
        <img className="slk-av" src={m.image} alt="" loading="lazy" referrerPolicy="no-referrer" />
      ) : (
        <span className="slk-av">{initials(m.author)}</span>
      )}
      <div>
        {cont ? null : (
          <div className="slk-who">
            <b>{m.mine ? `${m.author} (você)` : m.author}</b>
            <time>{slackWhen(m.at)}</time>
          </div>
        )}
        {editing && tools.editing ? (
          <Editor message={ref} initial={tools.editing.text} tools={tools} />
        ) : m.text ? (
          <div className="slk-text" ref={textRef}>
            {text}
            {m.edited ? (
              <>
                {' '}
                <span className="slk-edited">(editado)</span>
              </>
            ) : null}
          </div>
        ) : null}
        <Reactions m={m} msgRef={ref} tools={tools} />
        {m.files.length || m.replies ? (
          <div className="slk-meta">
            {fileKeys(m.files).map(([key, f]) => (
              <span key={key}>📎 {f}</span>
            ))}
            {m.replies ? (
              <button type="button" className="slk-th" onClick={() => tools.thread(ref)}>
                {plural(m.replies, 'resposta', 'respostas')} na thread
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {editing ? null : <ToolBar msgRef={ref} tools={tools} />}
    </div>
  )
}

function Reactions({ m, msgRef, tools }: { m: ChatMessageJson; msgRef: Ref; tools: Tools }) {
  if (!m.reactions.length) return null
  return (
    <div className="slk-reacts">
      {m.reactions.map((r) => {
        const who = r.who.length
          ? `${r.who.slice(0, 8).join(', ')}${r.who.length > 8 ? ` e mais ${r.who.length - 8}` : ''} reagiu com :${r.name}:`
          : `:${r.name}:`
        return (
          <button
            key={r.name}
            type="button"
            className={`slk-react${r.mine ? ' mine' : ''}`}
            title={who}
            onClick={() => tools.react(msgRef, r.name, !r.mine)}
          >
            <span>{emojiText(r.name)}</span>
            <b>{r.count}</b>
          </button>
        )
      })}
      <button
        type="button"
        className="slk-react add"
        data-slk-act="picker"
        title="Adicionar reação"
        aria-label="Adicionar reação"
        onClick={(e) => tools.openPop('picker', msgRef, e.currentTarget)}
      >
        +
      </button>
    </div>
  )
}

function ToolBar({ msgRef, tools }: { msgRef: Ref; tools: Tools }) {
  const b = (label: string, icon: string, onClick: (button: HTMLElement) => void, act?: string) => (
    <button type="button" data-slk-act={act} title={label} aria-label={label} onClick={(e) => onClick(e.currentTarget)}>
      {htmlOf(icon)}
    </button>
  )
  return (
    <div className="slk-tools">
      {SLACK_QUICK.map((n) => (
        <button
          key={n}
          type="button"
          title={`Reagir com :${n}:`}
          aria-label={`Reagir com :${n}:`}
          onClick={() => tools.react(msgRef, n, true)}
        >
          {SLACK_EMOJI[n]}
        </button>
      ))}
      {b('Adicionar reação', PICKER_ICON, (el) => tools.openPop('picker', msgRef, el), 'picker')}
      {msgRef.thread ? null : b('Responder na thread', THREAD_ICON, () => tools.thread(msgRef))}
      {b('Encaminhar', FORWARD_ICON, () => tools.forward(msgRef))}
      {b('Mais ações', MENU_ICON, (el) => tools.openPop('menu', msgRef, el), 'menu')}
    </div>
  )
}

function Editor({ message, initial, tools }: { message: Ref; initial: string; tools: Tools }) {
  const [text, setText] = useState(initial)
  const [busy, setBusy] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const el = box.current
    if (!el) return
    el.focus({ preventScroll: true })
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])
  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    setBusy(true)
    await tools.save(message, text)
    setBusy(false)
  }
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      tools.edit(message.id, null)
    } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      void submit()
    }
  }
  return (
    <form className="slk-edit" onSubmit={submit}>
      <textarea
        ref={box}
        className="dlg-input"
        name="text"
        rows={Math.min(10, Math.max(2, text.split('\n').length))}
        aria-label="Editar mensagem"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKey}
      />
      <div className="slk-compose-bar">
        <span className="dim">Enter salva · Esc cancela</span>
        <button type="button" className="btn sm" onClick={() => tools.edit(message.id, null)}>
          Cancelar
        </button>
        <button className="btn primary sm" type="submit" disabled={busy}>
          Salvar
        </button>
      </div>
    </form>
  )
}

function Composer({ placeholder, onSend }: { placeholder: string; onSend: (text: string) => Promise<boolean> }) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    if (text.trim() === '' || sending) return
    setSending(true)
    if (await onSend(text)) setText('')
    setSending(false)
  }
  return (
    <form className="slk-compose" onSubmit={submit}>
      <textarea
        className="dlg-input"
        name="text"
        rows={2}
        placeholder={placeholder}
        aria-label={placeholder}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            void submit()
          }
        }}
      />
      <div className="slk-compose-bar">
        <span className="dim slk-hint">Enter envia · Shift+Enter quebra linha · sai como você</span>
        <button className="btn primary sm" type="submit" disabled={sending}>
          {sending ? 'Enviando…' : 'Enviar'}
        </button>
      </div>
    </form>
  )
}

function PopOver({
  pop,
  onPick,
  onMenu,
}: {
  pop: Pop
  onPick: (name: string) => void
  onMenu: (what: 'edit' | 'unread' | 'copy-text') => void
}) {
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    el.style.top = `${pop.top}px`
    el.style.left = `${pop.left}px`
    el.querySelector('input')?.focus()
  }, [pop])
  const item = (what: 'edit' | 'unread' | 'copy-text', label: string) => (
    <button type="button" className="slk-pop-item" onClick={() => onMenu(what)}>
      {label}
    </button>
  )
  return (
    <div className="slk-pop" ref={box}>
      {pop.kind === 'menu' ? (
        <div className="slk-menu" role="menu">
          {pop.ref.mine ? item('edit', 'Editar mensagem') : null}
          {item('unread', 'Marcar como não lida')}
          <hr />
          {item('copy-text', 'Copiar mensagem')}
        </div>
      ) : (
        <Picker onPick={onPick} />
      )}
    </div>
  )
}

const PICKER_NAMES = (() => {
  const seen = new Set<string>()
  return Object.entries(SLACK_EMOJI)
    .filter(([, g]) => !seen.has(g) && Boolean(seen.add(g)))
    .map(([n]) => n)
})()

function Picker({ onPick }: { onPick: (name: string) => void }) {
  const [query, setQuery] = useState('')
  const q = fold(query).replace(/^:|:$/g, '')
  const names = PICKER_NAMES.filter((n) => q === '' || n.includes(q))
  return (
    <div className="slk-picker">
      <input
        type="search"
        className="dlg-input"
        placeholder="Buscar emoji (ex.: fogo, fire)"
        aria-label="Buscar emoji"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="slk-grid scroll">
        {names.length ? (
          names.map((n) => (
            <button key={n} type="button" title={`:${n}:`} onClick={() => onPick(n)}>
              {SLACK_EMOJI[n]}
            </button>
          ))
        ) : (
          <div className="slk-note">Nenhum emoji com esse nome.</div>
        )}
      </div>
    </div>
  )
}

function ForwardDialog(props: {
  from: Ref
  rows: ConversationRowJson[]
  onClose: () => void
  onSend: (target: string, comment: string) => Promise<void>
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [filter, setFilter] = useState('')
  const [target, setTarget] = useState<string | null>(null)
  const [comment, setComment] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    ref.current?.showModal()
  }, [])
  const preview = `${props.from.author}: ${props.from.text || props.from.files.join(', ') || 'mensagem'}`
  const q = fold(filter)
  const rows = [...props.rows.filter((r) => !isChannel(r)), ...props.rows.filter(isChannel)]
  return (
    <dialog
      ref={ref}
      className="dlg slk-wide"
      onClose={props.onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onClose()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.stopPropagation()
      }}
    >
      <form
        method="dialog"
        className="dlg-form slkfwd"
        onSubmit={async (e) => {
          e.preventDefault()
          if (!target) {
            setError('Escolha para onde encaminhar.')
            return
          }
          setBusy(true)
          await props.onSend(target, comment)
          setBusy(false)
        }}
      >
        <div className="dlg-head">
          <span className="int-logo">
            <V2Icon name="slack" />
          </span>
          <div className="slk-dlg-title">
            <h3>Encaminhar mensagem</h3>
            <div className="sub2 slk-fwd-prev">{preview.slice(0, 160)}</div>
          </div>
          <button type="button" className="iconbtn" title="Fechar" aria-label="Fechar" onClick={props.onClose}>
            <V2Icon name="close" />
          </button>
        </div>
        <div className="slk-fwd-body">
          <input
            type="search"
            className="dlg-input"
            placeholder="Buscar canal ou pessoa"
            aria-label="Buscar canal ou pessoa"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <div className="slk-fwd-list scroll">
            {rows.map((row) => (
              <label key={row.id} className="slk-row" hidden={q !== '' && !fold(rowLabel(row)).includes(q)}>
                <input
                  type="radio"
                  name="target"
                  value={row.id}
                  checked={target === row.id}
                  onChange={() => setTarget(row.id)}
                />
                <RowIcon row={row} />
                <span className="slk-name">{rowLabel(row)}</span>
              </label>
            ))}
          </div>
          <textarea
            className="dlg-input"
            name="comment"
            rows={2}
            placeholder="Comentário (opcional)"
            aria-label="Comentário"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
          />
        </div>
        <div className="id-err" hidden={error === null}>
          {error}
        </div>
        <div className="dlg-actions">
          <span className="dim slk-hint slk-fwd-hint">Vai como link da mensagem, que o Slack mostra como citação</span>
          <button type="button" className="btn" onClick={props.onClose}>
            Cancelar
          </button>
          <button className="btn primary" type="submit" disabled={busy}>
            Encaminhar
          </button>
        </div>
      </form>
    </dialog>
  )
}
