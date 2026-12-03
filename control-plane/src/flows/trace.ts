import { fail } from '../errors/error.ts'
import { findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { isUuid } from '../runs/view.ts'

// Atividade (P5-T55): cx-env's Rastro (`GET /api/trace/*`, src/trace @7d69dd2) read off DevRounds' flow runs. A flow
// run is cx-env's pipeline run (its flow key is the pipeline: `task-to-pr`, `pr-round`, `patrol`…), its node runs are
// the steps, and the token counts are the sums of the agent runs of each node's job (runs.tokens_*, filled at
// RunFinished). The shapes are cx-env's (times in epoch ms), so the web vendors its formatters unchanged
// (web/src/features/runs/trace-format.ts). What DevRounds has no source for reads zero: subagent tokens (a run's
// usage already includes them) and tokens outside every step (a session belongs to one node's job).

export type TokenSum = { input: number; output: number; cacheRead: number; cacheWrite: number }

export type TraceStep = {
  id: string
  name: string
  startedAt: number
  endedAt: number | null
  status: 'ok' | 'fail' | 'abort' | 'skipped' | null
  exitCode: number | null
  detail: string | null
  tokens: TokenSum
  subagentTokens: TokenSum
}

export type TraceRun = {
  run: {
    id: string
    tag: string
    pipeline: string
    mode: string
    branch: string | null
    startedAt: number
    endedAt: number | null
  }
  status: string
  lastActivityAt: number
  lastSignalAt: number
  endAt: number
  sessions: string[]
  sessionUsage: Array<{ sessionId: string; output: number; subagentOutput: number; subagents: number }>
  steps: TraceStep[]
  unattributed: TokenSum
  total: TokenSum
}

export type TraceRunSummary = {
  id: string
  tag: string
  pipeline: string
  mode: string
  status: string
  runStatus: string
  taskStatus: string
  chainStatus: string | null
  startedAt: number
  lastSignalAt: number
  durationMs: number
  total: TokenSum
  stepCount: number
  sessionCount: number
}

export type TraceStepStat = {
  pipeline: string
  step: string
  n: number
  p50Ms: number | null
  p90Ms: number | null
  failRate: number
  meanOutput: number
  meanInput: number
}

const ZERO: TokenSum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const add = (a: TokenSum, b: TokenSum): TokenSum => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
})
const ms = (d: Date | string | null): number | null => (d === null ? null : new Date(d).getTime())
// A join or race is the block around its branches, not a step of its own (cx-env steps are what a run did).
const STEP_KINDS_LEFT_OUT = ['join', 'race'] as const

/** A node run's outcome as a cx-env step status (null while it is open). */
function stepStatus(
  kind: string,
  outcome: string | null,
  ended: boolean,
  runState: string | null,
): TraceStep['status'] {
  if (!ended) return null
  if (outcome === 'cancelled' || outcome === 'stopped' || runState === 'stopped') return 'abort'
  if (outcome === 'skipped' || runState === 'skipped') return 'skipped'
  if (runState === 'failed' || kind === 'park' || /^(fail|failed|red|error|timeout)$/.test(outcome ?? '')) return 'fail'
  return 'ok'
}

/**
 * What the run itself did (cx-env RunTrace.status): running; done → `shipped` when its task has a pull request that is
 * not closed, else `done` (DevRounds' word: a flow can finish without a pull request); parked → `paused` (it waits on
 * a person); cancelled → `aborted`.
 */
function runStatus(state: string, shipped: boolean): string {
  if (state === 'running') return 'running'
  if (state === 'parked') return 'paused'
  if (state === 'cancelled') return 'aborted'
  return shipped ? 'shipped' : 'done'
}

type Row = {
  id: string
  flow_key: string
  task: string
  state: string
  input: unknown
  started_at: Date
  ended_at: Date | null
}

