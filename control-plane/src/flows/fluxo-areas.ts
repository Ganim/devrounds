import { sql } from 'kysely'
import { type VersionSummary, versionList, versionView } from '../conventions/service.ts'
import type { ConventionSetState } from '../db/schema.ts'
import { setBudget } from '../engines/agent-runtime/budgets.ts'
import { fail } from '../errors/error.ts'
import { PUSH_PAUSE_PREF, pushPauseOf } from '../notifications/push.ts'
import { type Ctx, findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { getPref, setPref } from '../prefs/service.ts'

// The Fluxo areas of the V1 page (P5-T110 Filas, P5-T84 Agentes): cx-env's `GET /api/flow/queues[/<q>]` and
// `/api/flow/agents[/<a>]` (src/ui/flow-routes.ts @7d69dd2) read off DevRounds' queues, runs and agent job types, in
// cx-env's shapes (epoch ms, its state words). Where DevRounds differs:
// - A queue item is a job of the queue, seen through its newest run: queued, offered or admitted ("assigned"), running,
//   finished ("done"), failed or orphaned ("parked": ended with a failure, a person may retry it), stopped or skipped
//   ("cancelled"). "Paradas" counts the jobs that failed in the last 24 h: DevRounds keeps no parked state.
// - Queues have no alert rules (`alerts` empty) and no definition versions (`version` null). Draining is an action,
//   not a state, so a queue is active or paused.
// - An agent is an agent job type; "desligado" is a person's hold on its budget (0055_budget_hold), which keeps queued
//   runs waiting and never kills one in flight. "Desligar todos" holds every agent job type, so there is no separate
//   global switch (`globalKill` null). The papel is the agent's runtime.

const DAY_MS = 86_400_000
const ms = (d: Date | string | null | undefined): number | null =>
  d === null || d === undefined ? null : new Date(d).getTime()
const ITEMS = 50
const USAGE = 20

type ItemState = 'queued' | 'assigned' | 'running' | 'done' | 'parked' | 'cancelled'
const ITEM_STATE: Record<string, ItemState> = {
  queued: 'queued',
  offered: 'assigned',
  admitted: 'assigned',
  running: 'running',
  finished: 'done',
  failed: 'parked',
  orphaned: 'parked',
  stopped: 'cancelled',
  skipped: 'cancelled',
}

export type FluxoQueueCard = {
  queue: string
  state: 'active' | 'paused'
  counts: { queued: number; parked: number }
  active: number
  alerts: Array<{ rule: string; value: number; gt: number; firing: boolean }>
}

async function queueCards(trx: Trx, projectId: string, key?: string): Promise<FluxoQueueCard[]> {
  const since = new Date(Date.now() - DAY_MS)
  const { rows } = await sql<{ key: string; paused: boolean; queued: string; active: string; parked: string }>`
    select q.key, q.paused,
      (select count(*) from runs r join jobs j on j.id = r.job_id where j.queue_id = q.id and r.state = 'queued') as queued,
      (select count(*) from runs r join jobs j on j.id = r.job_id
        where j.queue_id = q.id and r.state in ('offered', 'admitted', 'running')) as active,
      (select count(*) from jobs j where j.queue_id = q.id and j.state = 'failed'
        and exists (select 1 from runs r where r.job_id = j.id and r.finished_at >= ${since})) as parked
    from queues q
    where q.project_id = ${projectId} ${key === undefined ? sql`` : sql`and q.key = ${key}`}
    order by q.priority desc, q.key`.execute(trx)
  return rows.map((q) => ({
    queue: q.key,
    state: q.paused ? 'paused' : 'active',
    counts: { queued: Number(q.queued), parked: Number(q.parked) },
    active: Number(q.active),
    alerts: [],
  }))
}

/** The project's queues (cx-env `queue_stats`): state, counts and the despacho pause. */
export function fluxoQueues(
  ctx: TenantCtx,
  projectKey: string,
): Promise<{ queues: FluxoQueueCard[]; dispatchPaused: string | null }> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const [queues, paused] = await Promise.all([
      queueCards(trx, project.id),
      trx
        .selectFrom('projects')
        .select('dispatch_paused_reason')
        .where('id', '=', project.id)
        .executeTakeFirstOrThrow(),
    ])
    return { queues, dispatchPaused: paused.dispatch_paused_reason }
  })
}

