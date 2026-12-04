import { sql } from 'kysely'
import type { AlertSeverity } from '../db/schema.ts'
import { fluxoAgents } from '../flows/fluxo-areas.ts'
import { systemView } from '../machines/system.ts'
import type { TenantCtx, Trx } from '../planning/resolve.ts'

// The alert rules (F-0058): cx-env's detectors (src/alerts/detectors.ts @44fc265) over DevRounds' data, one project at
// a time. Each returns what holds now; the loop (service.ts) opens, refreshes and resolves alerts from it.
// - run.attention: a flow run parked in the last 7 days that no newer run of its task and flow took over (Fluxo's
//   "Precisam de você").
// - agent.killed: a hold on an agent's budget, news when an agent member pulled it, digest-level when a person did.
// - agent.budget: an agent at 90 % or more of a daily cap over the last 24 h.
// - queue.stall: an active queue with runs waiting 30 min or more and none in flight, while dispatching runs.
// - daemon.health: a machine health check in red (machines/system-health.ts), Computador's "Saúde do motor".
// - agent.write: what agent members did to the plan in 24 h (plan_events), low.
// - proposal.open: an open agent proposal, low.
// cx-env's queue.alert (queue alert rules), job.config and prep.regression have no DevRounds data behind them.

export type AlertInput = {
  rule: string
  key: string
  severity: AlertSeverity
  title: string
  body: string | null
  url: string
}

export type Rule = { rule: string; detect: (trx: Trx, project: RuleProject) => Promise<AlertInput[]> }
export type RuleProject = { id: string; key: string; ctx: TenantCtx; now: number }

const DAY_MS = 86_400_000
export const RUN_ALERT_WINDOW_MS = 7 * DAY_MS
export const QUEUE_STALL_S = 30 * 60
export const BUDGET_WARN_SHARE = 0.9

const short = (text: string | null | undefined, max = 200): string => {
  const t = (text ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}
const ref = (id: string) => `#${id.slice(0, 4)}`

const runAttention: Rule = {
  rule: 'run.attention',
  detect: async (trx, p) => {
    const rows = await trx
      .selectFrom('flow_runs as r')
      .innerJoin('tasks as t', 't.id', 'r.task_id')
      .select(['r.id', 'r.flow_key', 'r.reason', 'r.input', 't.key as tag'])
      .where('r.project_id', '=', p.id)
      .where('r.state', '=', 'parked')
      .where('r.ended_at', '>=', new Date(p.now - RUN_ALERT_WINDOW_MS))
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('flow_runs as n')
              .select('n.id')
              .whereRef('n.project_id', '=', 'r.project_id')
              .whereRef('n.flow_key', '=', 'r.flow_key')
              .whereRef('n.task_id', '=', 'r.task_id')
              .whereRef('n.started_at', '>', 'r.started_at'),
          ),
        ),
      )
      .orderBy('r.started_at')
      .execute()
    return rows.map((r) => {
      const pr = Number((r.input as Record<string, unknown> | null)?.pr)
      const loop = r.reason !== null && / reached max_visits /.test(r.reason)
      return {
        rule: 'run.attention',
        key: `run:${r.id}`,
        severity: 'high' as const,
        title:
          r.flow_key === 'pr-round' && Number.isInteger(pr) && pr > 0
            ? `PR #${pr} precisa de você`
            : `Execução ${ref(r.id)} parou${loop ? ': voltas demais' : ''}`,
        body: short(`${r.flow_key} ${r.tag} · ${short(r.reason, 220) || 'parada'}`, 300),
        url: `#fluxo/execucoes/${r.id}`,
      }
    })
  },
}

const agentKilled: Rule = {
  rule: 'agent.killed',
  detect: async (trx, p) => {
    const rows = await trx
      .selectFrom('agent_budgets as b')
      .innerJoin('job_types as jt', 'jt.id', 'b.job_type_id')
      .innerJoin('members as m', 'm.id', 'b.updated_by')
      .select(['jt.key', 'm.name', 'm.kind'])
      .where('b.project_id', '=', p.id)
      .where('b.held', '=', true)
      .execute()
    return rows.map((r) => ({
      rule: 'agent.killed',
      key: `kill:${r.key}`,
      // The person who held it knows; one an agent held is news.
      severity: r.kind === 'human' ? ('low' as const) : ('high' as const),
      title: `Agente ${r.key} desligado`,
      body: short(`por ${r.kind === 'human' ? r.name : `agente ${r.name}`}: orçamento retido`),
      url: `#fluxo/agentes/${encodeURIComponent(r.key)}`,
    }))
  },
}

