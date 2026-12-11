import { sql } from 'kysely'
import type { FailureClass, MeasurementVerdict } from '../db/schema.ts'
import type { Trx } from '../planning/resolve.ts'
import { BASELINE_DAYS, STEP_MIN_SAMPLES } from './improvement.ts'
import { restartEndedService } from './restart-ended.ts'

// The indicator registry of the correction loop (P4-T14, P4 design §2.H 40, §6 "indicator registry"). A finding names
// its indicator by its source key: the daily improvement report (runs/improvement.ts) already keys each finding by
// what it measured, so the key it opens the F- task with is the declaration, and a patrol (P4-T22) that wants its
// finding corrected opens it with one of these keys too. Every indicator here is lower-is-better (time, failure and
// retry rates), so "improved" always means "went down by the threshold".
//
//   improvement:step:<job type>:<step>        p50 time of a finished step; step `run` is the run time of finished
//                                             runs (the report's step for job types without steps); a step named
//                                             by `sha256-<16 hex>` (a long name) matches by that hash prefix
//   improvement:retries:<job type>            share of the job type's ended runs that were retries
//   improvement:class:<job type>:<class>      share of the job type's ended runs that failed with that class
//   improvement:unclassified                  share of the project's failed runs that are unclassified
//
// Samples count by when they ended; cache hits ran nothing and skipped runs never started, so both are left out, as in
// the report.

export type Indicator =
  | { kind: 'step'; key: string; jobType: string; step: string }
  | { kind: 'retries'; key: string; jobType: string }
  | { kind: 'class'; key: string; jobType: string; failureClass: FailureClass }
  | { kind: 'unclassified'; key: string }

export const INDICATOR_KEYS =
  'improvement:step:<job type>:<step>, improvement:retries:<job type>, improvement:class:<job type>:<class> ' +
  'or improvement:unclassified'

const FAILURE_CLASSES: readonly FailureClass[] = [
  'check_red',
  'environment',
  'timeout',
  'memory',
  'infra',
  'cancelled',
  'unclassified',
  'stalled',
  'no_outcome',
  'limit',
  'parked',
  'output_invalid',
]

const STEP_HASH = /^sha256-([0-9a-f]{16})$/

/**
 * The indicator `key` names, or null when it names none of the registry. A job type key may hold `:`, so a step key
 * is split at the longest job type of `jobTypes` it starts with.
 */
export function parseIndicator(key: string, jobTypes: readonly string[]): Indicator | null {
  if (key === 'improvement:unclassified') return { kind: 'unclassified', key }
  const retries = /^improvement:retries:(.+)$/.exec(key)
  if (retries) return { kind: 'retries', key, jobType: retries[1] }
  const cls = /^improvement:class:(.+):([a-z_]+)$/.exec(key)
  if (cls) {
    const failureClass = FAILURE_CLASSES.find((c) => c === cls[2])
    return failureClass ? { kind: 'class', key, jobType: cls[1], failureClass } : null
  }
  if (!key.startsWith('improvement:step:')) return null
  const rest = key.slice('improvement:step:'.length)
  const jobType = jobTypes
    .filter((jt) => rest.startsWith(`${jt}:`) && rest.length > jt.length + 1)
    .sort((a, b) => b.length - a.length)[0]
  return jobType === undefined ? null : { kind: 'step', key, jobType, step: rest.slice(jobType.length + 1) }
}

/** What the indicator's value is, as a person reads it next to a number. */
export function indicatorText(i: Indicator): string {
  switch (i.kind) {
    case 'step':
      return i.step === 'run' ? `p50 run time of ${i.jobType}` : `p50 time of step ${i.step} of ${i.jobType}`
    case 'retries':
      return `retry share of ${i.jobType}`
    case 'class':
      return `${i.failureClass} failure share of ${i.jobType}`
    case 'unclassified':
      return 'unclassified share of failed runs'
  }
}

export type MeasureOptions = {
  // How much lower `after` must be than `before`, in percent of `before`.
  thresholdPct: number
  // The after window is complete once it has minSamples samples or minDays local calendar days passed since the merge.
  minDays: number
  minSamples: number
  // The before window: this many days before the merge.
  baselineDays: number
}

export const MEASURE_DEFAULTS: MeasureOptions = {
  thresholdPct: 10,
  minDays: 3,
  minSamples: 20,
  baselineDays: BASELINE_DAYS,
}