async function nodeRows(trx: Trx, ids: string[]) {
  if (ids.length === 0) return []
  return trx
    .selectFrom('flow_node_runs as n')
    .select([
      'n.id',
      'n.flow_run_id',
      'n.node',
      'n.kind',
      'n.outcome',
      'n.data',
      'n.job_id',
      'n.started_at',
      'n.ended_at',
    ])
    .where('n.flow_run_id', 'in', ids)
    .where('n.kind', 'not in', STEP_KINDS_LEFT_OUT)
    .orderBy('n.seq')
    .execute()
}

/** Per job: the summed tokens of its agent runs, the last attempt's state and exit code, its sessions. */
async function jobFacts(trx: Trx, jobIds: string[]) {
  const facts = new Map<
    string,
    {
      tokens: TokenSum
      state: string | null
      exitCode: number | null
      failure: string | null
      sessions: string[]
      lastAt: number | null
    }
  >()
  if (jobIds.length === 0) return facts
  const runs = await trx
    .selectFrom('runs')
    .select([
      'job_id',
      'attempt',
      'state',
      'exit_code',
      'failure_summary',
      'tokens_in',
      'tokens_out',
      'tokens_cache_read',
      'tokens_cache_write',
      'finished_at',
    ])
    .where('job_id', 'in', jobIds)
    .orderBy('attempt')
    .execute()
  for (const r of runs) {
    const f = facts.get(r.job_id) ?? {
      tokens: ZERO,
      state: null,
      exitCode: null,
      failure: null,
      sessions: [],
      lastAt: null,
    }
    f.tokens = add(f.tokens, {
      input: Number(r.tokens_in ?? 0),
      output: Number(r.tokens_out ?? 0),
      cacheRead: Number(r.tokens_cache_read ?? 0),
      cacheWrite: Number(r.tokens_cache_write ?? 0),
    })
    f.state = r.state
    f.exitCode = r.exit_code === null ? null : Number(r.exit_code)
    f.failure = r.failure_summary
    f.lastAt = Math.max(f.lastAt ?? 0, ms(r.finished_at) ?? 0) || f.lastAt
    facts.set(r.job_id, f)
  }
  const sessions = await trx
    .selectFrom('sessions')
    .select(['id', 'job_id', 'state_at'])
    .where('job_id', 'in', jobIds)
    .orderBy('created_at')
    .execute()
  for (const s of sessions) {
    const f = facts.get(s.job_id) ?? {
      tokens: ZERO,
      state: null,
      exitCode: null,
      failure: null,
      sessions: [],
      lastAt: null,
    }
    f.sessions.push(s.id)
    f.lastAt = Math.max(f.lastAt ?? 0, ms(s.state_at) ?? 0)
    facts.set(s.job_id, f)
  }
  return facts
}

