import { sql } from 'kysely'
import { fail } from '../errors/error.ts'
import { type Ctx, findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { isUuid } from '../runs/view.ts'

// Fluxo (P5-T80, P5-T81): cx-env's `GET /api/flow/*` and `/api/stats/{run,flow}` (src/flow, src/ui/detail-stats.ts
// @7d69dd2) read off DevRounds' flow runs, so the web draws the V1 Fluxo home and Execuções screens from the same
// shapes (epoch ms, cx-env's words). Where DevRounds differs:
// - A run is running, done, parked or cancelled. "Precisam de você" is a parked run no newer run of its task and flow
//   took over (a superseded one is history); its park reason is the run's error. DevRounds has no approval node, so a
//   run never awaits approval, and no child runs.
// - A run's id is its uuid; a job's too. The web shows the first 4 characters.
// - Agents are the agent job types; one is "desligado" while a person holds its budget (0055_budget_hold). Queues
//   have no firing alerts here (0), only a person's pause. Proposals are the convention sets waiting for a decision
//   and the open agent proposals (F-0060).
//   `alerts` are the project's open alerts (alerts/service.ts, F-0058).
// - RAM: DevRounds keeps a run's peak private bytes, not a series, so `samples` is empty and the RAM sparklines read
//   "sem dados"; the peak, CPU (cpu seconds over the run's wall time) and queue wait are the run's own.
// - The despacho pause is the project's (0064_dispatch_pause): claim_run, the model batch tick and placeable.ts hold
//   every queued run of the project while it is set, as a paused queue holds its own.

const DAY_MS = 86_400_000
const ms = (d: Date | string | null | undefined): number | null =>
  d === null || d === undefined ? null : new Date(d).getTime()
const MIB = 1024 * 1024

/** Nearest-rank quantile (cx-env detail-stats.ts): with tens of rows an interpolated p90 invents a duration. */
export function quantile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length))) - 1] as number
}

export type DayBucket = { start: number; counts: Record<string, number> }

/** `days` rolling 24 h buckets ending at `now`, oldest first (cx-env dayBuckets: the daemon knows no time zone). */
function dayBuckets<T>(items: readonly T[], at: (x: T) => number, keyOf: (x: T) => string, now: number, days: number) {
  const start = now - days * DAY_MS
  const out: DayBucket[] = Array.from({ length: days }, (_, i) => ({ start: start + i * DAY_MS, counts: {} }))
  for (const x of items) {
    const t = at(x)
    if (t < start || t >= now + 1) continue
    const b = out[Math.min(days - 1, Math.floor((t - start) / DAY_MS))] as DayBucket
    const k = keyOf(x)
    b.counts[k] = (b.counts[k] ?? 0) + 1
  }
  return out
}

export type FluxoRunCard = {
  id: string
  flow: string
  status: string
  updatedAt: number
  input: Record<string, unknown>
  outcome: string | null
  error: string | null
}

type RunRow = {
  id: string
  flow_key: string
  flow_id: string
  task: string
  state: string
  input: unknown
  reason: string | null
  created_by: string
  started_at: Date
  ended_at: Date | null
}

function runRows(trx: Trx, projectId: string) {
  return trx
    .selectFrom('flow_runs as r')
    .innerJoin('tasks as t', 't.id', 'r.task_id')
    .select([
      'r.id',
      'r.flow_key',
      'r.flow_id',
      't.key as task',
      'r.state',
      'r.input',
      'r.reason',
      'r.created_by',
      'r.started_at',
      'r.ended_at',
    ])
    .where('r.project_id', '=', projectId)
}

/** The run's subject as cx-env's input: its TAG (the task) and, when the flow got one, its pull request number. */
function inputOf(row: RunRow): Record<string, unknown> {
  const input = (row.input ?? {}) as Record<string, unknown>
  const pr = Number(input.pr ?? input.pull_request)
  return { ...(Number.isInteger(pr) && pr > 0 ? { pr } : {}), tag: row.task }
}