export type FluxoQueueItem = {
  id: string
  title: string
  tag: string | null
  state: ItemState
  createdAt: number
  waitReason: string | null
}

export type FluxoQueue = {
  queue: string
  version: string | null
  stats: (FluxoQueueCard & { oldestWaitSec: number | null }) | null
  items: FluxoQueueItem[]
}

/** One queue (cx-env `queue_get` + `queue_items`): its counts, the oldest wait and its newest jobs. */
export function fluxoQueue(ctx: TenantCtx, projectKey: string, key: string): Promise<FluxoQueue> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const [card] = await queueCards(trx, project.id, key)
    if (!card) fail('DR201', { kind: 'queue', key })
    const now = Date.now()
    const [oldest, rows, paused] = await Promise.all([
      trx
        .selectFrom('runs as r')
        .innerJoin('jobs as j', 'j.id', 'r.job_id')
        .innerJoin('queues as q', 'q.id', 'j.queue_id')
        .select(sql<Date | null>`min(greatest(r.queued_at, r.not_before))`.as('at'))
        .where('q.project_id', '=', project.id)
        .where('q.key', '=', key)
        .where('r.state', '=', 'queued')
        .where('r.not_before', '<=', new Date(now))
        .executeTakeFirst(),
      trx
        .selectFrom('jobs as j')
        .innerJoin('queues as q', 'q.id', 'j.queue_id')
        .innerJoin('job_types as jt', 'jt.id', 'j.job_type_id')
        .leftJoin('tasks as t', 't.id', 'j.task_id')
        .innerJoinLateral(
          (eb) =>
            eb
              .selectFrom('runs as r')
              .select(['r.id', 'r.state', 'r.not_before'])
              .whereRef('r.job_id', '=', 'j.id')
              .orderBy('r.attempt', 'desc')
              .limit(1)
              .as('last'),
          (join) => join.onTrue(),
        )
        .select(['last.id', 'last.state', 'last.not_before', 'jt.key as jobType', 't.key as tag', 'j.created_at'])
        .where('q.project_id', '=', project.id)
        .where('q.key', '=', key)
        .orderBy('j.created_at', 'desc')
        .limit(ITEMS)
        .execute(),
      trx
        .selectFrom('projects')
        .select('dispatch_paused_reason')
        .where('id', '=', project.id)
        .executeTakeFirstOrThrow(),
    ])
    const waitReason = (state: string, notBefore: Date) => {
      if (state !== 'queued') return null
      if (card.state === 'paused') return 'a fila está pausada'
      if (paused.dispatch_paused_reason) return 'o despacho está pausado'
      if ((ms(notBefore) as number) > now) return 'esperando a próxima tentativa'
      return null
    }
    const oldestAt = ms(oldest?.at)
    return {
      queue: key,
      version: null,
      stats: { ...card, oldestWaitSec: oldestAt === null ? null : Math.max(0, Math.round((now - oldestAt) / 1000)) },
      items: rows.map((r) => ({
        id: r.id,
        title: r.tag ? `${r.jobType} · ${r.tag}` : r.jobType,
        tag: r.tag,
        state: ITEM_STATE[r.state] ?? 'queued',
        createdAt: ms(r.created_at) as number,
        waitReason: waitReason(r.state, r.not_before),
      })),
    }
  })
}

// ---------- Agentes ----------

export type FluxoAgentBudget = { tokensPerDay?: number; usdPerDay?: number; usdPerRun?: number }
type Spend = { tokens: number; usd: number; attempts: number }
export type FluxoAgentKill = { actor: string; reason: string; at: number }

export type FluxoAgentCard = {
  name: string
  enabled: true
  kill: FluxoAgentKill | null
  live: number
  last24h: Spend
  budget: FluxoAgentBudget | null
}

const TOKENS = sql<string>`coalesce(sum(coalesce(r.tokens_in, 0) + coalesce(r.tokens_out, 0) + coalesce(r.tokens_cache_read, 0) + coalesce(r.tokens_cache_write, 0)), 0)`