const agentBudget: Rule = {
  rule: 'agent.budget',
  detect: async (trx, p) => {
    const { agents } = await fluxoAgents({ ...p.ctx, trx }, p.key)
    const out: AlertInput[] = []
    for (const a of agents) {
      const b = a.budget
      if (!b || (b.tokensPerDay === undefined && b.usdPerDay === undefined)) continue
      const spent = a.last24h
      const share = Math.max(
        b.tokensPerDay ? spent.tokens / b.tokensPerDay : 0,
        b.usdPerDay ? spent.usd / b.usdPerDay : 0,
      )
      if (share < BUDGET_WARN_SHARE) continue
      const pct = Math.round(share * 100)
      out.push({
        rule: 'agent.budget',
        key: `budget:${a.name}`,
        severity: 'high',
        title: pct >= 100 ? `Agente ${a.name} sem orçamento do dia` : `Agente ${a.name} em ${pct}% do orçamento do dia`,
        body: `${spent.tokens.toLocaleString('pt-BR')} tokens${b.tokensPerDay ? ` de ${b.tokensPerDay.toLocaleString('pt-BR')}` : ''} · US$ ${spent.usd.toFixed(2)}${b.usdPerDay ? ` de ${b.usdPerDay.toFixed(2)}` : ''} nas últimas 24 h`,
        url: `#fluxo/agentes/${encodeURIComponent(a.name)}`,
      })
    }
    return out
  },
}

const queueStall: Rule = {
  rule: 'queue.stall',
  detect: async (trx, p) => {
    const { rows } = await sql<{ key: string; queued: string; oldest: Date }>`
      select q.key, count(*) as queued, min(greatest(r.queued_at, r.not_before)) as oldest
      from queues q
      join projects pr on pr.id = q.project_id
      join jobs j on j.queue_id = q.id
      join runs r on r.job_id = j.id and r.state = 'queued' and r.not_before <= now()
      where q.project_id = ${p.id} and not q.paused and pr.dispatch_paused_reason is null
        and not exists (
          select 1 from runs a join jobs aj on aj.id = a.job_id
          where aj.queue_id = q.id and a.state in ('offered', 'admitted', 'running'))
      group by q.key`.execute(trx)
    return rows.flatMap((q) => {
      const waitS = (p.now - new Date(q.oldest).getTime()) / 1000
      if (waitS < QUEUE_STALL_S) return []
      return [
        {
          rule: 'queue.stall',
          key: `stall:${q.key}`,
          severity: 'high' as const,
          title: `Fila ${q.key} sem andar`,
          body: `${q.queued} na fila, nada rodando há ${Math.round(waitS / 60)} min`,
          url: `#fluxo/filas/${encodeURIComponent(q.key)}`,
        },
      ]
    })
  },
}

const HEALTH_PT: Record<string, string> = {
  report: 'batimento do executor',
  memory: 'memória',
  commit: 'memória reservada',
  volume: 'disco',
  'disk-scan': 'leitura do disco',
  'executor-binary': 'executor instalado',
}

const daemonHealth: Rule = {
  rule: 'daemon.health',
  detect: async (trx, p) => {
    const view = await systemView({ ...p.ctx, trx }, new Date(p.now))
    return view.machines.flatMap((m) =>
      m.health.checks
        .filter((c) => c.verdict === 'bad')
        .map((c) => ({
          rule: 'daemon.health',
          key: `health:${m.name}:${c.key}`,
          severity: 'high' as const,
          title: `Saúde do motor: ${HEALTH_PT[c.key.split(':')[0]] ?? c.key}`,
          // The check's detail is English for the CLI: the push says where to look instead, as cx-env's.
          body: `${m.name} em vermelho: veja Computador → Saúde do motor.`,
          url: '#system',
        })),
    )
  },
}

const agentWrites: Rule = {
  rule: 'agent.write',
  detect: async (trx, p) => {
    const rows = await trx
      .selectFrom('plan_events as e')
      .innerJoin('members as m', 'm.id', 'e.actor_id')
      .leftJoin('tasks as t', 't.id', 'e.task_id')
      .leftJoin('phases as ph', 'ph.id', 'e.phase_id')
      .select(['e.id', 'e.kind', 'e.reason', 'm.name', 't.key as task', 'ph.key as phase'])
      .where('e.project_id', '=', p.id)
      .where('m.kind', '=', 'agent')
      .where('e.at', '>=', new Date(p.now - DAY_MS))
      .orderBy('e.at', 'desc')
      .limit(100)
      .execute()
    return rows.map((r) => ({
      rule: 'agent.write',
      key: `audit:${r.id}`,
      severity: 'low' as const,
      title: short(`agente ${r.name} ${r.kind} ${r.task ?? r.phase ?? p.key}`, 300),
      body: r.reason ? short(r.reason) : null,
      url: '#fluxo',
    }))
  },
}

const proposalOpen: Rule = {
  rule: 'proposal.open',
  detect: async (trx, p) => {
    const rows = await trx
      .selectFrom('agent_proposals')
      .select(['id', 'agent', 'title'])
      .where('project_id', '=', p.id)
      .where('status', '=', 'open')
      .orderBy('created_at', 'desc')
      .limit(50)
      .execute()
    return rows.map((r) => ({
      rule: 'proposal.open',
      key: `proposal:${r.id}`,
      severity: 'low' as const,
      title: `Proposta de ${r.agent}`,
      body: short(r.title),
      url: `#fluxo/propostas/${r.id}`,
    }))
  },
}

export const RULES: readonly Rule[] = [
  runAttention,
  agentKilled,
  agentBudget,
  queueStall,
  daemonHealth,
  agentWrites,
  proposalOpen,
]