/** The flow runs as cx-env RunTraces, in the order given. */
async function traces(trx: Trx, projectId: string, rows: Row[], now: number): Promise<Map<string, TraceRun>> {
  const nodes = await nodeRows(
    trx,
    rows.map((r) => r.id),
  )
  const facts = await jobFacts(trx, [...new Set(nodes.flatMap((n) => (n.job_id ? [n.job_id] : [])))])
  const tasks = [...new Set(rows.map((r) => r.task))]
  const prTasks = new Set(
    tasks.length === 0
      ? []
      : (
          await trx
            .selectFrom('pull_requests as p')
            .innerJoin('tasks as t', 't.id', 'p.task_id')
            .select('t.key')
            .where('p.project_id', '=', projectId)
            .where('p.state', '!=', 'closed')
            .where('t.key', 'in', tasks)
            .execute()
        ).map((p) => p.key),
  )
  const out = new Map<string, TraceRun>()
  for (const r of rows) {
    const mine = nodes.filter((n) => n.flow_run_id === r.id)
    const started = ms(r.started_at) as number
    const ended = ms(r.ended_at)
    const steps: TraceStep[] = mine.map((n) => {
      const f = n.job_id ? facts.get(n.job_id) : undefined
      const data = (n.data ?? {}) as Record<string, unknown>
      const reason = typeof data.reason === 'string' ? data.reason : null
      return {
        id: n.id,
        name: n.node,
        startedAt: ms(n.started_at) as number,
        endedAt: ms(n.ended_at),
        status: stepStatus(n.kind, n.outcome, n.ended_at !== null, f?.state ?? null),
        exitCode: f?.exitCode ?? null,
        detail: f?.failure ?? reason,
        tokens: f?.tokens ?? ZERO,
        subagentTokens: ZERO,
      }
    })
    const lastActivityAt = Math.max(started, ended ?? 0, ...steps.map((s) => Math.max(s.startedAt, s.endedAt ?? 0)))
    const sessions: string[] = []
    const sessionUsage: TraceRun['sessionUsage'] = []
    let lastSignalAt = lastActivityAt
    for (const n of mine) {
      const f = n.job_id ? facts.get(n.job_id) : undefined
      if (!f) continue
      lastSignalAt = Math.max(lastSignalAt, f.lastAt ?? 0)
      for (const id of f.sessions) {
        if (sessions.includes(id)) continue
        sessions.push(id)
        // A job's usage is its agent runs'; it goes to its first session, the one the run spoke through.
        sessionUsage.push({
          sessionId: id,
          output: f.sessions[0] === id ? f.tokens.output : 0,
          subagentOutput: 0,
          subagents: 0,
        })
      }
    }
    const input = (r.input ?? {}) as Record<string, unknown>
    out.set(r.id, {
      run: {
        id: r.id,
        tag: r.task,
        pipeline: r.flow_key,
        mode: 'flow',
        branch: typeof input.branch === 'string' ? input.branch : null,
        startedAt: started,
        endedAt: ended,
      },
      status: runStatus(r.state, prTasks.has(r.task)),
      lastActivityAt,
      lastSignalAt,
      endAt: ended ?? now,
      sessions,
      sessionUsage,
      steps,
      unattributed: ZERO,
      total: steps.reduce((sum, s) => add(sum, s.tokens), ZERO),
    })
  }
  return out
}

function flowRunRows(trx: Trx, projectId: string) {
  return trx
    .selectFrom('flow_runs as r')
    .innerJoin('tasks as t', 't.id', 'r.task_id')
    .select(['r.id', 'r.flow_key', 't.key as task', 'r.state', 'r.input', 'r.started_at', 'r.ended_at'])
    .where('r.project_id', '=', projectId)
}

/**
 * The Atividade list (cx-env `GET /api/trace/runs`): the project's flow runs, newest first, of one flow (`pipeline`) or
 * task (`tag`) when asked; `limit` at most 200. The task status is cx-env's deriveTaskStatus reduced to what DevRounds
 * knows: a run with a newer run of the same task and flow is `superseded` (with where that newest one got to), else
 * its own status.
 */
export function traceRuns(
  ctx: TenantCtx,
  projectKey: string,
  o: { pipeline?: string; tag?: string; limit?: number } = {},
): Promise<{ runs: TraceRunSummary[] }> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    let query = flowRunRows(trx, project.id)
      .orderBy('r.started_at', 'desc')
      .orderBy('r.id', 'desc')
      .limit(Math.min(o.limit ?? 50, 200))
    if (o.pipeline) query = query.where('r.flow_key', '=', o.pipeline)
    if (o.tag) query = query.where('t.key', '=', o.tag)
    const rows = (await query.execute()) as Row[]
    const now = Date.now()
    const all = await traces(trx, project.id, rows, now)
    // Newest first, so the first of a task+flow pair is its latest run.
    const latest = new Map<string, string>()
    for (const r of rows) if (!latest.has(`${r.task}\n${r.flow_key}`)) latest.set(`${r.task}\n${r.flow_key}`, r.id)
    return {
      runs: rows.map((r) => {
        const t = all.get(r.id) as TraceRun
        const newest = latest.get(`${r.task}\n${r.flow_key}`) as string
        const chain = newest === r.id ? null : (all.get(newest)?.status ?? null)
        return {
          id: r.id,
          tag: r.task,
          pipeline: r.flow_key,
          mode: 'flow',
          status: t.status,
          runStatus: t.status,
          taskStatus: chain === null ? t.status : 'superseded',
          chainStatus: chain,
          startedAt: t.run.startedAt,
          lastSignalAt: t.lastSignalAt,
          durationMs: t.endAt - t.run.startedAt,
          total: t.total,
          stepCount: t.steps.length,
          sessionCount: t.sessions.length,
        }
      }),
    }
  })
}