/** When each run last moved: its end, else its newest node run's start, else its own start. */
async function lastMoves(trx: Trx, ids: string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map()
  const rows = await trx
    .selectFrom('flow_node_runs')
    .select(['flow_run_id', sql<Date>`max(greatest(started_at, coalesce(ended_at, started_at)))`.as('at')])
    .where('flow_run_id', 'in', ids)
    .groupBy('flow_run_id')
    .execute()
  return new Map(rows.map((r) => [r.flow_run_id, ms(r.at) as number]))
}

async function cards(trx: Trx, rows: RunRow[]): Promise<FluxoRunCard[]> {
  const moved = await lastMoves(
    trx,
    rows.filter((r) => r.ended_at === null).map((r) => r.id),
  )
  return rows
    .map((r) => ({
      id: r.id,
      flow: r.flow_key,
      status: r.state,
      updatedAt: ms(r.ended_at) ?? Math.max(moved.get(r.id) ?? 0, ms(r.started_at) as number),
      input: inputOf(r),
      outcome: null,
      error: r.state === 'parked' || r.state === 'cancelled' ? r.reason : null,
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

/** The parked runs that are the newest run of their task and flow: the ones still waiting on a person. */
async function attentionRows(trx: Trx, projectId: string): Promise<RunRow[]> {
  return (await runRows(trx, projectId)
    .where('r.state', '=', 'parked')
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('flow_runs as n')
            .select('n.id')
            .whereRef('n.task_id', '=', 'r.task_id')
            .whereRef('n.flow_key', '=', 'r.flow_key')
            .whereRef('n.started_at', '>', 'r.started_at'),
        ),
      ),
    )
    .orderBy('r.started_at', 'desc')
    .limit(100)
    .execute()) as RunRow[]
}

const startOfAgents = (trx: Trx, projectId: string) =>
  trx
    .selectFrom('job_types as jt')
    .select(['jt.id', 'jt.key'])
    .where('jt.project_id', '=', projectId)
    .where('jt.agent', 'is not', null)

export type FluxoOverview = {
  attention: FluxoRunCard[]
  running: FluxoRunCard[]
  proposalsOpen: number
  queues: Array<{ key: string; queued: number; firing: number; state: 'active' | 'paused' }>
  agents: Array<{ agent: string; killed: boolean; tokens24h: number }>
  globalKill: boolean
  alerts: Array<{ id: string; rule: string; title: string }>
  alertsPaused: boolean
  triggers: { total: number; paused: number }
  dispatchPaused: string | null
}

/** Open proposals: convention versions waiting for a decision and open agent proposals (F-0060). */
async function openProposals(trx: Trx, projectId: string): Promise<number> {
  const row = await trx
    .selectNoFrom((eb) => [
      eb
        .selectFrom('convention_sets')
        .select((e) => e.fn.countAll<string>().as('n'))
        .where('project_id', '=', projectId)
        .where('state', '=', 'proposed')
        .as('versions'),
      eb
        .selectFrom('agent_proposals')
        .select((e) => e.fn.countAll<string>().as('n'))
        .where('project_id', '=', projectId)
        .where('status', '=', 'open')
        .as('agents'),
    ])
    .executeTakeFirstOrThrow()
  return Number(row.versions) + Number(row.agents)
}

/** The Fluxo home's counts (cx-env `GET /api/flow/overview`). */
export function fluxoOverview(ctx: TenantCtx, projectKey: string): Promise<FluxoOverview> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const since = new Date(Date.now() - DAY_MS)
    const [attention, running, proposals, queues, queued, agents, held, tokens, triggers, paused, alerts] =
      await Promise.all([
        attentionRows(trx, project.id),
        runRows(trx, project.id).where('r.state', '=', 'running').orderBy('r.started_at', 'desc').limit(100).execute(),
        openProposals(trx, project.id),
        trx
          .selectFrom('queues')
          .select(['id', 'key', 'paused'])
          .where('project_id', '=', project.id)
          .orderBy('key')
          .execute(),
        trx
          .selectFrom('runs as r')
          .innerJoin('jobs as j', 'j.id', 'r.job_id')
          .select(['j.queue_id', (e) => e.fn.countAll<string>().as('n')])
          .where('r.project_id', '=', project.id)
          .where('r.state', '=', 'queued')
          .groupBy('j.queue_id')
          .execute(),
        startOfAgents(trx, project.id).orderBy('jt.key').execute(),
        trx
          .selectFrom('agent_budgets')
          .select('job_type_id')
          .where('project_id', '=', project.id)
          .where('held', '=', true)
          .where('job_type_id', 'is not', null)
          .execute(),
        trx
          .selectFrom('runs')
          .select([
            'job_type_id',
            sql<string>`coalesce(sum(coalesce(tokens_in, 0) + coalesce(tokens_out, 0) + coalesce(tokens_cache_read, 0) + coalesce(tokens_cache_write, 0)), 0)`.as(
              'tokens',
            ),
          ])
          .where('project_id', '=', project.id)
          .where('queued_at', '>=', since)
          .groupBy('job_type_id')
          .execute(),
        trx.selectFrom('triggers').select('enabled').where('project_id', '=', project.id).execute(),
        trx
          .selectFrom('projects')
          .select('dispatch_paused_reason')
          .where('id', '=', project.id)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom('alerts')
          .select(['id', 'rule', 'title'])
          .where('project_id', '=', project.id)
          .where('resolved_at', 'is', null)
          .orderBy('opened_at', 'desc')
          .execute(),
      ])
    const queuedOf = new Map(queued.map((q) => [q.queue_id, Number(q.n)]))
    const heldIds = new Set(held.map((h) => h.job_type_id))
    const tokensOf = new Map(tokens.map((t) => [t.job_type_id, Number(t.tokens)]))
    return {
      attention: await cards(trx, attention),
      running: await cards(trx, running as RunRow[]),
      proposalsOpen: proposals,
      queues: queues.map((q) => ({
        key: q.key,
        queued: queuedOf.get(q.id) ?? 0,
        firing: 0,
        state: q.paused ? 'paused' : 'active',
      })),
      agents: agents.map((a) => ({ agent: a.key, killed: heldIds.has(a.id), tokens24h: tokensOf.get(a.id) ?? 0 })),
      globalKill: false,
      alerts,
      alertsPaused: false,
      triggers: { total: triggers.length, paused: triggers.filter((t) => !t.enabled).length },
      dispatchPaused: paused.dispatch_paused_reason,
    }
  })
}

