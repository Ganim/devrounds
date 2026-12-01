import { type KeyboardEvent, useState } from 'react'
import type { ChatMessageJson } from '../../data/contract.ts'
import { cx } from '../../ui/cx.ts'
import { Button, IconButton, Popover, Textarea } from '../../ui/index.ts'
import { clockOf, emojiOf, initialsOf, keyed, QUICK_REACTIONS, textParts } from './messaging.ts'

export type MessageActions = {
  react: (message: ChatMessageJson, name: string, add: boolean) => void
  // Absent inside a thread view: a reply there is the composer under it.
  openThread?: (message: ChatMessageJson) => void
  edit: (message: ChatMessageJson, text: string) => Promise<boolean>
  forward: (message: ChatMessageJson) => void
}

/** A person's picture, or their initials on a tinted tile when the service has none. */
export function Avatar({ name, image, size = 'md' }: { name: string; image: string | null; size?: 'sm' | 'md' }) {
  return image ? (
    <img
      className={cx('msg-avatar', `msg-avatar--${size}`)}
      src={image}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
    />
  ) : (
    <span className={cx('msg-avatar', `msg-avatar--${size}`, 'msg-avatar--initials')} aria-hidden="true">
      {initialsOf(name)}
    </span>
  )
}

function MessageText({ message }: { message: ChatMessageJson }) {
  return (
    <div className="msg-text">
      {textParts(message.text, message.mentions).map((part) =>
        part.kind === 'link' ? (
          <a key={part.at} href={part.href} target="_blank" rel="noreferrer noopener">
            {part.text}
          </a>
        ) : part.kind === 'mention' ? (
          <span key={part.at} className={cx('msg-mention', part.me && 'is-me')}>
            {part.text}
          </span>
        ) : (
          <span key={part.at}>{part.text}</span>
        ),
      )}
      {message.edited ? <span className="msg-edited"> (edited)</span> : null}
    </div>
  )
}

/**
 * One message, Slack's way: picture, name and time at the start of a group, the text, files, reactions and the reply
 * count under it; the actions (react, reply in thread, edit your own, forward) on hover, or behind "…" on touch.
 */
export function MessageItem({
  message,
  grouped,
  actions,
}: {
  message: ChatMessageJson
  grouped: boolean
  actions: MessageActions
}) {
  const [picking, setPicking] = useState(false)
  const [toolsOpen, setToolsOpen] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const save = async () => {
    if (draft === null || draft.trim() === '' || saving) return
    if (draft === message.text) return setDraft(null)
    setSaving(true)
    const done = await actions.edit(message, draft)
    setSaving(false)
    if (done) setDraft(null)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      setDraft(null)
    } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void save()
    }
  }

  return (
    <article className={cx('msg-item', grouped && 'is-grouped', message.mine && 'is-mine')} aria-label={message.author}>
      <div className="msg-item__gutter">
        {grouped ? (
          <time className="msg-item__clock">{clockOf(message.at)}</time>
        ) : (
          <Avatar name={message.author} image={message.image} />
        )}
      </div>
      <div className="msg-item__body">
        {grouped ? null : (
          <header className="msg-item__head">
            <span className="msg-item__author">{message.author}</span>
            <time className="msg-item__time" dateTime={new Date(message.at).toISOString()}>
              {clockOf(message.at)}
            </time>
          </header>
        )}
        {draft === null ? (
          <MessageText message={message} />
        ) : (
          <div className="msg-edit">
            <Textarea
              aria-label="Edit message"
              value={draft}
              rows={2}
              autoFocus
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={onKeyDown}
            />
            <div className="msg-edit__actions">
              <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" disabled={saving || draft.trim() === ''} onClick={() => void save()}>
                Save
              </Button>
            </div>
          </div>
        )}
        {message.files.length > 0 ? (
          <ul className="msg-files">
            {keyed(message.files).map((file) => (
              <li key={file.key}>{file.value}</li>
            ))}
          </ul>
        ) : null}
        {message.reactions.length > 0 ? (
          <div className="msg-reactions">
            {message.reactions.map((r) => (
              <button
                key={r.name}
                type="button"
                className={cx('msg-reaction', r.mine && 'is-mine')}
                aria-pressed={r.mine}
                title={`${r.who.join(', ')} reacted with :${r.name}:`}
                onClick={() => actions.react(message, r.name, !r.mine)}
              >
                <span className="msg-reaction__glyph">{emojiOf(r.name) ?? `:${r.name}:`}</span>
                <span className="msg-reaction__count">{r.count}</span>
              </button>
            ))}
          </div>
        ) : null}
        {actions.openThread && message.replies > 0 ? (
          <button type="button" className="msg-replies" onClick={() => actions.openThread?.(message)}>
            {message.replies === 1 ? '1 reply' : `${message.replies} replies`}
          </button>
        ) : null}
      </div>
      {draft === null ? (
        // Touch has no hover: a "…" on the row opens the same toolbar.
        <IconButton
          icon="ellipsis"
          label="Message actions"
          size="sm"
          variant="ghost"
          className="msg-item__more"
          aria-expanded={toolsOpen}
          onClick={() => setToolsOpen(!toolsOpen)}
        />
      ) : null}
      {draft === null ? (
        <div className={cx('msg-item__tools', (picking || toolsOpen) && 'is-open')}>
          <Popover
            open={picking}
            onClose={() => setPicking(false)}
            placement="bottom-end"
            label="Add a reaction"
            anchor={
              <IconButton
                icon="smile-plus"
                label="Add reaction"
                size="sm"
                variant="ghost"
                onClick={() => setPicking(!picking)}
              />
            }
          >
            <div className="msg-picker">
              {QUICK_REACTIONS.map((name) => {
                const mine = message.reactions.some((r) => r.name === name && r.mine)
                return (
                  <button
                    key={name}
                    type="button"
                    className={cx('msg-picker__item', mine && 'is-mine')}
                    aria-label={`:${name}:`}
                    title={`:${name}:`}
                    onClick={() => {
                      setPicking(false)
                      setToolsOpen(false)
                      actions.react(message, name, !mine)
                    }}
                  >
                    {emojiOf(name)}
                  </button>
                )
              })}
            </div>
          </Popover>
          {actions.openThread ? (
            <IconButton
              icon="message-circle"
              label="Reply in thread"
              size="sm"
              variant="ghost"
              onClick={() => actions.openThread?.(message)}
            />
          ) : null}
          {message.mine ? (
            <IconButton
              icon="pencil"
              label="Edit"
              size="sm"
              variant="ghost"
              onClick={() => {
                setToolsOpen(false)
                setDraft(message.text)
              }}
            />
          ) : null}
          <IconButton
            icon="forward"
            label="Forward"
            size="sm"
            variant="ghost"
            onClick={() => {
              setToolsOpen(false)
              actions.forward(message)
            }}
          />
        </div>
      ) : null}
    </article>
  )
}