// Fewer samples on either side say more about noise than about the change (the report's own floor).
export const MIN_SIDE_SAMPLES = STEP_MIN_SAMPLES

export type Window = {
  value: number | null
  samples: number
  from: string
  to: string
  // Step indicators count finished steps only; this is how many runs of the job type ended in the window, so a change
  // that stopped them finishing is told from one that stopped them running.
  ended?: number
  // Class indicators: the share of the job type's runs that failed with any class, to tell a failure that went away
  // from one that moved to another class.
  failures?: number | null
}

export type Measured = {
  indicator: string
  before: Window
  after: Window
  // Local calendar days since the merge, in the tenant time zone.
  days: number
  // pending: the after window is not complete yet.
  verdict: MeasurementVerdict | 'pending'
}

const endedRun = (projectId: string) =>
  sql`r.project_id = ${projectId} and r.finished_at is not null and r.cached_from_run_id is null
    and r.state <> 'skipped' and not ${restartEndedService('r')}`
const ofJobTypeRun = (projectId: string, jobType: string) => sql`r.job_type_id in (
    select id from job_types where project_id = ${projectId} and key = ${jobType})`

// The samples of `i` in the project as (at, v): `at` when it ended, `v` the value. Steps give milliseconds (the
// median is the value); the rates give 1 or 0 per run (the mean is the share).
function samples(i: Indicator, projectId: string) {
  const ended = endedRun(projectId)
  const ofJobType = (jobType: string) => ofJobTypeRun(projectId, jobType)
  switch (i.kind) {
    case 'step': {
      if (i.step === 'run') {
        return sql`select r.finished_at as at, extract(epoch from r.finished_at - r.started_at) * 1000 as v
          from runs r where ${ended} and ${ofJobType(i.jobType)} and r.state = 'finished' and r.started_at is not null`
      }
      const hash = STEP_HASH.exec(i.step)?.[1]
      const named =
        hash === undefined
          ? sql`s.name = ${i.step}`
          : sql`left(encode(sha256(convert_to(s.name, 'UTF8')), 'hex'), 16) = ${hash}`
      return sql`select s.finished_at as at, extract(epoch from s.finished_at - s.started_at) * 1000 as v
        from runs r join run_steps s on s.run_id = r.id
        where ${ended} and ${ofJobType(i.jobType)} and s.outcome = 'finished' and s.finished_at is not null
          and ${named}`
    }
    case 'retries':
      return sql`select r.finished_at as at, (r.cause = 'retry')::int as v
        from runs r where ${ended} and ${ofJobType(i.jobType)}`
    case 'class':
      return sql`select r.finished_at as at, (r.state = 'failed' and r.failure_class = ${i.failureClass})::int as v,
          (r.state = 'failed')::int as w
        from runs r where ${ended} and ${ofJobType(i.jobType)}`
    case 'unclassified':
      return sql`select r.finished_at as at, (r.failure_class = 'unclassified')::int as v
        from runs r where ${ended} and r.state = 'failed' and r.failure_class is not null`
  }
}

type Row = {
  before_value: number | null
  before_n: string
  before_failures: number | null
  after_value: number | null
  after_n: string
  after_failures: number | null
  after_ended: string | null
  before_from: Date
  now: Date
  days: number
}

/**
 * Indicator `i` of the project in the `o.baselineDays` before `mergedAt` and from `mergedAt` until now, and the
 * verdict: pending until the after window is complete (o.minSamples samples or o.minDays local days), insufficient
 * when a side has fewer than MIN_SIDE_SAMPLES samples or nothing to go down from (a value of 0 before), improved when
 * after is at most before less o.thresholdPct percent, not_improved otherwise. Two cases read as not_improved though
 * the value alone says otherwise (verdictOf): a step whose runs kept ending but no longer finished, and a failure class
 * whose failures moved to another class.
 */