export type FluxoDigest = {
  totals: { done: number; parked: number; needsAttention: number; cancelled: number }
  prs: string[]
  agents: Array<{ agent: string; tokens: number; usd: number }>
  failures: Array<{ class: string; n: number }>
  proposalsOpen: number
  alerts: { opened: number }
}

/** The last 24 h (cx-env `GET /api/flow/digest`): runs that ended, open pull requests, agent spend, failure classes. */
export function fluxoDigest(ctx: TenantCtx, projectKey: string): Promise<{ digest: FluxoDigest; sentAt: null }> {
  return run(ctx, (trx) => digestOf(trx, projectKey))
}

async function digestOf(trx: Trx, projectKey: string): Promise<{ digest: FluxoDigest; sentAt: null }> {
  const project = await findProject(trx, projectKey)
  const since = new Date(Date.now() - DAY_MS)
  const [ended, prs, spend, failures, proposals, opened] = await Promise.all([
    trx
      .selectFrom('flow_runs')
      .select(['state', (e) => e.fn.countAll<string>().as('n')])
      .where('project_id', '=', project.id)
      .where('ended_at', '>=', since)
      .groupBy('state')
      .execute(),
    trx
      .selectFrom('pull_requests')
      .select(['number', 'title'])
      .where('project_id', '=', project.id)
      .where('state', '=', 'open')
      .orderBy('number')
      .execute(),
    trx
      .selectFrom('runs as r')
      .innerJoin('job_types as jt', 'jt.id', 'r.job_type_id')
      .select([
        'jt.key',
        sql<string>`coalesce(sum(coalesce(r.tokens_in, 0) + coalesce(r.tokens_out, 0) + coalesce(r.tokens_cache_read, 0) + coalesce(r.tokens_cache_write, 0)), 0)`.as(
          'tokens',
        ),
        sql<string>`coalesce(sum(r.cost_usd), 0)`.as('usd'),
      ])
      .where('r.project_id', '=', project.id)
      .where('r.finished_at', '>=', since)
      .where('jt.agent', 'is not', null)
      .groupBy('jt.key')
      .orderBy('jt.key')
      .execute(),
    trx
      .selectFrom('runs')
      .select(['failure_class', (e) => e.fn.countAll<string>().as('n')])
      .where('project_id', '=', project.id)
      .where('finished_at', '>=', since)
      .where('failure_class', 'is not', null)
      .groupBy('failure_class')
      .execute(),
    openProposals(trx, project.id),
    trx
      .selectFrom('alerts')
      .select((e) => e.fn.countAll<string>().as('n'))
      .where('project_id', '=', project.id)
      .where('opened_at', '>=', since)
      .executeTakeFirstOrThrow(),
  ])
  const count = (state: string) => Number(ended.find((e) => e.state === state)?.n ?? 0)
  return {
    digest: {
      totals: { done: count('done'), parked: count('parked'), needsAttention: 0, cancelled: count('cancelled') },
      prs: prs.map((p) => `#${p.number}${p.title ? ` ${p.title}` : ''}`),
      agents: spend.map((s) => ({ agent: s.key, tokens: Number(s.tokens), usd: Number(s.usd) })),
      failures: failures
        .map((f) => ({ class: f.failure_class as string, n: Number(f.n) }))
        .sort((a, b) => b.n - a.n || a.class.localeCompare(b.class)),
      proposalsOpen: proposals,
      alerts: { opened: Number(opened.n) },
    },
    sentAt: null,
  }
}