async function agentCards(trx: Trx, projectId: string, name?: string) {
  const since = new Date(Date.now() - DAY_MS)
  const types = await trx
    .selectFrom('job_types as jt')
    .leftJoin('agent_budgets as b', (join) =>
      join.onRef('b.job_type_id', '=', 'jt.id').on('b.project_id', '=', projectId),
    )
    .leftJoin('members as m', 'm.id', 'b.updated_by')
    .select([
      'jt.id',
      'jt.key',
      'jt.agent',
      'b.held',
      'b.tokens_per_day',
      'b.usd_per_day',
      'b.usd_per_run',
      'b.updated_at',
      'm.name as heldBy',
    ])
    .where('jt.project_id', '=', projectId)
    .where('jt.agent', 'is not', null)
    .$if(name !== undefined, (q) => q.where('jt.key', '=', name as string))
    .orderBy('jt.key')
    .execute()
  const ids = types.map((t) => t.id)
  const [spend, live] =
    ids.length === 0
      ? [[], []]
      : await Promise.all([
          trx
            .selectFrom('runs as r')
            .select([
              'r.job_type_id',
              TOKENS.as('tokens'),
              sql<string>`coalesce(sum(r.cost_usd), 0)`.as('usd'),
              (e) => e.fn.countAll<string>().as('attempts'),
            ])
            .where('r.job_type_id', 'in', ids)
            .where('r.queued_at', '>=', since)
            .groupBy('r.job_type_id')
            .execute(),
          trx
            .selectFrom('runs as r')
            .select(['r.job_type_id', (e) => e.fn.countAll<string>().as('n')])
            .where('r.job_type_id', 'in', ids)
            .where('r.state', 'in', ['offered', 'admitted', 'running'])
            .groupBy('r.job_type_id')
            .execute(),
        ])
  const spendOf = new Map(spend.map((s) => [s.job_type_id, s]))
  const liveOf = new Map(live.map((l) => [l.job_type_id, Number(l.n)]))
  return types.map((t) => {
    const s = spendOf.get(t.id)
    const budget: FluxoAgentBudget = {
      ...(t.tokens_per_day === null || t.tokens_per_day === undefined
        ? {}
        : { tokensPerDay: Number(t.tokens_per_day) }),
      ...(t.usd_per_day === null || t.usd_per_day === undefined ? {} : { usdPerDay: Number(t.usd_per_day) }),
      ...(t.usd_per_run === null || t.usd_per_run === undefined ? {} : { usdPerRun: Number(t.usd_per_run) }),
    }
    const card: FluxoAgentCard = {
      name: t.key,
      enabled: true,
      kill: t.held ? { actor: t.heldBy ?? 'human', reason: 'orçamento retido', at: ms(t.updated_at) as number } : null,
      live: liveOf.get(t.id) ?? 0,
      last24h: { tokens: Number(s?.tokens ?? 0), usd: Number(s?.usd ?? 0), attempts: Number(s?.attempts ?? 0) },
      budget: Object.keys(budget).length === 0 ? null : budget,
    }
    return { id: t.id, agent: t.agent as { runtime?: string; model?: string } | null, card }
  })
}

/** The project's agents (cx-env `agent_list`). */
export function fluxoAgents(
  ctx: TenantCtx,
  projectKey: string,
): Promise<{ agents: FluxoAgentCard[]; globalKill: null }> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    return { agents: (await agentCards(trx, project.id)).map((a) => a.card), globalKill: null }
  })
}

export type FluxoAgent = FluxoAgentCard & {
  definition: { role: string; model: string | null; budget: FluxoAgentBudget | null }
  globalKill: null
  daily: Array<{ day: string; tokens: number; usd: number; attempts: number }>
  usage: Array<{ id: string; at: number; tokens: number; costUsd: number | null; runId: string | null }>
}