export async function measureIndicator(
  trx: Trx,
  projectId: string,
  timeZone: string,
  i: Indicator,
  mergedAt: Date,
  o: MeasureOptions,
): Promise<Measured> {
  const stat = (after: boolean) => {
    const side = sql.raw(after ? 'is_after' : 'not is_after')
    return i.kind === 'step'
      ? sql`percentile_cont(0.5::float8) within group (order by v) filter (where ${side})`
      : sql`avg(v) filter (where ${side})`
  }
  // Only a class indicator carries the share of every failure next to its own.
  const total = i.kind === 'class' ? sql`x.w::float8` : sql`null::float8`
  const endedAfter =
    i.kind === 'step'
      ? sql`(select count(*) from runs r where ${endedRun(projectId)} and ${ofJobTypeRun(projectId, i.jobType)}
          and r.finished_at >= (select merged from bounds) and r.finished_at < (select now_ from bounds))`
      : sql`null::bigint`
  const { rows } = await sql<Row>`
    with bounds as (select ${mergedAt}::timestamptz as merged,
        ${mergedAt}::timestamptz - make_interval(days => ${o.baselineDays}) as from_, now() as now_),
    picked as (
      select x.v::float8 as v, ${total} as w, x.at >= b.merged as is_after
      from (${samples(i, projectId)}) x, bounds b
      where x.at >= b.from_ and x.at < b.now_
    )
    select ${stat(false)} as before_value, count(*) filter (where not is_after) as before_n,
      avg(w) filter (where not is_after) as before_failures, avg(w) filter (where is_after) as after_failures,
      ${endedAfter} as after_ended,
      ${stat(true)} as after_value, count(*) filter (where is_after) as after_n,
      (select from_ from bounds) as before_from, (select now_ from bounds) as now,
      ((select now_ from bounds) at time zone ${timeZone})::date
        - (${mergedAt}::timestamptz at time zone ${timeZone})::date as days
    from picked`.execute(trx)
  const r = rows[0]
  const iso = (d: Date) => new Date(d).toISOString()
  const before: Window = {
    value: r.before_value === null ? null : Number(r.before_value),
    samples: Number(r.before_n),
    from: iso(r.before_from),
    to: iso(mergedAt),
    ...(i.kind === 'class' && { failures: r.before_failures === null ? null : Number(r.before_failures) }),
  }
  const after: Window = {
    value: r.after_value === null ? null : Number(r.after_value),
    samples: Number(r.after_n),
    from: iso(mergedAt),
    to: iso(r.now),
    ...(i.kind === 'step' && { ended: Number(r.after_ended) }),
    ...(i.kind === 'class' && { failures: r.after_failures === null ? null : Number(r.after_failures) }),
  }
  const days = Number(r.days)
  return { indicator: i.key, before, after, days, verdict: verdictOf(before, after, days, o) }
}

/** The verdict of two windows (measureIndicator's rules). */
export function verdictOf(before: Window, after: Window, days: number, o: MeasureOptions): Measured['verdict'] {
  if (after.samples < o.minSamples && days < o.minDays) return 'pending'
  if (before.samples < MIN_SIDE_SAMPLES) return 'insufficient'
  if (after.samples < MIN_SIDE_SAMPLES) {
    // Runs kept ending but almost none finished: the change made the thing worse (a step that now fails), which is
    // the opposite of too few samples (F-0108). Runs that stopped coming say nothing, so they stay unmeasured.
    const worse = before.value !== null && before.value > 0 && (after.ended ?? 0) >= MIN_SIDE_SAMPLES
    return worse ? 'not_improved' : 'insufficient'
  }
  if (before.value === null || after.value === null || before.value <= 0) return 'insufficient'
  if (after.value > before.value * (1 - o.thresholdPct / 100)) return 'not_improved'
  // A class share that fell while the job type fails as often as before only moved its failures to another class:
  // the total must fall by at least half of what the class did.
  const { failures: failuresBefore } = before
  const { failures: failuresAfter } = after
  if (failuresBefore != null && failuresAfter != null) {
    if (failuresBefore - failuresAfter < (before.value - after.value) / 2) return 'not_improved'
  }
  return 'improved'
}

/** The two windows as one line: `<what> <before> -> <after> (<change>), threshold <n> %`. */
export function measuredText(i: Indicator, m: Measured, thresholdPct: number): string {
  const show = (w: Window) => {
    if (w.value === null) return `none (${w.samples} samples${w.ended ? `, ${w.ended} runs ended` : ''})`
    const value = i.kind === 'step' ? `${(w.value / 1000).toFixed(1)} s` : `${(w.value * 100).toFixed(1)} %`
    return `${value} over ${w.samples} samples`
  }
  const { value: b } = m.before
  const { value: a } = m.after
  const change =
    a !== null && b !== null && b > 0 ? `, ${a <= b ? '-' : '+'}${Math.round((Math.abs(a - b) / b) * 100)} %` : ''
  return `${indicatorText(i)}: ${show(m.before)} before, ${show(m.after)} after${change}; threshold ${thresholdPct} %`
}