/** One run's trace (cx-env `GET /api/trace/runs/:id`); another project's or tenant's run answers DR201. */
export function traceRun(ctx: TenantCtx, projectKey: string, id: string): Promise<TraceRun> {
  if (!isUuid(id)) fail('DR201', { kind: 'flow run', key: id })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = (await flowRunRows(trx, project.id).where('r.id', '=', id).executeTakeFirst()) as Row | undefined
    if (!row) return fail('DR201', { kind: 'flow run', key: id })
    return (await traces(trx, project.id, [row], Date.now())).get(id) as TraceRun
  })
}

const percentile = (sorted: number[], p: number): number | null =>
  sorted.length === 0 ? null : (sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] as number)

/**
 * Each flow node's time and tokens over the last `days` days (cx-env `GET /api/trace/stats`): ended node runs only,
 * p50/p90 of their duration, the share that failed or was stopped, mean output and input (cache included) tokens.
 */
export function traceStats(ctx: TenantCtx, projectKey: string, days = 7): Promise<{ stats: TraceStepStat[] }> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const since = new Date(Date.now() - Math.min(Math.max(days, 1), 90) * 86_400_000)
    const nodes = await trx
      .selectFrom('flow_node_runs as n')
      .innerJoin('flow_runs as r', 'r.id', 'n.flow_run_id')
      .select(['r.flow_key', 'n.node', 'n.kind', 'n.outcome', 'n.job_id', 'n.started_at', 'n.ended_at'])
      .where('r.project_id', '=', project.id)
      .where('n.started_at', '>=', since)
      .where('n.ended_at', 'is not', null)
      .where('n.kind', 'not in', STEP_KINDS_LEFT_OUT)
      .limit(20_000)
      .execute()
    const facts = await jobFacts(trx, [...new Set(nodes.flatMap((n) => (n.job_id ? [n.job_id] : [])))])
    const groups = new Map<
      string,
      { pipeline: string; step: string; ms: number[]; failed: number; out: number; in: number }
    >()
    for (const n of nodes) {
      const key = `${n.flow_key}\n${n.node}`
      const g = groups.get(key) ?? { pipeline: n.flow_key, step: n.node, ms: [], failed: 0, out: 0, in: 0 }
      const f = n.job_id ? facts.get(n.job_id) : undefined
      g.ms.push((ms(n.ended_at) as number) - (ms(n.started_at) as number))
      const status = stepStatus(n.kind, n.outcome, true, f?.state ?? null)
      if (status === 'fail' || status === 'abort') g.failed += 1
      g.out += f?.tokens.output ?? 0
      g.in += (f?.tokens.input ?? 0) + (f?.tokens.cacheRead ?? 0) + (f?.tokens.cacheWrite ?? 0)
      groups.set(key, g)
    }
    return {
      stats: [...groups.values()].map((g) => {
        const sorted = [...g.ms].sort((a, b) => a - b)
        return {
          pipeline: g.pipeline,
          step: g.step,
          n: sorted.length,
          p50Ms: percentile(sorted, 0.5),
          p90Ms: percentile(sorted, 0.9),
          failRate: g.failed / sorted.length,
          meanOutput: g.out / sorted.length,
          meanInput: g.in / sorted.length,
        }
      }),
    }
  })
}
