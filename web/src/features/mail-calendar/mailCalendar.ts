import type { CalendarEventJson } from '../../data/contract.ts'

// Pure helpers of the Mail and Calendar screens (P5-T25): dates and links. No React here.

const DAY_MS = 86_400_000

/** A list row's time: the clock today, the day and month this year, else the full date. */
export function shortWhen(at: number, now = Date.now()): string {
  const date = new Date(at)
  const today = new Date(now)
  if (date.toDateString() === today.toDateString()) {
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  }
  if (date.getFullYear() === today.getFullYear()) {
    return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  }
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

export const fullWhen = (at: number): string =>
  new Date(at).toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })

/** The local Monday 00:00 of the week holding `at`, and the Monday after (epoch ms). */
export function weekOf(at: number): { from: number; to: number } {
  const start = new Date(at)
  start.setHours(0, 0, 0, 0)
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7))
  const end = new Date(start)
  end.setDate(end.getDate() + 7)
  return { from: start.getTime(), to: end.getTime() }
}

/** `at` moved by whole weeks, on the local calendar (a daylight saving change keeps the hour). */
export function shiftWeeks(at: number, weeks: number): number {
  const date = new Date(at)
  date.setDate(date.getDate() + 7 * weeks)
  return date.getTime()
}

const localKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

/**
 * The local days an event covers, as YYYY-MM-DD. An all-day entry comes as its dates' UTC midnights (end exclusive),
 * so its days are read in UTC: a person west of Greenwich still sees it on its own date.
 */
export function daysOf(event: CalendarEventJson): string[] {
  const days: string[] = []
  if (event.allDay) {
    for (let at = event.start; at < event.end && days.length < 42; at += DAY_MS) {
      days.push(new Date(at).toISOString().slice(0, 10))
    }
    return days
  }
  const day = new Date(event.start)
  day.setHours(0, 0, 0, 0)
  // An event ending at midnight does not cover the day after.
  while (day.getTime() < Math.max(event.end, event.start + 1) && days.length < 42) {
    days.push(localKey(day))
    day.setDate(day.getDate() + 1)
  }
  return days
}

export type CalendarDay = { key: string; at: number; events: CalendarEventJson[] }

/** The seven days of the week starting at `from` with their events, all-day ones first, then by start. */
export function weekDays(from: number, events: CalendarEventJson[]): CalendarDay[] {
  const days: CalendarDay[] = []
  const day = new Date(from)
  for (let i = 0; i < 7; i++) {
    days.push({ key: localKey(day), at: day.getTime(), events: [] })
    day.setDate(day.getDate() + 1)
  }
  const byKey = new Map(days.map((d) => [d.key, d]))
  for (const event of events) for (const key of daysOf(event)) byKey.get(key)?.events.push(event)
  for (const d of days) d.events.sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start - b.start)
  return days
}

export const dayKeyOf = (at: number) => localKey(new Date(at))

const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

/** "09:00 – 09:30", or "All day". */
export const timeRange = (event: CalendarEventJson): string =>
  event.allDay ? 'All day' : `${clock(event.start)} – ${clock(event.end)}`

export const dayTitle = (at: number, now = Date.now()): string => {
  const label = new Date(at).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })
  return dayKeyOf(at) === dayKeyOf(now) ? `Today · ${label}` : label
}

export const weekTitle = (from: number): string => {
  const last = new Date(from)
  last.setDate(last.getDate() + 6)
  const start = new Date(from).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  const end = last.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
  return `${start} – ${end}`
}

/** A link the screens open: https only, so an event's crafted location never becomes a script URL. */
export function httpsHref(url: string | null): string | null {
  if (!url) return null
  try {
    return new URL(url).protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

export const sizeLabel = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${(bytes / 1048576).toFixed(1)} MB`
