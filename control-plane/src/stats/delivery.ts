import { sql } from 'kysely'
import type { ReviewDetail } from '../engines/webhooks/contract.ts'
import { fail } from '../errors/error.ts'
import { findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { evaluateGoals, type GoalView, readGoals } from './goals.ts'

/**
 * Delivery metrics of a period (the Métricas screen, `GET /stats/delivery`, P5-T64): cx-env's stats/delivery.ts report,
 * same shape, so the screen is the V2's own, read from DevRounds' facts instead of the cx-env daemon's tables:
 * - a card is a task; its start is its first flow run (or its `started_at`, whichever is earlier); its team is the
 *   key's prefix (`P5-T64` → `P5`, `F-0043` → `F`), as cx-env's TAG prefix. A task brought from Linear goes by the
 *   TAG its title opens with. A pull request no task links (most of a repo's, P5-T75) goes by the Linear TAG of its
 *   title or branch, is that TAG's task when one exists, and else starts at its first commit (the code host's);
 * - a pull request's times are the code host's (opened, merged) and the ones intake writes as it changes (first
 *   ready, last approval, conflict episodes; 0062_delivery.ts). They start with that migration: older pull requests
 *   have an opened time (backfilled from the stored webhook bodies) and a merge time only;
 * - a correction round is a flow run of a pull request's task after its first, or a person's rerun of one;
 * - an error is a failed run (a gate check's red included, a cancel not); CI checks are the host's failed check runs;
 * - spend is the recorded cost of the runs, per job type ("agente").
 * cx-env's lanes (fast/full) and its /work and /ship phase marks have no DevRounds counterpart: `lanes` is absent and
 * the screen draws without them, as cx-env does before its lanes existed.
 *
 * An interval counts in the period of its END event, day buckets are calendar days in the tenant's time zone, and
 * quantiles are nearest-rank, all as in cx-env.
 */

const DAY_MS = 86_400_000
/** The longest period one request may ask for. */
export const DELIVERY_MAX_DAYS = 180

export type Summary = { n: number; avg: number | null; p50: number | null; p90: number | null }

export function quantile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length))) - 1]
}

export function summarize(values: readonly number[]): Summary {
  if (values.length === 0) return { n: 0, avg: null, p50: null, p90: null }
  const avg = Math.round(values.reduce((a, b) => a + b, 0) / values.length)
  return { n: values.length, avg, p50: quantile(values, 0.5), p90: quantile(values, 0.9) }
}

const dayFormats = new Map<string, Intl.DateTimeFormat>()
/** `YYYY-MM-DD` of `t` in `timeZone`. */
export function dayKey(t: number, timeZone: string): string {
  let f = dayFormats.get(timeZone)
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    dayFormats.set(timeZone, f)
  }
  return f.format(t)
}

/** Local midnight (ms) of the day `t` falls in: probe the offset at `t`, then correct once more for a DST edge. */
export function startOfDay(t: number, timeZone: string): number {
  const [y, m, d] = dayKey(t, timeZone).split('-').map(Number)
  const utcMidnight = Date.UTC(y, m - 1, d)
  const offsetAt = (x: number) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(x)
    const v = (type: string) => Number(parts.find((q) => q.type === type)?.value)
    return (
      Date.UTC(v('year'), v('month') - 1, v('day'), v('hour'), v('minute'), v('second')) - Math.floor(x / 1000) * 1000
    )
  }
  const guess = utcMidnight - offsetAt(utcMidnight)
  return utcMidnight - offsetAt(guess)
}

/** Monday 00:00 (local) of the week `t` falls in. */
function weekStart(t: number, timeZone: string): number {
  const [y, m, d] = dayKey(t, timeZone).split('-').map(Number)
  const back = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7
  return startOfDay(startOfDay(t, timeZone) - back * DAY_MS + DAY_MS / 2, timeZone)
}

/**
 * The period of a request: `days` = the last N calendar days including today (since = local midnight N-1 days ago,
 * until = now); else `since`/`until` in ms (until defaults to now).
 */
export function periodOf(
  q: { days?: number; since?: number; until?: number },
  now: number,
  timeZone: string,
): { since: number; until: number } {
  if (q.days !== undefined) {
    return { since: startOfDay(startOfDay(now, timeZone) - (q.days - 1) * DAY_MS + DAY_MS / 2, timeZone), until: now }
  }
  const since = q.since ?? fail('DR101', { path: '/since', reason: 'days or since is required' })
  const until = q.until ?? now
  if (until <= since || until - since > DELIVERY_MAX_DAYS * DAY_MS + DAY_MS) {
    fail('DR101', {
      path: '/until',
      reason: `the period must end after it starts and span at most ${DELIVERY_MAX_DAYS} days`,
    })
  }
  return { since, until }
}

