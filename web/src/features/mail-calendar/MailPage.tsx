import { useEffect, useRef, useState } from 'react'
import type { MailBoxJson, MailMessageJson, MailThreadJson, MailThreadRowJson } from '../../data/contract.ts'
import type { ApiError } from '../../data/http.ts'
import {
  useMailboxes,
  useMailCalendarActions,
  useMailCalendarStatus,
  useMailThread,
  useMailThreads,
  usePages,
} from '../../data/resources.ts'
import { cx } from '../../ui/cx.ts'
import {
  Badge,
  Button,
  EmptyState,
  ErrorBox,
  Icon,
  IconButton,
  type IconName,
  Input,
  Loading,
  Select,
  Spinner,
  Text,
  Textarea,
  useToast,
} from '../../ui/index.ts'
import { ConsentError, NotConnected } from './Connect.tsx'
import { fullWhen, shortWhen, sizeLabel } from './mailCalendar.ts'
import './mailCalendar.css'

// The Mail screen (P5-T25, parity row 53; cx-env's Gmail screen): the folders and labels on the left, a page of
// conversations in the middle, the open one on the right. The folder, the search and the open conversation are in the
// query (`?box=&q=&t=`), so the dock links straight to a conversation and a phone shows one pane at a time. Mail is
// read as plain text; nothing here deletes mail, and every change is the person's click.

const hrefWith = (box: string, q: string, t: string | null) => {
  const query = new URLSearchParams()
  if (box !== 'inbox') query.set('box', box)
  if (q) query.set('q', q)
  if (t) query.set('t', t)
  return `#/mail${query.size > 0 ? `?${query}` : ''}`
}

const BOX_ICON: Record<string, IconName> = {
  inbox: 'inbox',
  unread: 'mail',
  starred: 'star',
  sent: 'arrow-up',
  all: 'archive',
}

export function MailPage({ query }: { query: URLSearchParams }) {
  const status = useMailCalendarStatus()
  if (status.data === null) {
    return status.error ? <ErrorBox error={status.error} /> : <Spinner label="Loading..." showLabel />
  }
  if (!status.data.ready) return <NotConnected status={status.data} screen="Mail" />
  return (
    <>
      <ConsentError status={status.data} />
      <Mailbox box={query.get('box') ?? 'inbox'} search={query.get('q') ?? ''} thread={query.get('t') ?? ''} />
    </>
  )
}

function Mailbox({ box, search, thread }: { box: string; search: string; thread: string }) {
  const boxes = useMailboxes(true)
  const actions = useMailCalendarActions()
  const toast = useToast()
  const failed = (error: unknown) =>
    toast({ text: `${(error as ApiError).code ?? 'Error'}: ${(error as Error).message}`, tone: 'danger' })
  const front = thread !== '' ? 'thread' : 'list'
  const system = boxes.data?.boxes.filter((b) => b.kind === 'system') ?? []
  const labels = boxes.data?.boxes.filter((b) => b.kind === 'label') ?? []
  const current = boxes.data?.boxes.find((b) => b.id === box)

  return (
    <div className={cx('mail', thread && 'has-thread')}>
      <nav className="mail-side" aria-label="Folders">
        <div className="mail-side__account" title={boxes.data?.account}>
          {boxes.data?.account ?? 'Mailbox'}
        </div>
        <Loading data={boxes.data} error={boxes.error}>
          <BoxList boxes={system} selected={box} search={search} />
          {labels.length > 0 ? (
            <>
              <div className="mail-side__title">Labels</div>
              <BoxList boxes={labels} selected={box} search={search} />
            </>
          ) : null}
        </Loading>
        <div className="mail-side__foot">
          <Button
            size="sm"
            variant="ghost"
            icon="log-out"
            confirm="Disconnect the account?"
            disabled={actions.pending}
            onClick={() => {
              actions.disconnect().catch(failed)
            }}
          >
            Disconnect
          </Button>
        </div>
      </nav>

      <section className={cx('mail-pane mail-pane--list', front === 'list' && 'is-front')} aria-label="Conversations">
        <ThreadList
          key={`${box}/${search}`}
          box={box}
          boxName={current?.name ?? box}
          boxes={boxes.data?.boxes ?? []}
          search={search}
          selected={thread}
        />
      </section>

      {thread ? (
        <section className="mail-pane mail-pane--thread is-front" aria-label="Conversation">
          <ThreadPane key={thread} id={thread} back={hrefWith(box, search, null)} onFailed={failed} />
        </section>
      ) : (
        <section className="mail-pane mail-pane--empty" aria-hidden>
          <EmptyState
            size="section"
            art="conversation"
            title="Escolha uma conversa"
            text="As não lidas estão em negrito na lista ao lado."
          />
        </section>
      )}
    </div>
  )
}