/** One agent (cx-env `agent_show`): definition, hold, 24 h spend, the last 7 days and its last attempts. */
export function fluxoAgent(ctx: TenantCtx, projectKey: string, name: string): Promise<FluxoAgent> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const [one] = await agentCards(trx, project.id, name)
    if (!one) fail('DR201', { kind: 'agent', key: name })
    const { rows: daily } = await sql<{ day: string; tokens: string; usd: string; attempts: string }>`
      select to_char(r.queued_at at time zone t.timezone, 'YYYY-MM-DD') as day,
        ${TOKENS} as tokens, coalesce(sum(r.cost_usd), 0) as usd, count(*) as attempts
      from runs r join tenants t on t.id = r.tenant_id
      where r.job_type_id = ${one.id} and r.queued_at >= now() - interval '7 days'
      group by 1 order by 1 desc`.execute(trx)
    const usage = await trx
      .selectFrom('runs as r')
      .leftJoin('flow_node_runs as n', 'n.job_id', 'r.job_id')
      .select([
        'r.id',
        'r.queued_at',
        'r.cost_usd',
        'n.flow_run_id',
        sql<string>`coalesce(r.tokens_in, 0) + coalesce(r.tokens_out, 0) + coalesce(r.tokens_cache_read, 0) + coalesce(r.tokens_cache_write, 0)`.as(
          'tokens',
        ),
      ])
      .where('r.job_type_id', '=', one.id)
      .orderBy('r.queued_at', 'desc')
      .limit(USAGE)
      .execute()
    return {
      ...one.card,
      definition: { role: one.agent?.runtime ?? 'agente', model: one.agent?.model ?? null, budget: one.card.budget },
      globalKill: null,
      daily: daily.map((d) => ({
        day: d.day,
        tokens: Number(d.tokens),
        usd: Number(d.usd),
        attempts: Number(d.attempts),
      })),
      usage: usage.map((u) => ({
        id: u.id,
        at: ms(u.queued_at) as number,
        tokens: Number(u.tokens),
        costUsd: u.cost_usd === null ? null : Number(u.cost_usd),
        runId: u.flow_run_id,
      })),
    }
  })
}

/**
 * Desligar / Religar (cx-env `agent kill|lift`): holds or releases the budget of one agent job type, or of every one
 * (`_all`), keeping its caps. A human member's (setBudget, DR453).
 */
export async function setAgentHeld(
  ctx: Ctx,
  projectKey: string,
  name: string,
  held: boolean,
): Promise<{ held: boolean }> {
  const agents = await run(ctx, async (trx) => agentCards(trx, (await findProject(trx, projectKey)).id))
  const targets = name === '_all' ? agents : agents.filter((a) => a.card.name === name)
  if (targets.length === 0 && name !== '_all') fail('DR201', { kind: 'agent', key: name })
  for (const a of targets) {
    const b = a.card.budget
    await setBudget(ctx, {
      projectKey,
      jobType: a.card.name,
      usdPerDay: b?.usdPerDay ?? null,
      tokensPerDay: b?.tokensPerDay ?? null,
      usdPerRun: b?.usdPerRun ?? null,
      held,
    })
  }
  return { held }
}

// Propostas (P5-T85): cx-env's `proposal_list|show` read off the project's convention versions, the one kind of
// proposal DevRounds keeps. A version is "open" while proposed, "applied" once active (or later superseded) and
// "dismissed" once rejected or withdrawn; its id is the version number, its agent the member who proposed it.
export type FluxoProposalStatus = 'open' | 'applied' | 'dismissed'
const PROPOSAL_STATUS: Record<ConventionSetState, FluxoProposalStatus> = {
  proposed: 'open',
  active: 'applied',
  superseded: 'applied',
  rejected: 'dismissed',
  withdrawn: 'dismissed',
}
const PROPOSALS = 50

export type FluxoProposalCard = {
  id: number
  title: string
  status: FluxoProposalStatus
  agent: string
  kind: 'definition'
  at: number
}

export type FluxoProposal = FluxoProposalCard & {
  task: string
  runId: null
  decidedBy: string | null
  decidedAt: number | null
  decision: string | null
  body: unknown
}

const proposalCard = (v: VersionSummary): FluxoProposalCard => ({
  id: v.version,
  title: `Convenções v${v.version}`,
  status: PROPOSAL_STATUS[v.state],
  agent: v.proposedBy,
  kind: 'definition',
  at: ms(v.proposedAt) as number,
})

/** The newest proposals, only the open ones unless `status` is `all`. */
export async function fluxoProposals(
  ctx: TenantCtx,
  projectKey: string,
  status: 'open' | 'all',
): Promise<{ proposals: FluxoProposalCard[] }> {
  const cards = (await versionList(ctx, projectKey, PROPOSALS)).map(proposalCard)
  return { proposals: status === 'all' ? cards : cards.filter((p) => p.status === 'open') }
}