/** The digest's lines as the push body (cx-env flowDigestLines' first three: runs, pull requests, spend). */
export async function digestMessage(ctx: TenantCtx, projectKey: string) {
  const { digest } = await run(ctx, (trx) => digestOf(trx, projectKey))
  const stopped = digest.totals.parked + digest.totals.needsAttention
  const tokens = digest.agents.reduce((s, a) => s + a.tokens, 0)
  const usd = digest.agents.reduce((s, a) => s + a.usd, 0)
  return {
    title: 'Resumo das últimas 24 h',
    body: [
      `${digest.totals.done} concluída${digest.totals.done === 1 ? '' : 's'} · ${stopped} parada${stopped === 1 ? '' : 's'}`,
      `${digest.prs.length} PR${digest.prs.length === 1 ? '' : 's'} aberta${digest.prs.length === 1 ? '' : 's'}`,
      `${tokens.toLocaleString('pt-BR')} tokens · US$ ${usd.toFixed(2).replace('.', ',')}`,
    ].join('\n'),
    url: '#flow',
    tag: 'flow-digest',
  }
}

/** Execuções (cx-env `GET /api/flow/runs?status=`): `statuses` comma-separated, cx-env's words; none = every run. */
export function fluxoRuns(ctx: TenantCtx, projectKey: string, statuses = ''): Promise<{ runs: FluxoRunCard[] }> {
  // cx-env's "Paradas" asks for parked and needs_attention; DevRounds has only parked.
  const wanted = [...new Set(statuses.split(',').filter((s) => ['running', 'done', 'parked', 'cancelled'].includes(s)))]
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    if (wanted.length === 1 && wanted[0] === 'parked')
      return { runs: await cards(trx, await attentionRows(trx, project.id)) }
    let query = runRows(trx, project.id).orderBy('r.started_at', 'desc').limit(200)
    if (statuses !== '') {
      if (wanted.length === 0) return { runs: [] }
      query = query.where('r.state', 'in', wanted as Array<'running' | 'done' | 'parked' | 'cancelled'>)
    }
    return { runs: await cards(trx, (await query.execute()) as RunRow[]) }
  })
}

