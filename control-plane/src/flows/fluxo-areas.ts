import { sql } from 'kysely'
import { type DevicePrefs, parsePrefs, prefsView } from '../alerts/prefs.ts'
import { type VersionSummary, versionList, versionView } from '../conventions/service.ts'
import type { AlertNotify, AlertSeverity, ConventionSetState } from '../db/schema.ts'
import { setBudget } from '../engines/agent-runtime/budgets.ts'
import { fail } from '../errors/error.ts'
import { PUSH_PAUSE_PREF, pushPauseOf } from '../notifications/push.ts'
import { type Ctx, findProject, run, type TenantCtx, type Trx } from '../planning/resolve.ts'
import { getPref, setPref } from '../prefs/service.ts'
import { isUuid } from '../runs/view.ts'
import type { FlowDocument } from './document.ts'
import { type FluxoFlowStats, fluxoFlowStats, quantile, stepStatus } from './fluxo.ts'

// The Fluxo areas of the V1 page (P5-T110 Filas, P5-T84 Agentes): cx-env's `GET /api/flow/queues[/<q>]` and
// `/api/flow/agents[/<a>]` (src/ui/flow-routes.ts @7d69dd2) read off DevRounds' queues, runs and agent job types, in
// cx-env's shapes (epoch ms, its state words). Where DevRounds differs:
// - A queue item is a job of the queue, seen through its newest run: queued, offered or admitted ("assigned"), running,
//   finished ("done"), failed or orphaned ("parked": ended with a failure, a person may retry it), stopped or skipped
//   ("cancelled"). "Paradas" counts the jobs that failed in the last 24 h: DevRounds keeps no parked state. Cancelar on
//   a parked item (F-0061) stops its failed job (cancelParkedItem), so it reads "cancelled" and leaves the count.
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
        .select([
          'last.id',
          'last.state',
          'last.not_before',
          'j.state as jobState',
          'jt.key as jobType',
          't.key as tag',
          'j.created_at',
        ])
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
        state: r.jobState === 'stopped' ? 'cancelled' : (ITEM_STATE[r.state] ?? 'queued'),
        createdAt: ms(r.created_at) as number,
        waitReason: waitReason(r.state, r.not_before),
      })),
    }
  })
}

/**
 * Cancelar on a parked item (cx-env `POST /api/flow/jobs/:id/cancel`): its job, failed, becomes stopped. The failure
 * already skipped its dependents and settled its gate and flow node, so only the queue's view changes; Tentar de novo
 * still requeues it. A queued item is cancelled by stopping its run (/runs/:id/stop).
 */
export function cancelParkedItem(ctx: Ctx, projectKey: string, runId: string): Promise<{ cancelled: true }> {
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const item = await trx
      .selectFrom('runs as r')
      .innerJoin('jobs as j', 'j.id', 'r.job_id')
      .select(['j.id as jobId', 'j.state'])
      .where('r.id', '=', runId)
      .where('j.project_id', '=', project.id)
      .forNoKeyUpdate('j')
      .executeTakeFirst()
    if (!item) fail('DR201', { kind: 'run', key: runId })
    // Only the newest run speaks for the item: an older failed attempt of a job that was retried is not parked.
    const newest = await trx
      .selectFrom('runs')
      .select('id')
      .where('job_id', '=', item.jobId)
      .orderBy('attempt', 'desc')
      .limit(1)
      .executeTakeFirstOrThrow()
    if (item.state !== 'failed' || newest.id !== runId) fail('DR351', { run: runId, state: item.state })
    await trx.updateTable('jobs').set({ state: 'stopped' }).where('id', '=', item.jobId).execute()
    return { cancelled: true as const }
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

// Propostas (P5-T85, F-0060): cx-env's `proposal_list|show` read off two kinds of proposal, newest first: the project's
// convention versions and the agent proposals (agent_proposals, flows/proposals.ts). A version is "open" while proposed,
// "applied" once active (or later superseded) and "dismissed" once rejected or withdrawn; its id is the version number,
// its agent the member who proposed it. An agent proposal's id is its uuid, `source` tells the web which actions decide
// it, and `runId` is the flow run it came from.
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
  id: number | string
  source: 'conventions' | 'agent'
  title: string
  status: FluxoProposalStatus
  agent: string
  kind: 'definition' | 'note'
  at: number
}