/** One proposal with its document; a version of another project answers DR201 kind `conventions`. */
export async function fluxoProposal(ctx: TenantCtx, projectKey: string, id: string): Promise<FluxoProposal> {
  const v = await versionView(ctx, projectKey, id)
  return {
    ...proposalCard(v),
    task: v.task,
    runId: null,
    decidedBy: v.decidedBy,
    decidedAt: ms(v.decidedAt),
    decision: v.reason,
    body: v.document,
  }
}

// Alertas (P5-T86): cx-env's `GET /api/flow/alerts` and `/api/flow/activity`. DevRounds has no alert rules (the push
// loop sends the dock's sources, notifications/loop.ts), so `alerts` is empty. The devices are the calling member's
// web push subscriptions, "Envio" their own pause in the project (push.paused), and the activity what agent members
// did to the plan.
export type FluxoDevice = {
  id: string
  label: string
  service: string
  lastError: string | null
  lastOkAt: number | null
  prefs: null
}

export type FluxoAlerts = { paused: { by: string; reason: string } | null; alerts: never[]; devices: FluxoDevice[] }

const serviceOf = (endpoint: string) => {
  try {
    return new URL(endpoint).host
  } catch {
    return ''
  }
}

export async function fluxoAlerts(ctx: Ctx, projectKey: string): Promise<FluxoAlerts> {
  const pause = pushPauseOf((await getPref(ctx, projectKey, PUSH_PAUSE_PREF)).value)
  const rows = await run(ctx, (trx) =>
    trx
      .selectFrom('push_subscriptions')
      .select(['id', 'label', 'endpoint', 'last_ok_at', 'failures'])
      .where('member_id', '=', ctx.actor.id)
      .orderBy('created_at')
      .execute(),
  )
  return {
    paused: pause ? { by: pause.by, reason: pause.reason } : null,
    alerts: [],
    devices: rows.map((d) => ({
      id: d.id,
      label: d.label,
      service: serviceOf(d.endpoint),
      lastError: d.failures > 0 ? `${d.failures} falha(s) seguidas` : null,
      lastOkAt: ms(d.last_ok_at),
      prefs: null,
    })),
  }
}

/** Pausar / Retomar alertas: the calling member's pause in the project; pausing needs a reason (DR104). */
export async function setAlertsPaused(
  ctx: Ctx,
  projectKey: string,
  on: boolean,
  reason: string | undefined,
): Promise<{ paused: boolean }> {
  if (!on) {
    await setPref(ctx, projectKey, PUSH_PAUSE_PREF, null)
    return { paused: false }
  }
  const why = reason?.trim()
  if (!why) fail('DR104')
  const me = await run(ctx, (trx) =>
    trx.selectFrom('members').select('name').where('id', '=', ctx.actor.id).executeTakeFirstOrThrow(),
  )
  await setPref(ctx, projectKey, PUSH_PAUSE_PREF, { reason: why, by: me.name, at: Date.now() })
  return { paused: true }
}

const ACTIVITY = 50

export type FluxoActivityRow = { id: string; at: number; actor: string; action: string; kind: string; name: string }

/** What agent members did to the plan, newest first (cx-env `audit_recent` with actors=agents). */
export function fluxoActivity(ctx: TenantCtx, projectKey: string): Promise<{ audit: FluxoActivityRow[] }> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const rows = await trx
      .selectFrom('plan_events as e')
      .innerJoin('members as m', 'm.id', 'e.actor_id')
      .leftJoin('tasks as t', 't.id', 'e.task_id')
      .leftJoin('phases as p', 'p.id', 'e.phase_id')
      .select(['e.id', 'e.at', 'e.kind', 'm.name as actor', 't.key as task', 'p.key as phase'])
      .where('e.project_id', '=', project.id)
      .where('m.kind', '=', 'agent')
      .orderBy('e.at', 'desc')
      .limit(ACTIVITY)
      .execute()
    return {
      audit: rows.map((r) => ({
        id: r.id,
        at: ms(r.at) as number,
        actor: `agent:${r.actor}`,
        action: r.kind,
        kind: r.task ? 'task' : r.phase ? 'phase' : 'project',
        name: r.task ?? r.phase ?? projectKey,
      })),
    }
  })
}
