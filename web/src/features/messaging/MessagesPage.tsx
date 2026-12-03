import { Fragment, useEffect, useRef, useState } from 'react'
import type { ChatMessageJson, ConversationRowJson, MessagingStatusJson, ThreadPageJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import {
  useChatThread,
  useConversation,
  useConversations,
  useMessagingActions,
  useMessagingFeed,
  useMessagingStatus,
} from '../../data/resources.ts'
import { cx } from '../../ui/cx.ts'
import {
  Badge,
  Button,
  ComposerShell,
  EmptyState,
  ErrorBox,
  Icon,
  IconButton,
  type IconName,
  Input,
  Loading,
  Spinner,
  Text,
  useToast,
} from '../../ui/index.ts'
import { ForwardDialog } from './ForwardDialog.tsx'
import { Avatar, type MessageActions, MessageItem } from './MessageItem.tsx'
import { dayLabel, startsGroup } from './messaging.ts'
import './messaging.css'

// The chat workspace (P5-T05, parity row 52; cx-env's Slack screen): the conversations on the left, the open one in
// the middle, its thread on the right. The open conversation and thread are in the query (`?c=&t=`), so a phone shows
// one pane at a time and Back walks out of them. Everything goes out as the person whose credential the vault holds.

const hrefWith = (c: string | null, t: string | null = null) => {
  const query = new URLSearchParams()
  if (c) query.set('c', c)
  if (t) query.set('t', t)
  return `#/messages${query.size > 0 ? `?${query}` : ''}`
}

export function MessagesPage({ query }: { query: URLSearchParams }) {
  const status = useMessagingStatus()
  if (status.data === null) return <Pending error={status.error} label="Loading..." />
  if (!status.data.ready) return <NotConfigured status={status.data} />
  return <Workspace conversation={query.get('c') ?? ''} thread={query.get('t') ?? ''} />
}

function NotConfigured({ status }: { status: MessagingStatusJson }) {
  return (
    // The token goes into the vault and is granted on the integration's page; both are clicks, no command.
    <EmptyState
      kind="offline"
      art="chat"
      title="As mensagens ainda não foram configuradas"
      text="Guarde no cofre o token do seu workspace do Slack e libere para a integração: suas conversas aparecem aqui."
      action={{
        label: 'Configurar integração',
        icon: 'plug',
        href: `#/integrations/${encodeURIComponent(status.provider)}`,
      }}
      secondary={{ label: 'Abrir cofre', href: '#/vault' }}
    />
  )
}

const KIND_ICON: Record<ConversationRowJson['kind'], IconName> = {
  channel: 'hash',
  private: 'lock',
  group: 'users',
  dm: 'message-circle',
}

function Workspace({ conversation, thread }: { conversation: string; thread: string }) {
  const list = useConversations(true)
  // The feed fills the sidebar's unread counts on the server; it is also the dock's (P5-T23).
  const feed = useMessagingFeed(true)
  const [filter, setFilter] = useState('')
  const [forwarding, setForwarding] = useState<{ conversation: string; message: ChatMessageJson } | null>(null)
  const actions = useMessagingActions()
  const toast = useToast()
  const failed = (error: unknown) =>
    toast({ text: `${(error as ApiError).code ?? 'Error'}: ${(error as Error).message}`, tone: 'danger' })

  const rows = list.data?.conversations ?? []
  const shown = filter.trim() === '' ? rows : rows.filter((r) => r.label.toLowerCase().includes(filter.toLowerCase()))
  const channels = shown.filter((r) => r.kind === 'channel' || r.kind === 'private')
  const directs = shown.filter((r) => r.kind === 'dm' || r.kind === 'group')
  const current = rows.find((r) => r.id === conversation)
  // On a phone only this pane shows (messaging.css); a thread is always in front when open.
  const front = conversation === '' ? 'side' : thread === '' ? 'conversation' : 'thread'

  const actionsIn = (id: string, inThread: boolean): MessageActions => ({
    react: (message, name, add) => {
      actions.react({ id, message: message.id, name, add }).catch(failed)
    },
    openThread: inThread
      ? undefined
      : (message) => {
          location.hash = hrefWith(id, message.threadId ?? message.id)
        },
    edit: async (message, text) => {
      try {
        await actions.edit({ id, message: message.id, text })
        return true
      } catch (error) {
        failed(error)
        return false
      }
    },
    forward: (message) => setForwarding({ conversation: id, message }),
  })

  return (
    <div className={cx('msg-page', conversation && thread && 'has-thread')}>
      <nav className={cx('msg-side', front === 'side' && 'is-front')} aria-label="Conversations">
        <div className="msg-side__head">
          <div className="msg-side__workspace">{list.data?.me.workspace ?? 'Workspace'}</div>
          {feed.data && feed.data.count > 0 ? (
            <Badge tone="info" title="Unread direct messages and mentions">
              {`${feed.data.count} unread`}
            </Badge>
          ) : null}
        </div>
        <Input
          className="msg-side__filter"
          type="search"
          aria-label="Find a conversation"
          placeholder="Find a conversation"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        <div className="msg-side__lists">
          <Loading data={list.data} error={list.error}>
            <SideGroup title="Channels" rows={channels} selected={conversation} />
            <SideGroup title="Direct messages" rows={directs} selected={conversation} />
            {shown.length === 0 ? <Text muted>No conversation matches.</Text> : null}
          </Loading>
        </div>
      </nav>

      <section
        className={cx('msg-pane msg-pane--conversation', front === 'conversation' && 'is-front')}
        aria-label="Conversation"
      >
        {conversation ? (
          <ConversationPane
            key={conversation}
            id={conversation}
            row={current}
            actions={actionsIn(conversation, false)}
            onFailed={failed}
          />
        ) : (
          <div className="msg-pane__empty">
            <EmptyState
              size="section"
              art="conversation"
              title="Escolha uma conversa"
              text="Canais e conversas diretas estão à esquerda; as não lidas aparecem em negrito."
            />
          </div>
        )}
      </section>

      {conversation && thread ? (
        <section className="msg-pane msg-pane--thread is-front" aria-label="Thread">
          <ThreadPane
            key={`${conversation}/${thread}`}
            id={conversation}
            thread={thread}
            actions={actionsIn(conversation, true)}
            onFailed={failed}
          />
        </section>
      ) : null}

      <ForwardDialog
        message={forwarding?.message ?? null}
        conversations={rows}
        onClose={() => setForwarding(null)}
        onForward={async (target, comment) => {
          if (!forwarding) return false
          try {
            await actions.forward({
              id: forwarding.conversation,
              message: forwarding.message.id,
              target,
              comment: comment || undefined,
            })
            toast({ text: 'Forwarded.', tone: 'ok' })
            return true
          } catch (error) {
            failed(error)
            return false
          }
        }}
      />
    </div>
  )
}

function SideGroup({ title, rows, selected }: { title: string; rows: ConversationRowJson[]; selected: string }) {
  if (rows.length === 0) return null
  return (
    <div className="msg-side__group">
      <div className="msg-side__title">{title}</div>
      <ul>
        {rows.map((row) => (
          <li key={row.id}>
            <a
              href={hrefWith(row.id)}
              className={cx('msg-row', row.id === selected && 'is-selected', row.unread > 0 && 'is-unread')}
              aria-current={row.id === selected ? 'page' : undefined}
            >
              {row.kind === 'dm' ? (
                <Avatar name={row.label} image={row.image} size="sm" />
              ) : (
                <Icon name={KIND_ICON[row.kind]} className="msg-row__icon" />
              )}
              <span className="msg-row__label">{row.label}</span>
              {row.unread > 0 ? <span className="msg-row__count">{row.unread}</span> : null}
            </a>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** The messages of a page, oldest first, with day dividers and same-author groups. */
function MessageList({ messages, actions }: { messages: ChatMessageJson[]; actions: MessageActions }) {
  return messages.map((message, i) => {
    const previous = messages[i - 1]
    const newDay = !previous || new Date(previous.at).toDateString() !== new Date(message.at).toDateString()
    return (
      <Fragment key={message.id}>
        {newDay ? (
          <div className="msg-day">
            <span>{dayLabel(message.at)}</span>
          </div>
        ) : null}
        <MessageItem message={message} grouped={!startsGroup(previous, message)} actions={actions} />
      </Fragment>
    )
  })
}

/** Keeps a scroller at its bottom while the reader is there; leaves it alone once they scroll up. */
function usePinnedBottom(newest: string | undefined) {
  const box = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  // Again whenever the newest message changes: a new one arrived, or the first page did.
  useEffect(() => {
    const el = box.current
    if (newest !== undefined && el && pinned.current) el.scrollTop = el.scrollHeight
  }, [newest])
  const onScroll = () => {
    const el = box.current
    if (el) pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
  }
  const unpin = () => {
    pinned.current = false
  }
  return { box, onScroll, unpin }
}

/** Before the first answer: its error, or a spinner. */
const Pending = ({ error, label }: { error: ApiError | null; label: string }) =>
  error ? <ErrorBox error={error} /> : <Spinner label={label} showLabel />

function Composer({ placeholder, onSend }: { placeholder: string; onSend: (text: string) => Promise<boolean> }) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  return (
    <div className="msg-composer">
      <ComposerShell
        value={text}
        onChange={setText}
        placeholder={placeholder}
        label={placeholder}
        disabled={sending}
        onSend={async () => {
          setSending(true)
          const done = await onSend(text)
          setSending(false)
          if (done) setText('')
        }}
      />
    </div>
  )
}

function ConversationPane({
  id,
  row,
  actions,
  onFailed,
}: {
  id: string
  row: ConversationRowJson | undefined
  actions: MessageActions
  onFailed: (error: unknown) => void
}) {
  const page = useConversation(id)
  const { send, mark } = useMessagingActions()
  const newest = page.messages.at(-1)?.id
  const { box, onScroll, unpin } = usePinnedBottom(newest)
  const marked = useRef<string | null>(null)
  // What is on screen is read: move the read state to the newest message once per new message, while visible.
  useEffect(() => {
    if (!page.data?.unread || !newest || marked.current === newest || document.hidden) return
    marked.current = newest
    mark({ id, message: newest }).catch(() => {
      marked.current = null
    })
  }, [id, newest, page.data?.unread, mark])

  const head = page.data?.conversation
  const label = head?.label ?? row?.label ?? id
  const kind = head?.kind ?? row?.kind ?? 'channel'
  return (
    <>
      <header className="msg-pane__head">
        <a className="msg-back" href={hrefWith(null)} aria-label="Back to conversations">
          <Icon name="arrow-left" />
        </a>
        <Icon name={KIND_ICON[kind]} className="msg-pane__kind" />
        <h2 className="msg-pane__title">{label}</h2>
        {head ? (
          <a
            className="msg-pane__open"
            href={head.url}
            target="_blank"
            rel="noreferrer noopener"
            title="Open in the app"
          >
            <Icon name="external-link" />
          </a>
        ) : null}
      </header>
      <ErrorBox error={page.data ? page.error : null} />
      <div className="msg-scroll" ref={box} onScroll={onScroll}>
        {page.data === null ? (
          <Pending error={page.error} label="Loading messages" />
        ) : (
          <>
            {page.more ? (
              <div className="msg-older">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={page.loadingOlder}
                  onClick={() => {
                    unpin()
                    page.loadOlder().catch(onFailed)
                  }}
                >
                  {page.loadingOlder ? 'Loading…' : 'Older messages'}
                </Button>
              </div>
            ) : null}
            {page.messages.length === 0 ? (
              <Text muted>No messages yet.</Text>
            ) : (
              <MessageList messages={page.messages} actions={actions} />
            )}
          </>
        )}
      </div>
      <Composer
        placeholder={`Message ${label}`}
        onSend={async (text) => {
          try {
            await send({ id, text })
            return true
          } catch (error) {
            onFailed(error)
            return false
          }
        }}
      />
    </>
  )
}

function ThreadPane({
  id,
  thread,
  actions,
  onFailed,
}: {
  id: string
  thread: string
  actions: MessageActions
  onFailed: (error: unknown) => void
}) {
  const page = useChatThread(id, thread)
  const { send } = useMessagingActions()
  const data: ThreadPageJson | null = page.data
  const { box, onScroll } = usePinnedBottom(data?.messages.at(-1)?.id)
  return (
    <>
      <header className="msg-pane__head">
        <a className="msg-back" href={hrefWith(id)} aria-label="Back to the conversation">
          <Icon name="arrow-left" />
        </a>
        <h2 className="msg-pane__title">
          Thread <span className="msg-pane__sub">{data?.conversation.label ?? ''}</span>
        </h2>
        <IconButton
          icon="x"
          label="Close thread"
          size="sm"
          variant="ghost"
          className="msg-pane__close"
          onClick={() => {
            location.hash = hrefWith(id)
          }}
        />
      </header>
      <div className="msg-scroll" ref={box} onScroll={onScroll}>
        {data === null ? (
          <Pending error={page.error} label="Loading thread" />
        ) : (
          <>
            <ErrorBox error={page.error} />
            <MessageList messages={data.messages} actions={actions} />
          </>
        )}
      </div>
      <Composer
        placeholder="Reply…"
        onSend={async (text) => {
          try {
            await send({ id, text, thread })
            return true
          } catch (error) {
            onFailed(error)
            return false
          }
        }}
      />
    </>
  )
}