export type FluxoStep = {
  id: string
  seq: number
  node: string
  type: string
  status: string
  // The label the node left with (null while open): the Esteira overlay follows the edge of it.
  outcome: string | null
  attempt: number
  failureClass: string | null
  jobId: string | null
  startedAt: number
  endedAt: number | null
  output: unknown
  error: string | null
}

export type FluxoRunDetail = {
  run: {
    id: string
    flow: string
    flowVersion: string
    status: string
    actor: string
    createdAt: number
    endedAt: number | null
    node: string | null
    outcome: string | null
    error: string | null
    input: Record<string, unknown>
    parentRunId: null
  }
  steps: FluxoStep[]
  awaitingApproval: false
  children: []
  supersededBy: { id: string; status: string } | null
}

// A join or race is the block around its branches, not a step (as the Atividade's trace.ts).
const BLOCK_KINDS = ['join', 'race'] as const

/** A node run as cx-env's step status: open → running; else done, failed or cancelled from its outcome and job. */
export function stepStatus(kind: string, outcome: string | null, ended: boolean, jobState: string | null): string {
  if (!ended) return 'running'
  if (outcome === 'cancelled' || outcome === 'stopped' || outcome === 'skipped') return 'cancelled'
  if (jobState === 'stopped' || jobState === 'skipped') return 'cancelled'
  if (jobState === 'failed' || kind === 'park' || /^(fail|failed|red|error|timeout)$/.test(outcome ?? ''))
    return 'failed'
  return 'done'
}

/** Who started the run, as cx-env's actor: `human` for a person, `agent:<name>` for an agent member. */
async function actorOf(trx: Trx, memberId: string): Promise<string> {
  const m = await trx.selectFrom('members').select(['kind', 'name']).where('id', '=', memberId).executeTakeFirst()
  if (!m) return memberId
  return m.kind === 'human' ? 'human' : `agent:${m.name}`
}

/** One run with its steps (cx-env `GET /api/flow/runs/:id`); another project's or tenant's run answers DR201. */
export function fluxoRun(ctx: TenantCtx, projectKey: string, id: string): Promise<FluxoRunDetail> {
  if (!isUuid(id)) fail('DR201', { kind: 'flow run', key: id })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const row = (await runRows(trx, project.id).where('r.id', '=', id).executeTakeFirst()) as RunRow | undefined
    if (!row) return fail('DR201', { kind: 'flow run', key: id })
    const nodes = await trx
      .selectFrom('flow_node_runs as n')
      .leftJoin('jobs as j', 'j.id', 'n.job_id')
      .leftJoin('job_types as jt', 'jt.id', 'j.job_type_id')
      .select([
        'n.id',
        'n.seq',
        'n.node',
        'n.kind',
        'n.outcome',
        'n.data',
        'n.job_id',
        'n.started_at',
        'n.ended_at',
        'j.state as job_state',
        sql<boolean>`jt.agent is not null`.as('agent'),
      ])
      .where('n.flow_run_id', '=', id)
      .where('n.kind', 'not in', BLOCK_KINDS)
      .orderBy('n.seq')
      .execute()
    const jobIds = [...new Set(nodes.flatMap((n) => (n.job_id ? [n.job_id] : [])))]
    const attempts =
      jobIds.length === 0
        ? []
        : await trx
            .selectFrom('runs')
            .select(['job_id', 'attempt', 'failure_class', 'failure_summary'])
            .where('job_id', 'in', jobIds)
            .orderBy('attempt')
            .execute()
    const lastOf = new Map(attempts.map((a) => [a.job_id, a]))
    const [version, actor, newer] = await Promise.all([
      trx.selectFrom('flows').select('version').where('id', '=', row.flow_id).executeTakeFirst(),
      actorOf(trx, row.created_by),
      trx
        .selectFrom('flow_runs as n')
        .innerJoin('flow_runs as r', (j) =>
          j.onRef('r.task_id', '=', 'n.task_id').onRef('r.flow_key', '=', 'n.flow_key'),
        )
        .select(['n.id', 'n.state'])
        .where('r.id', '=', id)
        .whereRef('n.started_at', '>', 'r.started_at')
        .orderBy('n.started_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
    ])
    const steps: FluxoStep[] = nodes.map((n, i) => {
      const last = n.job_id ? lastOf.get(n.job_id) : undefined
      const data = (n.data ?? {}) as Record<string, unknown>
      const reason = typeof data.reason === 'string' ? data.reason : null
      return {
        id: n.id,
        seq: i + 1,
        node: n.node,
        type: n.kind === 'job' ? (n.agent ? 'agent' : 'shell') : n.kind,
        status: stepStatus(n.kind, n.outcome, n.ended_at !== null, n.job_state),
        outcome: n.outcome,
        attempt: last ? Number(last.attempt) : 1,
        failureClass: last?.failure_class ?? null,
        jobId: n.job_id,
        startedAt: ms(n.started_at) as number,
        endedAt: ms(n.ended_at),
        output: n.data ?? null,
        error: last?.failure_summary ?? (n.kind === 'park' ? reason : null),
      }
    })
    const open = steps.filter((s) => s.endedAt === null).at(-1)
    return {
      run: {
        id: row.id,
        flow: row.flow_key,
        flowVersion: version ? `v${version.version}` : '–',
        status: row.state,
        actor,
        createdAt: ms(row.started_at) as number,
        endedAt: ms(row.ended_at),
        node: row.state === 'running' ? (open?.node ?? null) : null,
        outcome: null,
        error: row.state === 'parked' || row.state === 'cancelled' ? row.reason : null,
        input: inputOf(row),
        parentRunId: null,
      },
      steps,
      awaitingApproval: false,
      children: [],
      supersededBy: newer ? { id: newer.id, status: newer.state } : null,
    }
  })
}