function BoxList({ boxes, selected, search }: { boxes: MailBoxJson[]; selected: string; search: string }) {
  return (
    <ul className="mail-boxes">
      {boxes.map((b) => (
        <li key={b.id}>
          <a
            href={hrefWith(b.id, search, null)}
            className={cx('mail-box', b.id === selected && 'is-selected')}
            aria-current={b.id === selected ? 'page' : undefined}
          >
            <Icon name={BOX_ICON[b.id] ?? 'flag'} className="mail-box__icon" />
            <span className="mail-box__name">{b.name}</span>
          </a>
        </li>
      ))}
    </ul>
  )
}

function ThreadList({
  box,
  boxName,
  boxes,
  search,
  selected,
}: {
  box: string
  boxName: string
  boxes: MailBoxJson[]
  search: string
  selected: string
}) {
  const filters = `${box}|${search}`
  const pages = usePages(filters)
  const query = new URLSearchParams({ box })
  if (search) query.set('q', search)
  if (pages.cursor) query.set('page', pages.cursor)
  const list = useMailThreads(query, true)
  const [typed, setTyped] = useState(search)
  return (
    <>
      <header className="mail-pane__head">
        <h2 className="mail-pane__title">{boxName}</h2>
        {/* On a phone the folders are this picker; a wide screen has them on the left. */}
        <Select
          className="mail-pick"
          size="sm"
          aria-label="Folder"
          value={box}
          options={boxes.map((b) => ({ value: b.id, label: b.name }))}
          onChange={(event) => {
            location.hash = hrefWith(event.target.value, search, null)
          }}
        />
        {list.data && list.data.estimate > 0 ? (
          <Badge tone="neutral" title="The service's estimate">{`~${list.data.estimate}`}</Badge>
        ) : null}
      </header>
      <form
        className="mail-search"
        onSubmit={(event) => {
          event.preventDefault()
          location.hash = hrefWith(box, typed.trim(), null)
        }}
      >
        <Input
          type="search"
          aria-label="Search mail"
          placeholder="Search mail"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
        />
      </form>
      <div className="mail-scroll">
        <Loading data={list.data} error={list.error}>
          {list.data?.threads.length === 0 ? (
            <Text muted>{search ? 'No conversation matches.' : 'No conversations here.'}</Text>
          ) : (
            <ul className="mail-rows">
              {list.data?.threads.map((row) => (
                <ThreadRow key={row.id} row={row} href={hrefWith(box, search, row.id)} selected={row.id === selected} />
              ))}
            </ul>
          )}
          {pages.page > 1 || list.data?.next ? (
            <div className="mail-pager">
              <Button size="sm" variant="ghost" disabled={pages.page === 1} onClick={pages.newer}>
                Newer
              </Button>
              <Text small muted>{`Page ${pages.page}`}</Text>
              <Button
                size="sm"
                variant="ghost"
                disabled={!list.data?.next}
                onClick={() => list.data?.next && pages.older(list.data.next)}
              >
                Older
              </Button>
            </div>
          ) : null}
        </Loading>
      </div>
    </>
  )
}

function ThreadRow({ row, href, selected }: { row: MailThreadRowJson; href: string; selected: boolean }) {
  return (
    <li>
      <a
        href={href}
        className={cx('mail-row', selected && 'is-selected', row.unread && 'is-unread')}
        aria-current={selected ? 'page' : undefined}
      >
        <span className="mail-row__top">
          <span className="mail-row__from">{row.from || '(no sender)'}</span>
          {row.count > 1 ? <span className="mail-row__count">{row.count}</span> : null}
          {row.starred ? <Icon name="star" className="mail-row__star" label="Starred" /> : null}
          <span className="mail-row__when">{shortWhen(row.at)}</span>
        </span>
        <span className="mail-row__subject">{row.subject}</span>
        <span className="mail-row__snippet">{row.snippet}</span>
      </a>
    </li>
  )
}

