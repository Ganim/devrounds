import type { Tone } from './tones.ts'

// Pure helpers of the ops pages (gates, batches, schedules, metrics): one place for the counts and rates the pages
// show, so the list and its detail never disagree.

/** Jobs of a batch or checks of a gate by job state (GET /batches, GET /gates). */
export type JobCounts = { open: number; finished: number; failed: number; stopped: number; skipped: number }

export const totalOf = (c: JobCounts): number => c.open + c.finished + c.failed + c.stopped + c.skipped

/** Failed, stopped and skipped: the jobs that did not finish. */
export const redOf = (c: JobCounts): number => c.failed + c.stopped + c.skipped

/** Open while any job is open; red once one ended red; ok when all finished; idle for an empty batch. */
export function countsTone(c: JobCounts): Tone {
  if (c.open > 0) return 'info'
  if (redOf(c) > 0) return 'danger'
  return totalOf(c) > 0 ? 'ok' : 'idle'
}

/** "3 jobs · 1 open · 1 failed": the total and every non-zero state but finished. */
export function countsText(c: JobCounts, noun: string): string {
  const total = totalOf(c)
  const parts = [`${total} ${noun}${total === 1 ? '' : 's'}`]
  for (const state of ['open', 'failed', 'stopped', 'skipped'] as const)
    if (c[state] > 0) parts.push(`${c[state]} ${state}`)
  return parts.join(' · ')
}

/** A schedule's timing as `schedule list` reads it: `every 2 h`, `every 90 min`, `daily 06:00`. */
export function timingText(every: number | null, dailyAt: string | null): string {
  if (dailyAt !== null) return `daily ${dailyAt}`
  if (every === null) return ''
  if (every % 86_400 === 0) return `every ${every / 86_400} d`
  if (every % 3_600 === 0) return `every ${every / 3_600} h`
  if (every % 60 === 0) return `every ${every / 60} min`
  return `every ${every} s`
}

/** a / b, or null when b is 0 (a rate over nothing says nothing, so the page shows a dash, not 0 %). */
export const rate = (a: number, b: number): number | null => (b > 0 ? a / b : null)

export const percent = (r: number | null): string => (r === null ? '—' : `${Math.round(r * 100)} %`)

/** Sums `fields` of `rows`, grouped by `key` (rows of several periods into one row per key), in first-seen order. */
export function sumBy<R, F extends keyof R>(
  rows: R[],
  key: (row: R) => string,
  fields: F[],
): (Pick<R, F> & { key: string })[] {
  const groups = new Map<string, Pick<R, F> & { key: string }>()
  for (const row of rows) {
    const k = key(row)
    const group =
      groups.get(k) ??
      ({ key: k, ...Object.fromEntries(fields.map((f) => [f, 0])) } as Pick<R, F> & {
        key: string
      })
    for (const f of fields) (group[f] as number) += row[f] as number
    groups.set(k, group)
  }
  return [...groups.values()]
}