/** An error's first line with its specifics (paths, keys, shas, numbers) replaced, so the same error groups. */
export function normalizeError(text: string): string {
  return text
    .split('\n')[0]
    .replace(/[A-Za-z]:[\\/][^\s"')]+/g, '<path>')
    .replace(/(?:\/[\w.-]+){2,}/g, '<path>')
    .replace(/\b[A-Z][A-Z0-9]*-[A-Z]?\d+\b/g, '<TAG>')
    .replace(/\b[0-9a-f]{7,40}\b/g, '<sha>')
    .replace(/#\d+/g, '#<n>')
    .replace(/\b\d+(?:\.\d+)?\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140)
}

/** A parked or cancelled flow run's reason, short: its `CODE:` or a normalized first line. */
export function parkReason(reason: string | null, state: string): string {
  const e = String(reason ?? '').split('\n')[0]
  if (/^cancelled by /i.test(e)) return 'cancelado por decisão'
  const code = /^(DR\d{3}|[A-Z][A-Z_]{2,})\b/.exec(e)?.[1]
  if (code) return code
  if (e === '') return state === 'cancelled' ? 'cancelado sem motivo' : 'sem motivo'
  return normalizeError(e).slice(0, 60)
}

const LINEAR_TAG = /\b[A-Z][A-Z0-9]*-\d+\b/g

/**
 * A task's TAG: the Linear TAG its title opens with (a card brought from Linear, "COPS-2796 Área de membros…"), else
 * its own key.
 */
export function taskTagOf(key: string, title: string): string {
  const opening = /^([A-Z][A-Z0-9]*-\d+)\b/.exec(title.trim())
  return opening ? opening[1] : key
}

/**
 * The Linear TAG of a pull request no task links (P5-T75): the last one in its title (cx-env's titles end with it,
 * "… FLOWS-3644"), else the one its branch names after the owner ("hikinine/FLOWS-3644-…", "x/flows-3596-…").
 */
export function pullTagOf(title: string | null, headRef: string | null): string | null {
  const inTitle = title?.match(LINEAR_TAG)
  if (inTitle) return inTitle[inTitle.length - 1]
  const branch = headRef?.split('/').pop() ?? ''
  const inBranch = /^([a-z][a-z0-9]*-\d+)(?:-|$)/i.exec(branch)
  return inBranch ? inBranch[1].toUpperCase() : null
}

/** A card's team: its TAG's prefix, `sem TAG` for a pull request with none. */
export const teamOf = (taskKey: string | null): string => (taskKey ? taskKey.split('-')[0] : 'sem TAG')

/** Upper bounds (ms) of the duration bins: < 1 h, 1–2 h, 2–4 h, 4–8 h, 8–24 h, 1–3 d, then 3 d or more. */
export const HIST_EDGES = [3_600_000, 7_200_000, 14_400_000, 28_800_000, DAY_MS, 3 * DAY_MS] as const
function histogram(values: readonly number[]): number[] {
  const bins = new Array<number>(HIST_EDGES.length + 1).fill(0)
  for (const v of values) {
    const i = HIST_EDGES.findIndex((e) => v < e)
    bins[i === -1 ? HIST_EDGES.length : i] += 1
  }
  return bins
}

export type Phase = {
  source: 'flow' | 'gate'
  name: string
  n: number
  failed: number
  avg: number | null
  p50: number | null
  p90: number | null
  totalMs: number
  /** totalMs / all totalMs of the same source. */
  share: number
}

type LeadKey = 'cardToPr' | 'prToReady' | 'prToMerge' | 'readyToMerge' | 'approval' | 'cardToMerge'

export type DeliveryStats = {
  since: number
  until: number
  timeZone: string
  tasks: {
    worked: number
    started: number
    startedRuns: number
    outcomes: Record<string, number>
    successRate: number | null
  }
  prs: {
    opened: number
    merged: number
    open: number
    byTeam: { team: string; tasks: number; opened: number; merged: number; rounds: number; conflicts: number }[]
  }
  leadTime: Record<LeadKey, Summary>
  ship: Summary
  /** Install checks of the gates that ended in the period, and how many failed. */
  prep: { attempts: number; failed: number }
  phases: Phase[]
  conflicts: {
    prs: number
    episodes: number
    list: { pr: number; tag: string | null; episodes: number; total: number; lastAt: number; merged: boolean }[]
  }
  errors: {
    byClass: { kind: string; cls: string; n: number }[]
    byCiCheck: { check: string; rounds: number; prs: number }[]
    byGateStep: { step: string; failed: number; ran: number }[]
    top: { text: string; n: number; lastAt: number; example: string }[]
    total: number
  }
  bottlenecks: {
    queueWait: Record<string, Summary>
    roundsPerPr: {
      prs: number
      avg: number | null
      max: number
      firstPass: number
      merged: number
      top: { pr: number; tag: string | null; rounds: number }[]
    }
    parkedByReason: { flow: string; reason: string; n: number }[]
    stages: { stage: string; p50: number | null; n: number }[]
    capacity: { deferrals: number; oom: number; restarts: number; refused: number }
  }
  spend: {
    usd: number
    byAgent: { agent: string; usd: number; n: number }[]
    perMergedPr: number | null
    perTask: number | null
  }
  perDay: {
    day: string
    start: number
    tasks: number
    opened: number
    merged: number
    rounds: number
    conflicts: number
    errors: number
    usd: number
    cycleP50: number | null
  }[]
  waits: {
    unit: 'day' | 'week'
    buckets: { start: number; n: number; cardToPr: number; prToReady: number; readyToMerge: number }[]
  }
  histogram: { edges: number[]; cardToMerge: number[]; prToMerge: number[] }
  sources: {
    runsSince: number | null
    usageSince: number | null
    conflictSince: number | null
    facts: number
    factsFromGithub: number
    workRuns: number
    workRunsWithImplement: number
  }
}

export type DeliveryReport = DeliveryStats & {
  kpis: Record<string, number | null>
  /** The period of the same length right before; `partial` when the run history starts after it does. */
  previous: { since: number; until: number; partial: boolean; kpis: Record<string, number | null> }
  goals: GoalView[]
}

// What the period reads, loaded once for both periods (this one and the one before).
type Pr = {
  number: number
  state: string
  taskId: string | null
  taskKey: string | null
  // cx-env's correction rounds of this pull request, at their start (imported_history).
  importedRounds: number[]
  cardStartAt: number | null
  openedAt: number | null
  readyAt: number | null
  approvedAt: number | null
  mergedAt: number | null
  conflictEpisodes: number
  conflictedAt: number | null
}
type FlowRun = {
  taskId: string
  taskKey: string
  flow: string
  state: string
  reason: string | null
  startedAt: number
  endedAt: number | null
  reruns: number
}
type RunRow = {
  jobType: string
  taskId: string | null
  gate: boolean
  state: string
  failureClass: string | null
  failureSummary: string | null
  queuedAt: number
  startedAt: number | null
  finishedAt: number | null
  costUsd: number | null
  cause: string
  withdrawn: boolean
  delays: number
}
type NodeRun = { name: string; failed: boolean; startedAt: number; endedAt: number }
type CiRed = { check: string; sha: string; prs: number[]; at: number }
type Facts = { prs: Pr[]; flows: FlowRun[]; runs: RunRow[]; nodes: NodeRun[]; ci: CiRed[]; usageSince: number | null }

const ms = (d: Date | string | null): number | null => (d === null ? null : new Date(d).getTime())

async function loadFacts(trx: Trx, projectId: string, from: number, until: number): Promise<Facts> {
  const fromAt = new Date(from)
  const untilAt = new Date(until)
  const taskRows = await trx
    .selectFrom('tasks as t')
    .select(['t.id', 't.key', 't.title', 't.started_at'])
    .select((eb) =>
      eb
        .selectFrom('flow_runs as f')
        .select((f) => f.fn.min('f.started_at').as('at'))
        .whereRef('f.task_id', '=', 't.id')
        .as('first_run'),
    )
    .where('t.project_id', '=', projectId)
    .orderBy('t.key')
    .execute()
  const tasks = new Map(
    taskRows.map((t) => {
      const starts = [ms(t.started_at), ms(t.first_run as Date | null)].filter((at): at is number => at !== null)
      return [t.id, { tag: taskTagOf(t.key, t.title), startAt: starts.length > 0 ? Math.min(...starts) : null }]
    }),
  )
  // A Linear TAG names one card: of two tasks carrying it, the later key (the newer task) wins.
  const taskByTag = new Map([...tasks].map(([id, t]) => [t.tag, id]))
  const prRows = await trx
    .selectFrom('pull_requests as p')
    .select([
      'p.number',
      'p.state',
      'p.task_id',
      'p.repo',
      'p.title',
      'p.head_ref',
      'p.review_detail',
      'p.first_commit_at',
      'p.opened_at',
      'p.ready_at',
      'p.approved_at',
      'p.merged_at',
      'p.conflict_episodes',
      'p.conflicted_at',
    ])
    .where('p.project_id', '=', projectId)
    .execute()
  // What cx-env recorded before the project moved here (0070_imported_history.ts): its rounds by pull request and its
  // earliest start of work by TAG count as DevRounds' own do.
  const imported = await trx
    .selectFrom('imported_history')
    .select(['kind', 'tag', 'repo', 'pr', 'at'])
    .where('project_id', '=', projectId)
    .execute()
  const importedRounds = new Map<string, number[]>()
  const importedStart = new Map<string, number>()
  for (const h of imported) {
    const at = new Date(h.at).getTime()
    if (h.kind === 'round') {
      const key = `${h.repo}#${h.pr}`
      importedRounds.set(key, [...(importedRounds.get(key) ?? []), at])
    } else if (h.tag !== null) importedStart.set(h.tag, Math.min(importedStart.get(h.tag) ?? at, at))
  }
  const prs = prRows.map((r): Pr => {
    const tag = r.task_id === null ? pullTagOf(r.title, r.head_ref) : null
    const taskId = r.task_id ?? (tag === null ? null : (taskByTag.get(tag) ?? null))
    const task = taskId === null ? undefined : tasks.get(taskId)
    const taskKey = task?.tag ?? tag
    // The first commit: from the open pull request's detail, or the backfill of a merged one (engines/webhooks/loop.ts).
    const firstAt = ms((r.review_detail as ReviewDetail | null)?.firstAt ?? r.first_commit_at)
    const cxStart = taskKey === null ? null : (importedStart.get(taskKey) ?? null)
    const starts = [task?.startAt ?? null, firstAt, cxStart].filter((t): t is number => t !== null)
    return {
      number: r.number,
      state: r.state,
      taskId,
      taskKey,
      importedRounds: importedRounds.get(`${r.repo}#${r.number}`) ?? [],
      cardStartAt: starts.length > 0 ? Math.min(...starts) : null,
      openedAt: ms(r.opened_at),
      readyAt: ms(r.ready_at),
      approvedAt: ms(r.approved_at),
      mergedAt: ms(r.merged_at),
      conflictEpisodes: r.conflict_episodes,
      conflictedAt: ms(r.conflicted_at),
    }
  })
  // Every flow run of the project: a pull request's rounds are its task's runs after the first, whenever it began.
  const flowRows = await trx
    .selectFrom('flow_runs as f')
    .innerJoin('tasks as t', 't.id', 'f.task_id')
    .select(['f.task_id', 't.key', 'f.flow_key', 'f.state', 'f.reason', 'f.started_at', 'f.ended_at', 'f.reruns'])
    .where('f.project_id', '=', projectId)
    .execute()
  const flows = flowRows.map(
    (r): FlowRun => ({
      taskId: r.task_id,
      taskKey: tasks.get(r.task_id)?.tag ?? r.key,
      flow: r.flow_key,
      state: r.state,
      reason: r.reason,
      startedAt: new Date(r.started_at).getTime(),
      endedAt: ms(r.ended_at),
      reruns: r.reruns,
    }),
  )
  const runRows = await trx
    .selectFrom('runs as r')
    .innerJoin('jobs as j', 'j.id', 'r.job_id')
    .innerJoin('job_types as jt', 'jt.id', 'r.job_type_id')
    .select([
      'jt.key as job_type',
      'j.task_id',
      'r.state',
      'r.failure_class',
      'r.failure_summary',
      'r.queued_at',
      'r.started_at',
      'r.finished_at',
      'r.cost_usd',
      'r.cause',
      'r.withdrawn_at',
    ])
    .select((eb) => [
      eb.exists(eb.selectFrom('gates as g').select('g.id').whereRef('g.batch_id', '=', 'j.batch_id')).as('gate'),
      eb
        .selectFrom('run_delays as d')
        .select((d) => d.fn.countAll<string>().as('n'))
        .whereRef('d.run_id', '=', 'r.id')
        .as('delays'),
    ])
    .where('r.project_id', '=', projectId)
    .where((eb) => eb.or([eb('r.finished_at', '>=', fromAt), eb('r.queued_at', '>=', fromAt)]))
    .where('r.queued_at', '<', untilAt)
    .execute()
  const runs = runRows.map(
    (r): RunRow => ({
      jobType: r.job_type,
      taskId: r.task_id,
      gate: Boolean(r.gate),
      state: r.state,
      failureClass: r.failure_class,
      failureSummary: r.failure_summary,
      queuedAt: new Date(r.queued_at).getTime(),
      startedAt: ms(r.started_at),
      finishedAt: ms(r.finished_at),
      costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
      cause: r.cause,
      withdrawn: r.withdrawn_at !== null,
      delays: Number(r.delays ?? 0),
    }),
  )
  const nodeRows = await trx
    .selectFrom('flow_node_runs as n')
    .innerJoin('flow_runs as f', 'f.id', 'n.flow_run_id')
    .leftJoin('jobs as j', 'j.id', 'n.job_id')
    .select(['f.flow_key', 'n.node', 'n.started_at', 'n.ended_at', 'j.state as job_state'])
    .where('f.project_id', '=', projectId)
    .where('n.kind', '=', 'job')
    .where('n.ended_at', '>=', fromAt)
    .where('n.ended_at', '<', untilAt)
    .execute()
  const nodes = nodeRows.map(
    (r): NodeRun => ({
      name: `${r.flow_key} · ${r.node}`,
      failed: r.job_state === 'failed',
      startedAt: new Date(r.started_at).getTime(),
      endedAt: new Date(r.ended_at as Date).getTime(),
    }),
  )
  // The code host's red check runs: which CI checks sent a pull request back (cx-env's `byCiCheck`).
  const { rows: ciRows } = await sql<{ name: string; sha: string; prs: unknown; at: Date }>`
    select w.body -> 'check_run' ->> 'name' as name, w.body -> 'check_run' ->> 'head_sha' as sha,
      w.body -> 'check_run' -> 'pull_requests' as prs, w.received_at as at
    from webhook_deliveries w
    where w.project_id = ${projectId}
      and w.event = 'check_run'
      and w.body -> 'check_run' ->> 'conclusion' in ('failure', 'timed_out')
      and w.received_at >= ${fromAt} and w.received_at < ${untilAt}`.execute(trx)
  const ci = ciRows
    .filter((r) => typeof r.name === 'string' && typeof r.sha === 'string')
    .map(
      (r): CiRed => ({
        check: r.name,
        sha: r.sha,
        prs: Array.isArray(r.prs)
          ? r.prs.map((p) => Number((p as { number?: unknown }).number)).filter(Number.isInteger)
          : [],
        at: new Date(r.at).getTime(),
      }),
    )
  const usage = await trx
    .selectFrom('runs')
    .select((eb) => eb.fn.min('finished_at').as('at'))
    .where('project_id', '=', projectId)
    .where('cost_usd', 'is not', null)
    .executeTakeFirst()
  return { prs, flows, runs, nodes, ci, usageSince: ms((usage?.at as Date | null) ?? null) }
}

/** The report of one period over the facts already loaded. */
export function deliveryStats(facts: Facts, since: number, until: number, timeZone: string): DeliveryStats {
  const inP = (t: number | null | undefined): t is number => typeof t === 'number' && t >= since && t < until
  const days: { day: string; start: number }[] = []
  for (let t = startOfDay(since, timeZone); t < until; t = startOfDay(t + DAY_MS + DAY_MS / 2, timeZone)) {
    days.push({ day: dayKey(t, timeZone), start: t })
  }
  const perDay = new Map(
    days.map((d) => [
      d.day,
      {
        ...d,
        tasks: 0,
        opened: 0,
        merged: 0,
        rounds: 0,
        conflicts: 0,
        errors: 0,
        usd: 0,
        cycleP50: null as number | null,
      },
    ]),
  )
  type Counter = 'opened' | 'merged' | 'rounds' | 'conflicts' | 'errors' | 'usd'
  const bump = (t: number, k: Counter, by = 1) => {
    const b = perDay.get(dayKey(t, timeZone))
    if (b) b[k] += by
  }

  // Tasks: a card worked = any flow run of it that started in the period.
  const periodFlows = facts.flows.filter((f) => inP(f.startedAt))
  const worked = new Set(periodFlows.map((f) => f.taskId))
  const tasksPerDay = new Map<string, Set<string>>()
  for (const f of periodFlows) {
    const day = dayKey(f.startedAt, timeZone)
    if (!tasksPerDay.has(day)) tasksPerDay.set(day, new Set())
    tasksPerDay.get(day)?.add(f.taskId)
  }
  for (const [day, set] of tasksPerDay) {
    const b = perDay.get(day)
    if (b) b.tasks = set.size
  }
  const firstRun = new Map<string, number>()
  for (const f of facts.flows)
    firstRun.set(f.taskId, Math.min(firstRun.get(f.taskId) ?? Number.POSITIVE_INFINITY, f.startedAt))
  const started = [...firstRun.values()].filter(inP).length
  const outcomes: Record<string, number> = {}
  for (const f of periodFlows) {
    const k = f.state === 'running' ? 'running' : f.state
    outcomes[k] = (outcomes[k] ?? 0) + 1
  }
  const ended = (outcomes.done ?? 0) + (outcomes.parked ?? 0) + (outcomes.cancelled ?? 0)

  // Rounds: each flow run of a pull request's task after its first, plus a person's reruns, at the run's start.
  const runsByTask = new Map<string, FlowRun[]>()
  for (const f of facts.flows) {
    const list = runsByTask.get(f.taskId) ?? []
    list.push(f)
    runsByTask.set(f.taskId, list)
  }
  const roundsOf = (taskId: string | null): number[] => {
    if (taskId === null) return []
    const list = [...(runsByTask.get(taskId) ?? [])].sort((a, b) => a.startedAt - b.startedAt)
    return list.flatMap((f, i) => [...(i === 0 ? [] : [f.startedAt]), ...new Array<number>(f.reruns).fill(f.startedAt)])
  }

  const lead: Record<LeadKey, number[]> = {
    cardToPr: [],
    prToReady: [],
    prToMerge: [],
    readyToMerge: [],
    approval: [],
    cardToMerge: [],
  }
  const cyclesPerDay = new Map<string, number[]>()
  const weekly = days.length > 21
  const bucketOf = (t: number) => (weekly ? weekStart(t, timeZone) : startOfDay(t, timeZone))
  const waitBuckets = new Map<
    number,
    { start: number; n: number; cardToPr: number; prToReady: number; readyToMerge: number }
  >()
  for (const d of days) {
    const b = bucketOf(d.start)
    if (!waitBuckets.has(b)) waitBuckets.set(b, { start: b, n: 0, cardToPr: 0, prToReady: 0, readyToMerge: 0 })
  }
  const teams = new Map<
    string,
    { team: string; tasks: Set<string>; opened: number; merged: number; rounds: number; conflicts: number }
  >()
  const teamRow = (key: string | null) => {
    const team = teamOf(key)
    let row = teams.get(team)
    if (!row) {
      row = { team, tasks: new Set(), opened: 0, merged: 0, rounds: 0, conflicts: 0 }
      teams.set(team, row)
    }
    return row
  }
  for (const f of periodFlows) teamRow(f.taskKey).tasks.add(f.taskId)

  let opened = 0
  let merged = 0
  let episodes = 0
  const conflictList: DeliveryStats['conflicts']['list'] = []
  const roundsPerMerged: { pr: number; tag: string | null; rounds: number }[] = []
  for (const p of facts.prs) {
    const span = (a: number | null, b: number | null) => (a !== null && b !== null && b >= a ? b - a : null)
    if (inP(p.openedAt)) {
      opened++
      teamRow(p.taskKey).opened++
      bump(p.openedAt, 'opened')
      const d = span(p.cardStartAt, p.openedAt)
      if (d !== null) lead.cardToPr.push(d)
    }
    if (inP(p.readyAt)) {
      const d = span(p.openedAt, p.readyAt)
      if (d !== null) lead.prToReady.push(d)
    }
    const rounds = [...roundsOf(p.taskId), ...p.importedRounds]
    for (const at of rounds) {
      if (!inP(at)) continue
      bump(at, 'rounds')
      teamRow(p.taskKey).rounds++
    }
    if (inP(p.conflictedAt)) {
      episodes += p.conflictEpisodes > 0 ? 1 : 0
      bump(p.conflictedAt, 'conflicts')
      teamRow(p.taskKey).conflicts++
      conflictList.push({
        pr: p.number,
        tag: p.taskKey,
        episodes: 1,
        total: p.conflictEpisodes,
        lastAt: p.conflictedAt,
        merged: p.state === 'merged',
      })
    }
    if (inP(p.mergedAt)) {
      merged++
      teamRow(p.taskKey).merged++
      bump(p.mergedAt, 'merged')
      const prToMerge = span(p.openedAt, p.mergedAt)
      const cardToMerge = span(p.cardStartAt, p.mergedAt)
      const readyToMerge = span(p.readyAt, p.mergedAt)
      const approval = span(p.openedAt, p.approvedAt)
      if (prToMerge !== null) lead.prToMerge.push(prToMerge)
      if (readyToMerge !== null) lead.readyToMerge.push(readyToMerge)
      if (approval !== null) lead.approval.push(approval)
      if (cardToMerge !== null) {
        lead.cardToMerge.push(cardToMerge)
        const day = dayKey(p.mergedAt, timeZone)
        cyclesPerDay.set(day, [...(cyclesPerDay.get(day) ?? []), cardToMerge])
      }
      const cardToPr = span(p.cardStartAt, p.openedAt)
      const prToReady = span(p.openedAt, p.readyAt)
      const w = waitBuckets.get(bucketOf(p.mergedAt))
      if (w && cardToPr !== null && prToReady !== null && readyToMerge !== null) {
        w.n++
        w.cardToPr += cardToPr
        w.prToReady += prToReady
        w.readyToMerge += readyToMerge
      }
      roundsPerMerged.push({
        pr: p.number,
        tag: p.taskKey,
        rounds: rounds.filter((at) => at <= (p.mergedAt ?? 0)).length,
      })
    }
  }
  for (const [day, list] of cyclesPerDay) {
    const b = perDay.get(day)
    if (b) b.cycleP50 = quantile(list, 0.5)
  }
  const corrected = roundsPerMerged.filter((r) => r.rounds > 0)

  // Runs: errors, queue waits, spend and capacity.
  const errorClasses = new Map<string, { kind: string; cls: string; n: number }>()
  const errorTexts = new Map<string, { text: string; n: number; lastAt: number; example: string }>()
  const gateSteps = new Map<string, { step: string; failed: number; ran: number }>()
  const waits = new Map<string, number[]>()
  const agents = new Map<string, { agent: string; usd: number; n: number }>()
  let errorsTotal = 0
  let usd = 0
  const capacity = { deferrals: 0, oom: 0, restarts: 0, refused: 0 }
  const prep = { attempts: 0, failed: 0 }
  const gatePhase = new Map<string, { n: number; failed: number; durations: number[] }>()
  for (const r of facts.runs) {
    if (inP(r.startedAt)) {
      const list = waits.get(r.jobType) ?? []
      list.push(Math.max(0, r.startedAt - r.queuedAt))
      waits.set(r.jobType, list)
    }
    if (inP(r.queuedAt)) {
      capacity.deferrals += r.delays
      if (r.cause !== 'first') capacity.restarts++
      if (r.withdrawn) capacity.refused++
    }
    if (!inP(r.finishedAt)) continue
    const failed = r.state === 'failed' && r.failureClass !== 'cancelled'
    if (r.failureClass === 'memory') capacity.oom++
    if (r.costUsd !== null && r.costUsd > 0) {
      usd += r.costUsd
      bump(r.finishedAt, 'usd', r.costUsd)
      const a = agents.get(r.jobType) ?? { agent: r.jobType, usd: 0, n: 0 }
      a.usd += r.costUsd
      a.n++
      agents.set(r.jobType, a)
    }
    if (r.gate) {
      const s = gateSteps.get(r.jobType) ?? { step: r.jobType, failed: 0, ran: 0 }
      s.ran++
      if (failed) s.failed++
      gateSteps.set(r.jobType, s)
      if (/install/i.test(r.jobType)) {
        prep.attempts++
        if (failed) prep.failed++
      }
      if (r.startedAt !== null) {
        const g = gatePhase.get(r.jobType) ?? { n: 0, failed: 0, durations: [] }
        g.n++
        if (failed) g.failed++
        g.durations.push(Math.max(0, r.finishedAt - r.startedAt))
        gatePhase.set(r.jobType, g)
      }
    }
    if (!failed) continue
    errorsTotal++
    bump(r.finishedAt, 'errors')
    const kind = r.gate ? 'gate' : 'run'
    const cls = r.failureClass ?? 'unclassified'
    const c = errorClasses.get(`${kind}|${cls}`) ?? { kind, cls, n: 0 }
    c.n++
    errorClasses.set(`${kind}|${cls}`, c)
    const example = (r.failureSummary ?? '').split('\n')[0] || `${r.jobType}: ${cls}`
    const text = normalizeError(example)
    const t = errorTexts.get(text) ?? { text, n: 0, lastAt: r.finishedAt, example: example.slice(0, 300) }
    t.n++
    t.lastAt = Math.max(t.lastAt, r.finishedAt)
    errorTexts.set(text, t)
  }

  // CI checks: one round per red check run on a head, the pull requests it touched.
  const ciChecks = new Map<string, { check: string; heads: Set<string>; prs: Set<number> }>()
  for (const c of facts.ci) {
    if (!inP(c.at)) continue
    const row = ciChecks.get(c.check) ?? { check: c.check, heads: new Set(), prs: new Set() }
    row.heads.add(c.sha)
    for (const n of c.prs) row.prs.add(n)
    ciChecks.set(c.check, row)
  }

  // Phases: flow job nodes and gate checks, each source's shares within itself.
  const phaseOf = (
    source: Phase['source'],
    groups: Map<string, { n: number; failed: number; durations: number[] }>,
  ) => {
    const rows = [...groups.entries()].map(([name, g]) => {
      const s = summarize(g.durations)
      return {
        source,
        name,
        n: g.n,
        failed: g.failed,
        avg: s.avg,
        p50: s.p50,
        p90: s.p90,
        totalMs: g.durations.reduce((a, b) => a + b, 0),
        share: 0,
      }
    })
    const total = rows.reduce((t, r) => t + r.totalMs, 0)
    for (const r of rows) r.share = total > 0 ? r.totalMs / total : 0
    return rows
  }
  const nodeGroups = new Map<string, { n: number; failed: number; durations: number[] }>()
  for (const n of facts.nodes) {
    if (!inP(n.endedAt)) continue
    const g = nodeGroups.get(n.name) ?? { n: 0, failed: 0, durations: [] }
    g.n++
    if (n.failed) g.failed++
    g.durations.push(Math.max(0, n.endedAt - n.startedAt))
    nodeGroups.set(n.name, g)
  }
  const phases = [...phaseOf('flow', nodeGroups), ...phaseOf('gate', gatePhase)].sort((a, b) => b.totalMs - a.totalMs)

  // Parked and cancelled flow runs that ended in the period, by reason.
  const parked = new Map<string, { flow: string; reason: string; n: number }>()
  for (const f of facts.flows) {
    if ((f.state !== 'parked' && f.state !== 'cancelled') || !inP(f.endedAt ?? f.startedAt)) continue
    const reason = parkReason(f.reason, f.state)
    const row = parked.get(`${f.flow}|${reason}`) ?? { flow: f.flow, reason, n: 0 }
    row.n++
    parked.set(`${f.flow}|${reason}`, row)
  }

  const leadTime = Object.fromEntries((Object.keys(lead) as LeadKey[]).map((k) => [k, summarize(lead[k])])) as Record<
    LeadKey,
    Summary
  >
  const per = (n: number, d: number) => (d === 0 ? null : n / d)
  const openNow = facts.prs.filter((p) => p.state === 'open').length
  const conflictStarts = facts.prs.map((p) => p.conflictedAt).filter((t): t is number => t !== null)
  const flowStarts = facts.flows.map((f) => f.startedAt)
  return {
    since,
    until,
    timeZone,
    tasks: {
      worked: worked.size,
      started,
      startedRuns: periodFlows.length,
      outcomes,
      successRate: per(outcomes.done ?? 0, ended),
    },
    prs: {
      opened,
      merged,
      open: openNow,
      byTeam: [...teams.values()]
        .map((t) => ({ ...t, tasks: t.tasks.size }))
        .filter((t) => t.tasks + t.opened + t.merged > 0)
        .sort((a, b) => b.merged - a.merged || b.opened - a.opened || a.team.localeCompare(b.team)),
    },
    leadTime,
    ship: summarize([]),
    prep,
    phases,
    conflicts: {
      prs: conflictList.length,
      episodes,
      list: conflictList.sort((a, b) => b.total - a.total || b.lastAt - a.lastAt),
    },
    errors: {
      byClass: [...errorClasses.values()].sort((a, b) => b.n - a.n),
      byCiCheck: [...ciChecks.values()]
        .map((c) => ({ check: c.check, rounds: c.heads.size, prs: c.prs.size }))
        .sort((a, b) => b.rounds - a.rounds),
      byGateStep: [...gateSteps.values()].filter((s) => s.failed > 0).sort((a, b) => b.failed - a.failed),
      top: [...errorTexts.values()].sort((a, b) => b.n - a.n || b.lastAt - a.lastAt),
      total: errorsTotal,
    },
    bottlenecks: {
      queueWait: Object.fromEntries([...waits.entries()].map(([k, v]) => [k, summarize(v)])),
      roundsPerPr: {
        prs: corrected.length,
        avg: corrected.length ? corrected.reduce((t, r) => t + r.rounds, 0) / corrected.length : null,
        max: Math.max(0, ...roundsPerMerged.map((r) => r.rounds)),
        firstPass: roundsPerMerged.length - corrected.length,
        merged: roundsPerMerged.length,
        top: [...corrected].sort((a, b) => b.rounds - a.rounds).slice(0, 8),
      },
      parkedByReason: [...parked.values()].sort((a, b) => b.n - a.n),
      stages: (['cardToPr', 'prToReady', 'readyToMerge'] as const).map((k) => ({
        stage: k,
        p50: leadTime[k].p50,
        n: leadTime[k].n,
      })),
      capacity,
    },
    spend: {
      usd,
      byAgent: [...agents.values()].sort((a, b) => b.usd - a.usd),
      perMergedPr: merged === 0 ? null : usd / merged,
      perTask: worked.size === 0 ? null : usd / worked.size,
    },
    perDay: [...perDay.values()],
    waits: {
      unit: weekly ? 'week' : 'day',
      buckets: [...waitBuckets.values()].map((w) =>
        w.n === 0
          ? w
          : {
              start: w.start,
              n: w.n,
              cardToPr: Math.round(w.cardToPr / w.n),
              prToReady: Math.round(w.prToReady / w.n),
              readyToMerge: Math.round(w.readyToMerge / w.n),
            },
      ),
    },
    histogram: {
      edges: [...HIST_EDGES],
      cardToMerge: histogram(lead.cardToMerge),
      prToMerge: histogram(lead.prToMerge),
    },
    sources: {
      runsSince: flowStarts.length ? Math.min(...flowStarts) : null,
      usageSince: facts.usageSince,
      conflictSince: conflictStarts.length ? Math.min(...conflictStarts) : null,
      facts: facts.prs.length,
      factsFromGithub: facts.prs.filter((p) => p.openedAt !== null).length,
      workRuns: 0,
      workRunsWithImplement: 0,
    },
  }
}

/**
 * The headline numbers of a period, flat, so the screen can compare two periods and the goals read the same values.
 * Ratios per PR divide by the PRs opened in the period; money per PR by the PRs merged. null = nothing to divide.
 */
export function kpisOf(s: DeliveryStats): Record<string, number | null> {
  const per = (n: number, d: number) => (d === 0 ? null : n / d)
  const rpp = s.bottlenecks.roundsPerPr
  return {
    tasksWorked: s.tasks.worked,
    prsOpened: s.prs.opened,
    prsMerged: s.prs.merged,
    prsOpenAtEnd: s.prs.open,
    cardToMergeP50: s.leadTime.cardToMerge.p50,
    cardToMergeP90: s.leadTime.cardToMerge.p90,
    cardToPrP50: s.leadTime.cardToPr.p50,
    prToReadyP50: s.leadTime.prToReady.p50,
    readyToMergeP50: s.leadTime.readyToMerge.p50,
    prToMergeP50: s.leadTime.prToMerge.p50,
    roundsPerPr: rpp.avg,
    rounds: s.perDay.reduce((n, d) => n + d.rounds, 0),
    firstPassRate: per(rpp.firstPass, rpp.merged),
    conflicts: s.conflicts.episodes,
    conflictsPerPr: per(s.conflicts.episodes, s.prs.opened),
    errors: s.errors.total,
    errorsPerPr: per(s.errors.total, s.prs.opened),
    successRate: s.tasks.successRate,
    usd: s.spend.usd,
    usdPerMergedPr: s.spend.perMergedPr,
    usdPerTask: s.spend.perTask,
    prepFailRate: per(s.prep.failed, s.prep.attempts),
  }
}

/** The report of the period plus the headline numbers of it and of the period just before, with the goals evaluated. */
export function deliveryReport(
  ctx: TenantCtx,
  projectKey: string,
  q: { days?: number; since?: number; until?: number },
): Promise<DeliveryReport> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const tenant = await trx
      .selectFrom('tenants')
      .select('timezone')
      .where('id', '=', ctx.tenantId)
      .executeTakeFirstOrThrow()
    const { since, until } = periodOf(q, Date.now(), tenant.timezone)
    const prevSince = since - (until - since)
    const facts = await loadFacts(trx, project.id, prevSince - DAY_MS, until)
    const cur = deliveryStats(facts, since, until, tenant.timezone)
    const prev = deliveryStats(facts, prevSince, since, tenant.timezone)
    const kpis = kpisOf(cur)
    const previousKpis = kpisOf(prev)
    const goals = evaluateGoals(await readGoals(trx, project.id), kpis, previousKpis)
    const partial = cur.sources.runsSince === null || cur.sources.runsSince > prevSince
    return { ...cur, kpis, previous: { since: prevSince, until: since, partial, kpis: previousKpis }, goals }
  })
}
