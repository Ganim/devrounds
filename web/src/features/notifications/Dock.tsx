import { useState } from 'react'
import type { DockItemJson, DockSourceJson } from '../../data/contract.ts'
import { useNotificationActions, useNotifications } from '../../data/resources.ts'
import { Button, Icon, IconButton, Popover, Text, Time, useToast } from '../../ui/index.ts'
import { callHref, countLabel, iconOf, itemHref } from './notifications.ts'
import './notifications.css'

// The notification dock (P5-T23, parity row 9; cx-env page-v2.html v2InboxHtml): floating bubbles at the bottom right,
// one per source with something for the member (control-plane notifications/dock.ts), each with its count. A bubble
// opens its items: open one (which reads it), mark it read, join the call it invites to, or read them all. Above the
// phone's bottom bar, beside the main column on a wide screen.
export function Dock() {
  const dock = useNotifications()
  const [open, setOpen] = useState<string | null>(null)
  const sources = dock.data?.sources ?? []
  if (sources.length === 0) return null
  return (
    <aside className="dock" aria-label="Notifications">
      {sources.map((source) => (
        <Popover
          key={source.id}
          open={open === source.id}
          onClose={() => setOpen(null)}
          placement="top-end"
          label={source.label}
          className="dock-panel"
          anchor={
            <button
              type="button"
              className={`dock-bubble${source.error ? ' dock-bubble--error' : ''}`}
              aria-expanded={open === source.id}
              aria-label={`${source.label}: ${source.error ? 'error' : `${source.count} unread`}`}
              title={source.label}
              onClick={() => setOpen(open === source.id ? null : source.id)}
            >
              <Icon name={iconOf(source.id)} />
              <span className="dock-count">{source.error ? '!' : countLabel(source.count)}</span>
            </button>
          }
        >
          <SourcePanel source={source} onClose={() => setOpen(null)} />
        </Popover>
      ))}
    </aside>
  )
}

function SourcePanel({ source, onClose }: { source: DockSourceJson; onClose: () => void }) {
  const actions = useNotificationActions()
  const toast = useToast()
  const failed = (err: { code?: string; message: string }) =>
    toast({ text: `${err.code ?? ''} ${err.message}`.trim(), tone: 'danger' })
  const read = (item: DockItemJson) => actions.read({ source: source.id, item: item.id }).catch(failed)
  return (
    <div className="dock-source">
      <header className="dock-head">
        <strong>{source.label}</strong>
        {source.items.length > 0 ? (
          <Button
            size="sm"
            variant="ghost"
            icon="check-check"
            disabled={actions.pending}
            onClick={() => {
              actions.readAll({ source: source.id }).then(onClose, failed)
            }}
          >
            Read all
          </Button>
        ) : null}
      </header>
      {source.error ? (
        <Text small muted>
          {source.error}
        </Text>
      ) : null}
      <ul className="dock-items">
        {source.items.map((item) => {
          const call = callHref(item)
          return (
            <li key={item.id} className="dock-item">
              <a
                className="dock-open"
                href={itemHref(source.id, item)}
                onClick={() => {
                  void read(item)
                  onClose()
                }}
              >
                <span className="dock-title">
                  {item.author ? <strong>{item.author} </strong> : null}
                  {item.title}
                </span>
                <span className="dock-meta">
                  {item.subtitle ? `${item.subtitle} · ` : ''}
                  <Time at={item.at} />
                  {item.more > 0 ? ` · +${item.more} more` : ''}
                </span>
              </a>
              <span className="dock-actions">
                {call ? (
                  <a className="dock-call" href={call} target="_blank" rel="noreferrer" title="Join the call">
                    <Icon name={source.id === 'calendar' ? 'video' : 'phone'} /> Join
                  </a>
                ) : null}
                <IconButton
                  icon="check"
                  label="Mark read"
                  size="sm"
                  variant="ghost"
                  disabled={actions.pending}
                  onClick={() => void read(item)}
                />
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
