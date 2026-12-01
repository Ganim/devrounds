import type { CalendarEventJson } from '../../data/contract.ts'
import { useCalendarEvents, useMailCalendarStatus } from '../../data/resources.ts'
import { cx } from '../../ui/cx.ts'
import {
  Button,
  Dialog,
  ErrorBox,
  Icon,
  IconButton,
  KeyValues,
  Loading,
  Spinner,
  Text,
  useNow,
} from '../../ui/index.ts'
import { ConsentError, NotConnected } from './Connect.tsx'
import {
  dayKeyOf,
  dayTitle,
  fullWhen,
  httpsHref,
  shiftWeeks,
  timeRange,
  weekDays,
  weekOf,
  weekTitle,
} from './mailCalendar.ts'
import './mailCalendar.css'

// The Calendar screen (P5-T25, parity row 53): the person's main calendar a week at a time, Monday first, each day's
// events in order with the join link of their video room. Read only. The week shown and the open event are in the
// query (`?at=<epoch ms>&e=<id>`), so the dock opens an event straight from its bubble.

const hrefWith = (at: number | null, event: string | null = null) => {
  const query = new URLSearchParams()
  if (at !== null) query.set('at', String(at))
  if (event) query.set('e', event)
  return `#/calendar${query.size > 0 ? `?${query}` : ''}`
}

export function CalendarPage({ query }: { query: URLSearchParams }) {
  const status = useMailCalendarStatus()
  if (status.data === null) {
    return status.error ? <ErrorBox error={status.error} /> : <Spinner label="Loading..." showLabel />
  }
  if (!status.data.ready) return <NotConnected status={status.data} screen="Calendar" />
  const at = Number(query.get('at'))
  return (
    <>
      <ConsentError status={status.data} />
      <Week at={Number.isFinite(at) && at > 0 ? at : null} open={query.get('e') ?? ''} />
    </>
  )
}

function Week({ at, open }: { at: number | null; open: string }) {
  const now = useNow()
  const { from, to } = weekOf(at ?? now)
  const range = useCalendarEvents(from, to, true)
  const days = weekDays(from, range.data?.events ?? [])
  const today = dayKeyOf(now)
  const selected = range.data?.events.find((e) => e.id === open) ?? null
  const shownAt = at ?? from
  return (
    <div className="cal">
      <header className="cal-head">
        <h2 className="cal-head__title">{weekTitle(from)}</h2>
        <span className="cal-head__nav">
          <IconButton
            icon="chevron-left"
            label="Previous week"
            variant="ghost"
            onClick={() => {
              location.hash = hrefWith(shiftWeeks(shownAt, -1))
            }}
          />
          <Button size="sm" variant="ghost" onClick={() => (location.hash = hrefWith(null))}>
            This week
          </Button>
          <IconButton
            icon="chevron-right"
            label="Next week"
            variant="ghost"
            onClick={() => {
              location.hash = hrefWith(shiftWeeks(shownAt, 1))
            }}
          />
        </span>
      </header>
      <Loading data={range.data} error={range.error}>
        <ol className="cal-days">
          {days.map((day) => (
            <li key={day.key} className={cx('cal-day', day.key === today && 'is-today', day.key < today && 'is-past')}>
              <h3 className="cal-day__title">{dayTitle(day.at, now)}</h3>
              {day.events.length === 0 ? (
                <Text small muted>
                  Nothing scheduled.
                </Text>
              ) : (
                <ul className="cal-events">
                  {day.events.map((event) => (
                    <EventRow key={`${day.key}/${event.id}`} event={event} href={hrefWith(at, event.id)} now={now} />
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ol>
      </Loading>
      <EventDialog event={selected} onClose={() => (location.hash = hrefWith(at))} />
    </div>
  )
}

function EventRow({ event, href, now }: { event: CalendarEventJson; href: string; now: number }) {
  const join = httpsHref(event.meetUrl)
  const live = !event.allDay && event.start <= now && event.end > now
  const past = event.end <= now
  return (
    <li
      className={cx('cal-event', live && 'is-live', past && 'is-past', event.response === 'needsAction' && 'is-open')}
    >
      <a className="cal-event__open" href={href}>
        <span className="cal-event__time">{timeRange(event)}</span>
        <span className="cal-event__title">{event.title}</span>
        {event.location || event.organizer ? (
          <span className="cal-event__meta">{[event.location, event.organizer].filter(Boolean).join(' · ')}</span>
        ) : null}
      </a>
      {join && !past ? (
        <a className="cal-join" href={join} target="_blank" rel="noreferrer noopener" title="Join the call">
          <Icon name="video" /> Join
        </a>
      ) : null}
    </li>
  )
}

const RESPONSE: Record<string, string> = {
  accepted: 'Accepted',
  tentative: 'Maybe',
  needsAction: 'Not answered',
  declined: 'Declined',
}

function EventDialog({ event, onClose }: { event: CalendarEventJson | null; onClose: () => void }) {
  const join = httpsHref(event?.meetUrl ?? null)
  const link = httpsHref(event?.htmlLink ?? null)
  return (
    <Dialog
      open={event !== null}
      onClose={onClose}
      title={event?.title ?? 'Event'}
      subtitle={
        event ? (event.allDay ? 'All day' : `${fullWhen(event.start)} – ${timeRange(event).split(' – ')[1]}`) : null
      }
      actions={
        <>
          {link ? (
            <a className="cal-link" href={link} target="_blank" rel="noreferrer noopener">
              <Icon name="external-link" /> Open in Calendar
            </a>
          ) : null}
          {join ? (
            <a className="cal-join" href={join} target="_blank" rel="noreferrer noopener">
              <Icon name="video" /> Join call
            </a>
          ) : null}
        </>
      }
    >
      {event ? (
        <>
          <KeyValues
            label="Event"
            items={[
              { key: 'organizer', label: 'Organizer', value: event.organizer ?? 'You' },
              { key: 'guests', label: 'Guests', value: String(event.attendees) },
              {
                key: 'answer',
                label: 'Your answer',
                value: event.response ? (RESPONSE[event.response] ?? event.response) : null,
              },
              { key: 'where', label: 'Where', value: event.location },
            ]}
          />
          {event.description ? <div className="cal-description">{event.description}</div> : null}
        </>
      ) : null}
    </Dialog>
  )
}