function ThreadPane({ id, back, onFailed }: { id: string; back: string; onFailed: (error: unknown) => void }) {
  const thread = useMailThread(id)
  const { change, pending } = useMailCalendarActions()
  const marked = useRef(false)
  // Opening a conversation reads it, as the service's own app does: once per opening, and only while it is unread.
  useEffect(() => {
    if (!thread.data?.unread || marked.current || document.hidden) return
    marked.current = true
    change({ id, change: 'read' }).catch(() => {
      marked.current = false
    })
  }, [id, thread.data?.unread, change])

  const data = thread.data
  const act = (what: string) => {
    change({ id, change: what }).catch(onFailed)
  }
  return (
    <>
      <header className="mail-pane__head">
        <a className="mail-back" href={back} aria-label="Back to the list">
          <Icon name="arrow-left" />
        </a>
        <h2 className="mail-pane__title">{data?.subject ?? 'Conversation'}</h2>
        {data ? (
          <span className="mail-tools">
            <IconButton
              icon={data.unread ? 'mail-open' : 'mail'}
              label={data.unread ? 'Mark read' : 'Mark unread'}
              variant="ghost"
              disabled={pending}
              onClick={() => act(data.unread ? 'read' : 'unread')}
            />
            <IconButton
              icon={data.inbox ? 'archive' : 'inbox'}
              label={data.inbox ? 'Archive' : 'Move to inbox'}
              variant="ghost"
              disabled={pending}
              onClick={() => {
                act(data.inbox ? 'archive' : 'inbox')
                if (data.inbox) location.hash = back
              }}
            />
            <IconButton
              icon="star"
              label={data.starred ? 'Unstar' : 'Star'}
              variant={data.starred ? 'primary' : 'ghost'}
              disabled={pending}
              onClick={() => act(data.starred ? 'unstar' : 'star')}
            />
            <a className="mail-open" href={data.url} target="_blank" rel="noreferrer noopener" title="Open in Gmail">
              <Icon name="external-link" />
            </a>
          </span>
        ) : null}
      </header>
      <div className="mail-scroll mail-scroll--thread">
        {data === null ? (
          thread.error ? (
            <ErrorBox error={thread.error} />
          ) : (
            <Spinner label="Loading the conversation" showLabel />
          )
        ) : (
          <>
            <ErrorBox error={thread.error} />
            {data.messages.map((m, i) => (
              <MessageCard key={m.id} message={m} open={i === data.messages.length - 1 || m.unread} />
            ))}
          </>
        )}
      </div>
      {data ? <ReplyBox thread={data} onFailed={onFailed} /> : null}
    </>
  )
}

/** One message; older read ones fold to a line, a click unfolds them. */
function MessageCard({ message, open }: { message: MailMessageJson; open: boolean }) {
  const [shown, setShown] = useState(open)
  return (
    <article className={cx('mail-msg', !shown && 'is-folded')}>
      <button type="button" className="mail-msg__head" onClick={() => setShown(!shown)} aria-expanded={shown}>
        <span className="mail-msg__from">
          {message.from}
          {shown && message.fromEmail !== message.from ? (
            <span className="mail-msg__email">{` <${message.fromEmail}>`}</span>
          ) : null}
        </span>
        <span className="mail-msg__when">{fullWhen(message.at)}</span>
      </button>
      {shown ? (
        <>
          <div className="mail-msg__to">
            {`To ${message.to}`}
            {message.cc ? ` · Cc ${message.cc}` : ''}
          </div>
          <div className="mail-msg__text">{message.text || '(no text)'}</div>
          {message.attachments.length > 0 ? (
            <ul className="mail-msg__files">
              {message.attachments.map((file) => (
                <li key={file.id}>
                  <Icon name="paperclip" /> {file.name} <span className="mail-msg__size">{sizeLabel(file.size)}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : (
        <div className="mail-msg__peek">{message.text.slice(0, 160)}</div>
      )}
    </article>
  )
}

function ReplyBox({ thread, onFailed }: { thread: MailThreadJson; onFailed: (error: unknown) => void }) {
  const { reply, pending } = useMailCalendarActions()
  const toast = useToast()
  const [text, setText] = useState('')
  const send = async (all: boolean) => {
    try {
      await reply({ id: thread.id, text, all })
      setText('')
      toast({ text: 'Reply sent.', tone: 'ok' })
    } catch (error) {
      onFailed(error)
    }
  }
  return (
    <div className="mail-reply">
      <Textarea
        aria-label="Reply"
        placeholder="Write a reply (plain text)"
        rows={3}
        value={text}
        disabled={pending}
        onChange={(event) => setText(event.target.value)}
      />
      <div className="mail-reply__actions">
        <Button
          size="sm"
          variant="ghost"
          icon="reply-all"
          disabled={pending || text.trim() === ''}
          onClick={() => void send(true)}
        >
          Reply all
        </Button>
        <Button
          size="sm"
          variant="primary"
          icon="reply"
          disabled={pending || text.trim() === ''}
          onClick={() => void send(false)}
        >
          Reply
        </Button>
      </div>
    </div>
  )
}