export type FluxoJobInsight = {
  jobId: string
  state: string | null
  queue: string | null
  attempts: number | null
  failureClass: string | null
  waitMs: number | null
  peakRssMb: number | null
  meanCpuPct: number | null
  samples: Array<[number, number]>
}

/** The jobs a run's steps ran (cx-env `GET /api/stats/run/:id`): their last attempt's queue wait, RAM peak and CPU. */
export function fluxoRunStats(
  ctx: TenantCtx,
  projectKey: string,
  id: string,
): Promise<{ runId: string; jobs: FluxoJobInsight[] }> {
  if (!isUuid(id)) fail('DR201', { kind: 'flow run', key: id })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const fr = await trx
      .selectFrom('flow_runs')
      .select('id')
      .where('id', '=', id)
      .where('project_id', '=', project.id)
      .executeTakeFirst()
    if (!fr) return fail('DR201', { kind: 'flow run', key: id })
    const jobs = await trx
      .selectFrom('flow_node_runs as n')
      .innerJoin('jobs as j', 'j.id', 'n.job_id')
      .innerJoin('queues as q', 'q.id', 'j.queue_id')
      .select(['j.id', 'j.state', 'q.key as queue'])
      .distinct()
      .where('n.flow_run_id', '=', id)
      .execute()
    const ids = jobs.map((j) => j.id)
    const attempts =
      ids.length === 0
        ? []
        : await trx
            .selectFrom('runs')
            .select([
              'job_id',
              'attempt',
              'failure_class',
              'queued_at',
              'started_at',
              'finished_at',
              'peak_private_bytes',
              'cpu_seconds',
            ])
            .where('job_id', 'in', ids)
            .orderBy('attempt')
            .execute()
    const now = Date.now()
    return {
      runId: id,
      jobs: jobs
        .map((j) => {
          const mine = attempts.filter((a) => a.job_id === j.id)
          const last = mine.at(-1)
          const started = ms(last?.started_at)
          const queuedAt = ms(last?.queued_at)
          const wall = started === null ? null : (ms(last?.finished_at) ?? now) - started
          return {
            jobId: j.id,
            state: j.state,
            queue: j.queue,
            attempts: mine.length === 0 ? null : mine.length,
            failureClass: last?.failure_class ?? null,
            waitMs: started !== null && queuedAt !== null ? Math.max(0, started - queuedAt) : null,
            peakRssMb:
              last?.peak_private_bytes === null || last === undefined ? null : Number(last.peak_private_bytes) / MIB,
            meanCpuPct:
              last?.cpu_seconds === null || last === undefined || wall === null || wall <= 0
                ? null
                : Math.round(((Number(last.cpu_seconds) * 1000) / wall) * 1000) / 10,
            samples: [] as Array<[number, number]>,
            first: ms(mine[0]?.queued_at) ?? 0,
          }
        })
        .sort((a, b) => a.first - b.first)
        .map(({ first: _first, ...j }) => j),
    }
  })
}