export type FluxoProposal = FluxoProposalCard & {
  task: string | null
  runId: string | null
  decidedBy: string | null
  decidedAt: number | null
  decision: string | null
  body: unknown
}

const agentProposalRows = (trx: Trx, projectId: string) =>
  trx
    .selectFrom('agent_proposals as p')
    .select(['p.id', 'p.title', 'p.status', 'p.agent', 'p.kind', 'p.created_at'])
    .where('p.project_id', '=', projectId)

const agentCard = (p: {
  id: string
  title: string
  status: FluxoProposalStatus
  agent: string
  kind: 'note' | 'definition'
  created_at: Date
}): FluxoProposalCard => ({
  id: p.id,
  source: 'agent',
  title: p.title,
  status: p.status,
  agent: p.agent,
  kind: p.kind,
  at: p.created_at.getTime(),
})

const proposalCard = (v: VersionSummary): FluxoProposalCard => ({
  id: v.version,
  source: 'conventions',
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
  const [versions, agents] = await Promise.all([
    versionList(ctx, projectKey, PROPOSALS),
    run(ctx, async (trx) =>
      agentProposalRows(trx, (await findProject(trx, projectKey)).id)
        .orderBy('p.created_at', 'desc')
        .limit(PROPOSALS)
        .execute(),
    ),
  ])
  const cards = [...versions.map(proposalCard), ...agents.map(agentCard)]
    .sort((a, b) => b.at - a.at)
    .slice(0, PROPOSALS)
  return { proposals: status === 'all' ? cards : cards.filter((p) => p.status === 'open') }
}

/** One proposal with its document: a version by its number, an agent proposal by its uuid; none answers DR201. */
export async function fluxoProposal(ctx: TenantCtx, projectKey: string, id: string): Promise<FluxoProposal> {
  if (!/^\d+$/.test(id)) {
    if (!isUuid(id)) return fail('DR201', { kind: 'proposal', key: id })
    const p = await run(ctx, async (trx) =>
      agentProposalRows(trx, (await findProject(trx, projectKey)).id)
        .leftJoin('members as d', 'd.id', 'p.decided_by')
        .select(['p.body', 'p.decided_at', 'p.decision', 'p.flow_run_id', 'd.name as decidedBy'])
        .where('p.id', '=', id)
        .executeTakeFirst(),
    )
    if (!p) return fail('DR201', { kind: 'proposal', key: id })
    return {
      ...agentCard(p),
      task: null,
      runId: p.flow_run_id,
      decidedBy: p.decidedBy,
      decidedAt: ms(p.decided_at),
      decision: p.decision,
      body: p.body,
    }
  }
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

// Alertas (P5-T86): cx-env's `GET /api/flow/alerts` and `/api/flow/activity`. `alerts` are the project's newest 50, open
// or resolved, that the alert loop opened (alerts/service.ts, F-0058). The devices are the calling member's web push
// subscriptions with their preferences (alerts/prefs.ts, F-0059), "Envio" their own pause in the project (push.paused),
// and the activity what agent members did to the plan.
export type FluxoDevice = {
  id: string
  label: string
  service: string
  lastError: string | null
  lastOkAt: number | null
  prefs: DevicePrefs | null
}

export type FluxoAlert = {
  id: string
  rule: string
  key: string
  severity: AlertSeverity
  title: string
  body: string | null
  url: string | null
  openedAt: number
  resolvedAt: number | null
  notify: AlertNotify | null
}

export type FluxoAlerts = {
  paused: { by: string; reason: string } | null
  alerts: FluxoAlert[]
  devices: FluxoDevice[]
}

const serviceOf = (endpoint: string) => {
  try {
    return new URL(endpoint).host
  } catch {
    return ''
  }
}

type DeviceRow = {
  id: string
  label: string
  endpoint: string
  last_ok_at: Date | null
  failures: number
  prefs: unknown
}

const deviceOf = (d: DeviceRow): FluxoDevice => ({
  id: d.id,
  label: d.label,
  service: serviceOf(d.endpoint),
  lastError: d.failures > 0 ? `${d.failures} falha(s) seguidas` : null,
  lastOkAt: ms(d.last_ok_at),
  prefs: prefsView(d.prefs),
})

export async function fluxoAlerts(ctx: Ctx, projectKey: string): Promise<FluxoAlerts> {
  const pause = pushPauseOf((await getPref(ctx, projectKey, PUSH_PAUSE_PREF)).value)
  const [rows, alerts] = await run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    return Promise.all([
      trx
        .selectFrom('push_subscriptions')
        .select(['id', 'label', 'endpoint', 'last_ok_at', 'failures', 'prefs'])
        .where('member_id', '=', ctx.actor.id)
        .orderBy('created_at')
        .execute(),
      trx
        .selectFrom('alerts')
        .selectAll()
        .where('project_id', '=', project.id)
        .orderBy('opened_at', 'desc')
        .orderBy('id')
        .limit(50)
        .execute(),
    ])
  })
  return {
    paused: pause ? { by: pause.by, reason: pause.reason } : null,
    alerts: alerts.map((a) => ({
      id: a.id,
      rule: a.rule,
      key: a.key,
      severity: a.severity,
      title: a.title,
      body: a.body,
      url: a.url,
      openedAt: a.opened_at.getTime(),
      resolvedAt: ms(a.resolved_at),
      notify: a.notify,
    })),
    devices: rows.map(deviceOf),
  }
}