export type FluxoFlowStats = {
  flow: string
  days: number
  total: number
  successRate: number | null
  p50Ms: number | null
  p90Ms: number | null
  perDay: DayBucket[]
  durationPerDay: Array<number | null>
}

/** One flow's last `days` (cx-env `GET /api/stats/flow/:flow`): runs per day by status, success, duration quantiles. */
export function fluxoFlowStats(ctx: TenantCtx, projectKey: string, flow: string, days = 14): Promise<FluxoFlowStats> {
  const window = Math.min(Math.max(Math.trunc(days), 1), 90)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const now = Date.now()
    const rows = await trx
      .selectFrom('flow_runs')
      .select(['id', 'state', 'started_at', 'ended_at'])
      .where('project_id', '=', project.id)
      .where('flow_key', '=', flow)
      .where('started_at', '>=', new Date(now - window * DAY_MS))
      .execute()
    const ended = rows.filter((r) => r.state !== 'running')
    const done = rows.filter((r) => r.state === 'done' && r.ended_at !== null)
    const dur = new Map(done.map((r) => [r.id, (ms(r.ended_at) as number) - (ms(r.started_at) as number)]))
    const perDayDone = dayBuckets(
      done,
      (r) => ms(r.ended_at) as number,
      (r) => r.id,
      now,
      window,
    )
    return {
      flow,
      days: window,
      total: rows.length,
      successRate: ended.length === 0 ? null : done.length / ended.length,
      p50Ms: quantile([...dur.values()], 0.5),
      p90Ms: quantile([...dur.values()], 0.9),
      perDay: dayBuckets(
        rows,
        (r) => ms(r.started_at) as number,
        (r) => r.state,
        now,
        window,
      ),
      durationPerDay: perDayDone.map((b) =>
        quantile(
          Object.keys(b.counts).map((k) => dur.get(k) as number),
          0.5,
        ),
      ),
    }
  })
}

/**
 * Pauses or resumes the project's despacho: while paused no queued run of the project is placed (claim_run, the model
 * batch tick, placeable.ts); runs already placed go on. A human member's (DR453). The web pauses in one click, so
 * without a `reason` the card says who paused it (cx-env asked for one in a modal; DevRounds keeps who and when).
 */
export async function setDispatchPaused(
  ctx: Ctx,
  projectKey: string,
  paused: boolean,
  reason: string | undefined,
): Promise<{ dispatchPaused: string | null }> {
  if (ctx.actor.kind !== 'human') fail('DR453', { action: paused ? 'pause dispatch' : 'resume dispatch' })
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey, { lock: true })
    const who = await trx.selectFrom('members').select('name').where('id', '=', ctx.actor.id).executeTakeFirst()
    const why = (reason?.trim() || `pausado por ${who?.name ?? 'uma pessoa'}`).slice(0, 300)
    await trx
      .updateTable('projects')
      .set(
        paused
          ? { dispatch_paused_reason: why, dispatch_paused_by: ctx.actor.id, dispatch_paused_at: new Date() }
          : { dispatch_paused_reason: null, dispatch_paused_by: null, dispatch_paused_at: null },
      )
      .where('id', '=', project.id)
      .execute()
    return { dispatchPaused: paused ? why : null }
  })
}