/**
 * Preferências of one of the calling member's own devices (F-0059, cx-env `push_prefs`): the whole set is replaced,
 * never merged; another member's device reads as missing (DR201).
 */
export async function setDevicePrefs(ctx: Ctx, deviceId: string, raw: unknown): Promise<{ device: FluxoDevice }> {
  const prefs = parsePrefs(raw)
  const row = await run(ctx, (trx) =>
    trx
      .updateTable('push_subscriptions')
      .set({ prefs: JSON.stringify(prefs) })
      .where('id', '=', deviceId)
      .where('member_id', '=', ctx.actor.id)
      .returning(['id', 'label', 'endpoint', 'last_ok_at', 'failures', 'prefs'])
      .executeTakeFirst(),
  )
  if (!row) return fail('DR201', { kind: 'device', key: deviceId })
  return { device: deviceOf(row) }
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

// Definição (P5-T82): cx-env's `GET /api/stats/flow/:flow` for its definition screen, fluxoFlowStats plus the parts
// only that screen reads. The definition is the flow's newest version; a step fails as on the run detail (stepStatus);
// retentativas are a node's later visits and reruns. Changes are the flow's versions. Where DevRounds differs (F-0062):
// - A flow run keeps no outcome code, so `outcomes` derives one per run that ended other than done (runOutcome).
// - `failureClasses` counts the failure class of the job runs behind the failed steps, as cx-env counts its steps'.
// - Its triggers are the webhook triggers ("evento") and the flow schedules ("agenda") that start it.
// - A recent run's PR is the number its pull_request node linked, else an `input.pr` it was started with.
const RECENT = 10
const CHANGES = 20

export type FluxoFlowDefinition = FluxoFlowStats & {
  definition: { version: string; source: string; start: string; nodes: Array<{ name: string }> } | null
  byStatus: Record<string, number>
  nodes: Array<{
    node: string
    type: string
    n: number
    failed: number
    retries: number
    p50Ms: number | null
    p90Ms: number | null
  }>
  recent: Array<{
    id: string
    status: string
    pr: number | null
    tag: string | null
    createdAt: number
    durationMs: number | null
  }>
  byActor: Record<string, number>
  triggers: Array<{ name: string; type: 'event' | 'schedule'; status: 'active' | 'disabled' }>
  outcomes: Record<string, number>
  failureClasses: Record<string, number>
  changes: Array<{ action: string; version: string; at: number; actor: string; reason: null }>
}

const actorKey = (kind: string, name: string) => (kind === 'human' ? 'human' : `agent:${name}`)

function countBy(keys: string[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const k of keys) out[k] = (out[k] ?? 0) + 1
  return out
}

const spanMs = (start: Date | string, end: Date | string | null) =>
  end === null ? null : (ms(end) as number) - (ms(start) as number)

type Step = { kind: string; outcome: string | null; data: unknown; ended_at: Date | null }

/**
 * Why a run ended other than done, in cx-env's outcome words (flow-format.ts FLOW_OUTCOME): a person's cancel, a node
 * past its max_visits, an approval or map that was refused or ran out of time; any other park is "parked".
 */
function runOutcome(state: string, reason: string | null, steps: Step[]): string {
  if (state === 'cancelled') return 'cancelled'
  if (reason !== null && / reached max_visits /.test(reason)) return 'loop_limit'
  const last = steps
    .filter((s) => s.ended_at !== null)
    .sort((a, b) => (ms(b.ended_at) as number) - (ms(a.ended_at) as number))[0]
  return last?.outcome === 'rejected' || last?.outcome === 'timeout' ? last.outcome : state
}

/** The PR a run is about: the number its pull_request node linked, else a numeric `input.pr`. */
function prOf(steps: Step[], input: unknown): number | null {
  for (const s of steps) {
    const n = (s.data as { number?: unknown } | null)?.number
    if (s.kind === 'pull_request' && s.outcome !== 'failed' && typeof n === 'number') return n
  }
  const pr = Number((input as Record<string, unknown> | null)?.pr)
  return Number.isInteger(pr) && pr > 0 ? pr : null
}

/** One flow's definition screen; a flow with no version and no run in the window answers DR201. */
export async function fluxoFlowDefinition(
  ctx: TenantCtx,
  projectKey: string,
  flow: string,
  days = 14,
): Promise<FluxoFlowDefinition> {
  const stats = await fluxoFlowStats(ctx, projectKey, flow, days)
  return run(ctx, async (trx) => {
    const project = await findProject(trx, projectKey)
    const since = new Date(Date.now() - stats.days * DAY_MS)
    const versions = await trx
      .selectFrom('flows as f')
      .innerJoin('members as m', 'm.id', 'f.created_by')
      .select(['f.version', 'f.document', 'f.created_at', 'm.kind', 'm.name'])
      .where('f.project_id', '=', project.id)
      .where('f.key', '=', flow)
      .orderBy('f.version', 'desc')
      .limit(CHANGES)
      .execute()
    if (versions.length === 0 && stats.total === 0) fail('DR201', { kind: 'flow', key: flow })
    const runs = await trx
      .selectFrom('flow_runs as r')
      .innerJoin('members as m', 'm.id', 'r.created_by')
      .innerJoin('tasks as t', 't.id', 'r.task_id')
      .select([
        'r.id',
        'r.state',
        'r.reason',
        'r.input',
        'r.started_at',
        'r.ended_at',
        'm.kind',
        'm.name',
        't.key as task',
      ])
      .where('r.project_id', '=', project.id)
      .where('r.flow_key', '=', flow)
      .where('r.started_at', '>=', since)
      .orderBy('r.started_at', 'desc')
      .execute()
    const steps =
      runs.length === 0
        ? []
        : await trx
            .selectFrom('flow_node_runs as n')
            .leftJoin('jobs as j', 'j.id', 'n.job_id')
            .select([
              'n.flow_run_id',
              'n.node',
              'n.kind',
              'n.outcome',
              'n.data',
              'n.started_at',
              'n.ended_at',
              'n.visit',
              'n.rerun',
              'j.state',
              sql<
                string | null
              >`(select r.failure_class from runs r where r.job_id = j.id order by r.attempt desc limit 1)`.as(
                'failureClass',
              ),
            ])
            .where(
              'n.flow_run_id',
              'in',
              runs.map((r) => r.id),
            )
            .where('n.kind', 'not in', ['join', 'race'])
            .execute()
    const [triggers, schedules] = await Promise.all([
      trx
        .selectFrom('triggers')
        .select(['key', 'enabled'])
        .where('project_id', '=', project.id)
        .where('flow_key', '=', flow)
        .orderBy('key')
        .execute(),
      trx
        .selectFrom('schedules')
        .select(['key', 'enabled'])
        .where('project_id', '=', project.id)
        .where('flow_key', '=', flow)
        .orderBy('key')
        .execute(),
    ])
    const stepsOf = new Map<string, typeof steps>()
    for (const s of steps) stepsOf.set(s.flow_run_id, [...(stepsOf.get(s.flow_run_id) ?? []), s])
    const byNode = new Map<string, typeof steps>()
    for (const s of steps) byNode.set(s.node, [...(byNode.get(s.node) ?? []), s])
    const newest = versions[0]
    const doc = newest?.document as FlowDocument | undefined
    return {
      ...stats,
      definition:
        newest && doc
          ? {
              version: String(newest.version),
              source: 'DevRounds',
              start: doc.start,
              nodes: Object.keys(doc.nodes).map((name) => ({ name })),
            }
          : null,
      byStatus: countBy(runs.map((r) => r.state)),
      nodes: [...byNode].map(([node, list]) => {
        const durations = list.flatMap((s) => {
          const d = spanMs(s.started_at, s.ended_at)
          return d === null ? [] : [d]
        })
        return {
          node,
          type: list[0]?.kind ?? '',
          n: list.length,
          failed: list.filter((s) => stepStatus(s.kind, s.outcome, s.ended_at !== null, s.state) === 'failed').length,
          retries: list.filter((s) => s.visit > 1 || s.rerun > 0).length,
          p50Ms: quantile(durations, 0.5),
          p90Ms: quantile(durations, 0.9),
        }
      }),
      recent: runs.slice(0, RECENT).map((r) => ({
        id: r.id,
        status: r.state,
        pr: prOf(stepsOf.get(r.id) ?? [], r.input),
        tag: r.task,
        createdAt: ms(r.started_at) as number,
        durationMs: spanMs(r.started_at, r.ended_at),
      })),
      byActor: countBy(runs.map((r) => actorKey(r.kind, r.name))),
      triggers: [
        ...triggers.map((t) => ({ name: t.key, type: 'event' as const, enabled: t.enabled })),
        ...schedules.map((t) => ({ name: t.key, type: 'schedule' as const, enabled: t.enabled })),
      ].map(({ enabled, ...t }) => ({ ...t, status: enabled ? ('active' as const) : ('disabled' as const) })),
      outcomes: countBy(
        runs
          .filter((r) => r.state === 'parked' || r.state === 'cancelled')
          .map((r) => runOutcome(r.state, r.reason, stepsOf.get(r.id) ?? [])),
      ),
      failureClasses: countBy(
        steps.flatMap((s) =>
          s.failureClass !== null && stepStatus(s.kind, s.outcome, s.ended_at !== null, s.state) === 'failed'
            ? [s.failureClass]
            : [],
        ),
      ),
      changes: versions.map((v) => ({
        action: 'nova versão',
        version: String(v.version),
        at: ms(v.created_at) as number,
        actor: actorKey(v.kind, v.name),
        reason: null,
      })),
    }
  })
}
