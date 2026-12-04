import type {
  FluxoActivityJson,
  FluxoAgentJson,
  FluxoAgentsJson,
  FluxoAlertsJson,
  FluxoProposalJson,
  FluxoProposalsJson,
  FluxoQueueJson,
  FluxoQueuesJson,
} from '../../data/contract.ts'
import { traceWhen } from '../../lib/trace-format.ts'
import { V1_ICONS } from '../../ui/v1/icons.ts'
import { dkEsc as esc, TRACE_SVG } from '../../ui/v2/detail-kit.ts'
import {
  FLOW_ALERT_NOTIFY,
  FLOW_ALERT_RULE,
  FLOW_JOB_STATE,
  FLOW_PROPOSAL_STATUS,
  FLOW_PUSH_RULES,
  FLOW_QUEUE_STATE,
  FLOW_ROLE,
  flowActor,
  flowBudgetShare,
  flowMoney,
  flowPrefsSummary,
  flowTokens,
} from './flow-format.ts'
import {
  FLUXO_HREF,
  type FluxoAct,
  flowBack,
  flowButtons,
  flowChip,
  flowGone,
  flowHead,
  flowJson,
  flowWait,
  plural,
  ref,
} from './fluxo-html.ts'

// The Fluxo areas (P5-T110 Filas, P5-T84 Agentes): cx-env page.html @7d69dd2 `flowQueuesScreen`, `flowQueueScreen`,
// `flowAgentsScreen`, `flowAgentScreen` and `flowKillChip` as the same markup strings. As in fluxo-html.ts, every write
// is one click without cx-env's reason modal, and ids are uuids printed as `#` and their first 4 characters. The data
// mapping (queue items are jobs, "desligado" is a budget hold) is in control-plane/src/flows/fluxo-areas.ts.

const flowWhen = (at: number | null | undefined, now: number) => (at ? traceWhen(at, now) : '–')

/** cx-env `flowQueuesScreen`; `data` null while it is read. */
export function fluxoQueuesHtml(data: FluxoQueuesJson | null, err: string | null): string {
  const top = `<div class="rs-top" data-key="fq-top">${flowBack(FLUXO_HREF.home, 'Fluxo')}${flowHead('Filas', 'fq-hd')}</div>`
  if (data === null) return `<div class="rs rs-list" data-key="fq-list">${top}${flowWait('fq-wait', err)}</div>`
  const cards = data.queues
    .map((q) => {
      const parked = q.counts.parked ?? 0
      const firing = q.alerts.filter((a) => a.firing).length
      return `<a class="rcard" data-key="fq-${esc(q.queue)}" href="${FLUXO_HREF.queue(q.queue)}"><div class="r1"><span class="mono tg">${esc(q.queue)}</span>${flowChip(FLOW_QUEUE_STATE, q.state)}${TRACE_SVG.next}</div><div class="meta"><span>na fila <b>${q.counts.queued ?? 0}</b></span><span>rodando <b>${q.active}</b></span><span>paradas <b>${parked}</b></span></div>${firing > 0 ? `<div class="rs-legend" style="margin:0;color:#fbbf24">${plural(firing, 'alerta disparado', 'alertas disparados')}</div>` : ''}</a>`
    })
    .join('')
  const paused = data.dispatchPaused
    ? `<div class="rs-legend" data-key="fq-paused" style="color:#fbbf24">Despacho pausado: ${esc(data.dispatchPaused)}</div>`
    : ''
  return `<div class="rs rs-list" data-key="fq-list">${top}${paused}${cards ? `<div class="rs-cards" data-key="fq-cards">${cards}</div>` : flowGone('fq-empty', 'Nenhuma fila definida.')}</div>`
}

/** cx-env `flowQueueScreen`; `gone` when the queue does not exist. */
export function fluxoQueueHtml(
  name: string,
  data: FluxoQueueJson | null,
  gone: boolean,
  err: string | null,
  now: number,
): string {
  const back = flowBack(FLUXO_HREF.queues, 'Filas')
  if (gone) return `<div class="rs" data-key="fq-one">${back}${flowGone('fq-gone', 'Essa fila não existe.')}</div>`
  if (data === null) return `<div class="rs" data-key="fq-one">${back}${flowWait('fq-wait', err)}</div>`
  const s = data.stats
  const state = s?.state ?? 'active'
  const params = { queue: name }
  const acts = flowButtons('fq-act', [
    state !== 'active' ? { label: 'Retomar', path: 'resumeQueue', params, ok: 'Fila retomada.', cls: 'cta' } : null,
    state === 'active' ? { label: 'Pausar', path: 'pauseQueue', params, ok: 'Fila pausada.' } : null,
    state === 'active'
      ? { label: 'Esvaziar', path: 'drainQueue', params, ok: 'Fila esvaziando.', cls: 'danger' }
      : null,
  ])
  const alerts = (s?.alerts ?? [])
    .map(
      (a) =>
        `<span>${esc(a.rule === 'depth' ? 'na fila' : a.rule === 'parked' ? 'paradas' : 'espera (s)')} <b>${a.value}</b> de ${a.gt}${a.firing ? ' · disparado' : ''}</span>`,
    )
    .join('')
  const oldest =
    s?.oldestWaitSec === null || s?.oldestWaitSec === undefined ? '–' : `${Math.round(s.oldestWaitSec / 60)} min`
  const header = `<header class="rs-box rs-hcard" data-key="fq-head"><div class="r1"><span class="mono tg">${esc(name)}</span>${flowChip(FLOW_QUEUE_STATE, state)}</div><div class="meta" style="flex-wrap:wrap"><span>na fila <b>${s?.counts.queued ?? 0}</b></span><span>rodando <b>${s?.active ?? 0}</b></span><span>mais antigo <b>${oldest}</b></span><span>versão <b>${esc(data.version ?? '–')}</b></span></div>${alerts ? `<div class="meta" style="flex-direction:column;align-items:flex-start;gap:6px">${alerts}</div>` : ''}${acts}</header>`
  const items = data.items
    .map((it) => {
      const parked = it.state === 'parked'
      const itemActs = flowButtons(`fqi-act-${it.id}`, [
        parked
          ? { label: 'Tentar de novo', path: 'retryRun', params: { id: it.id }, ok: 'Item de volta na fila.' }
          : null,
        // A queued item stops its run; a parked one stops its failed job (F-0061). Running items have none, as in cx-env.
        it.state === 'queued' || parked
          ? {
              label: 'Cancelar',
              path: parked ? 'cancelParkedItem' : 'stopRun',
              params: { id: it.id },
              ok: 'Item cancelado.',
              cls: 'danger',
            }
          : null,
      ])
      return `<div class="rcard" data-key="fqi-${it.id}"><div class="r1"><span class="mono tg">${ref(it.id)} ${esc(it.title ?? it.tag)}</span></div><div class="r2"><span class="pl">${esc(FLOW_JOB_STATE[it.state] ?? it.state)}</span><span>${flowWhen(it.createdAt, now)}</span></div>${it.waitReason ? `<div class="rs-legend" style="margin:0">${esc(it.waitReason)}</div>` : ''}${itemActs}</div>`
    })
    .join('')
  return `<div class="rs" data-key="fq-one">${back}${header}<div class="mono rs-count" data-key="fq-items-c">itens recentes</div>${items ? `<div class="rs-cards" data-key="fq-items">${items}</div>` : flowGone('fq-noitems', 'Nenhum item.')}</div>`
}

function flowKillChip(a: { kill: unknown; enabled?: boolean }): string {
  if (a.kill) return flowChip({ k: ['desligado', 's-fail'] }, 'k')
  if (a.enabled === false) return flowChip({ d: ['fora da configuração', 's-abort'] }, 'd')
  return flowChip({ a: ['ligado', 's-pr'] }, 'a')
}

const budgetBar = (share: number | null) =>
  share === null
    ? ''
    : `<div class="flow-bar" title="do orçamento do dia"><i style="width:${Math.min(100, share * 100).toFixed(0)}%" class="${share >= 0.9 ? 'hot' : ''}"></i></div>`

/** cx-env `flowAgentsScreen`. "Desligar todos" holds every agent; there is no global switch to lift. */
export function fluxoAgentsHtml(data: FluxoAgentsJson | null, err: string | null): string {
  const top = `<div class="rs-top" data-key="fa-top">${flowBack(FLUXO_HREF.home, 'Fluxo')}${flowHead('Agentes', 'fa-hd')}</div>`
  if (data === null) return `<div class="rs rs-list" data-key="fa-list">${top}${flowWait('fa-wait', err)}</div>`
  const killAll: FluxoAct = {
    label: 'Desligar todos',
    path: 'killAgent',
    params: { agent: '_all' },
    ok: 'Todos os agentes desligados.',
    cls: 'danger',
  }
  const global = flowButtons('fa-global-act', [killAll])
  const cards = data.agents
    .map((a) => {
      const share = flowBudgetShare(a.last24h, a.budget)
      return `<a class="rcard" data-key="fa-${esc(a.name)}" href="${FLUXO_HREF.agent(a.name)}"><div class="r1"><span class="mono tg">${esc(a.name)}</span>${flowKillChip(a)}${TRACE_SVG.next}</div><div class="meta"><span>24 h <b>${flowTokens(a.last24h.tokens)}</b> tokens</span><span><b>${flowMoney(a.last24h.usd)}</b></span>${a.live > 0 ? `<span>rodando <b>${a.live}</b></span>` : ''}</div>${budgetBar(share)}</a>`
    })
    .join('')
  return `<div class="rs rs-list" data-key="fa-list">${top}${global}${cards ? `<div class="rs-cards" data-key="fa-cards">${cards}</div>` : flowGone('fa-empty', 'Nenhum agente definido.')}</div>`
}

/** cx-env `flowAgentScreen`. */
export function fluxoAgentHtml(
  name: string,
  data: FluxoAgentJson | null,
  gone: boolean,
  err: string | null,
  now: number,
): string {
  const back = flowBack(FLUXO_HREF.agents, 'Agentes')
  if (gone) return `<div class="rs" data-key="fa-one">${back}${flowGone('fa-gone', 'Esse agente não existe.')}</div>`
  if (data === null) return `<div class="rs" data-key="fa-one">${back}${flowWait('fa-wait', err)}</div>`
  const def = data.definition
  const b = def.budget ?? {}
  const share = flowBudgetShare(data.last24h, def.budget)
  const params = { agent: name }
  // cx-env names who switched it off in the confirmation modal; DevRounds has none, so the toast says it.
  const killBtn: FluxoAct = data.kill
    ? {
        label: 'Religar',
        path: 'liftAgent',
        params,
        ok: `Agente religado (desligado por ${flowActor(data.kill.actor)}).`,
        cls: 'cta',
      }
    : { label: 'Desligar', path: 'killAgent', params, ok: 'Agente desligado.', cls: 'danger' }
  const budget = (
    [
      ['Tokens por dia', b.tokensPerDay],
      ['US$ por execução', b.usdPerRun],
      ['US$ por dia', b.usdPerDay],
    ] as Array<[string, number | undefined]>
  ).filter(([, v]) => v !== undefined)
  const header = `<header class="rs-box rs-hcard" data-key="fa-head"><div class="r1"><span class="mono tg">${esc(name)}</span>${flowKillChip(data)}</div><div class="meta" style="flex-wrap:wrap"><span>papel <b>${esc(FLOW_ROLE[def.role] ?? def.role)}</b></span><span>modelo <b>${esc(def.model ?? '–')}</b></span><span>rodando <b>${data.live}</b></span></div><div class="meta"><span>24 h <b>${flowTokens(data.last24h.tokens)}</b> tokens</span><span><b>${flowMoney(data.last24h.usd)}</b></span><span><b>${data.last24h.attempts}</b> tentativas</span></div>${budgetBar(share)}${budget.length > 0 ? `<div class="meta" style="flex-direction:column;align-items:flex-start;gap:6px">${budget.map(([k, v]) => `<span>${esc(k)} <b>${esc(typeof v === 'number' && k.startsWith('Tokens') ? flowTokens(v) : String(v))}</b></span>`).join('')}</div>` : '<div class="rs-legend" style="margin:0">Sem orçamento definido.</div>'}${flowButtons('fa-act', [killBtn])}</header>`
  const days = data.daily
    .map(
      (d) =>
        `<div class="flow-row" data-key="fad-${esc(d.day)}"><span class="mono">${esc(d.day.slice(8, 10))}/${esc(d.day.slice(5, 7))}</span><b class="mono">${flowTokens(d.tokens)}</b><span class="mono">${flowMoney(d.usd)}</span><span>${plural(d.attempts, 'tentativa', 'tentativas')}</span></div>`,
    )
    .join('')
  const usage = data.usage
    .map(
      (u) =>
        `<div class="flow-row" data-key="fau-${u.id}"><span>${flowWhen(u.at, now)}</span><b class="mono">${flowTokens(u.tokens)}</b><span class="mono">${u.costUsd === null ? '–' : flowMoney(u.costUsd)}</span>${u.runId ? `<a class="mono" href="${FLUXO_HREF.run(u.runId)}">${ref(u.runId)}</a>` : '<span></span>'}</div>`,
    )
    .join('')
  return `<div class="rs" data-key="fa-one">${back}${header}<div class="mono rs-count" data-key="fa-days-c">por dia (7 dias)</div><div class="rs-box flow-table" data-key="fa-days">${days || '<div class="flow-row"><span>Nenhum gasto nos últimos 7 dias.</span></div>'}</div><div class="mono rs-count" data-key="fa-use-c">últimas tentativas</div><div class="rs-box flow-table" data-key="fa-use">${usage || '<div class="flow-row"><span>Nenhuma ainda.</span></div>'}</div></div>`
}

// Propostas (P5-T85, F-0060): cx-env `flowProposalsScreen` and `flowProposalScreen`. A proposal is a convention version
// or an agent proposal (fluxo-areas.ts); Aplicar approves or applies it and Descartar rejects or dismisses it with
// cx-env's default reason, both one click. The run link shows a run's first 4 characters, as Execuções does.
export const FLUXO_PROPOSAL_FILTERS: ReadonlyArray<[string, string]> = [
  ['open', 'Abertas'],
  ['all', 'Todas'],
]

/** cx-env `flowProposalsScreen`; `filter` is the segment (open or all). */
export function fluxoProposalsHtml(
  filter: string,
  data: FluxoProposalsJson | null,
  err: string | null,
  now: number,
): string {
  const seg = `<div class="rs-seg flow-seg2" data-key="fp-seg" role="group" aria-label="Filtrar propostas">${FLUXO_PROPOSAL_FILTERS.map(([id, label]) => `<button type="button" class="${filter === id ? 'on' : ''}" data-flow-props="${id}">${label}</button>`).join('')}</div>`
  const top = `<div class="rs-top" data-key="fp-top">${flowBack(FLUXO_HREF.home, 'Fluxo')}${flowHead('Propostas', 'fp-hd')}${seg}</div>`
  if (data === null) return `<div class="rs rs-list" data-key="fp-list">${top}${flowWait('fp-wait', err)}</div>`
  const cards = data.proposals
    .map(
      (p) =>
        `<a class="rcard" data-key="fp-${p.id}" href="${FLUXO_HREF.proposal(p.id)}"><div class="r1"><span class="tg">${esc(p.title)}</span>${TRACE_SVG.next}</div><div class="r2">${flowChip(FLOW_PROPOSAL_STATUS, p.status)}<span class="mono">${esc(p.agent)}</span><span>${p.kind === 'definition' ? 'mudança de definição' : 'nota'}</span><span>${flowWhen(p.at, now)}</span></div></a>`,
    )
    .join('')
  return `<div class="rs rs-list" data-key="fp-list">${top}${cards ? `<div class="rs-cards" data-key="fp-cards">${cards}</div>` : flowGone('fp-empty', 'Nenhuma proposta.')}</div>`
}

/** cx-env `flowProposalScreen`; `gone` when the proposal does not exist. */
export function fluxoProposalHtml(
  id: string,
  p: FluxoProposalJson | null,
  gone: boolean,
  err: string | null,
  now: number,
): string {
  const back = flowBack(FLUXO_HREF.proposals, 'Propostas')
  if (gone) return `<div class="rs" data-key="fp-one">${back}${flowGone('fp-gone', 'Essa proposta não existe.')}</div>`
  if (p === null) return `<div class="rs" data-key="fp-one">${back}${flowWait('fp-wait', err)}</div>`
  const agent = p.source === 'agent'
  const acts =
    p.status === 'open'
      ? flowButtons('fp-act', [
          {
            label: 'Aplicar',
            path: agent ? 'applyProposal' : 'approveConventions',
            params: agent ? { id } : { version: id },
            body: { reason: 'aplicada no painel' },
            ok: 'Proposta aplicada.',
            cls: 'cta',
          },
          {
            label: 'Descartar',
            path: agent ? 'dismissProposal' : 'rejectConventions',
            params: agent ? { id } : { version: id },
            body: { reason: 'descartada no painel' },
            ok: 'Proposta descartada.',
          },
        ])
      : ''
  const decided = p.decidedBy
    ? `<div class="rs-legend" style="margin:0">${esc(FLOW_PROPOSAL_STATUS[p.status]?.[0] ?? p.status)} por ${esc(p.decidedBy)} ${flowWhen(p.decidedAt, now)}${p.decision ? `: ${esc(p.decision)}` : ''}</div>`
    : ''
  const header = `<header class="rs-box rs-hcard" data-key="fp-head"><div class="r1"><span class="tg">${esc(p.title)}</span>${flowChip(FLOW_PROPOSAL_STATUS, p.status)}</div><div class="meta" style="flex-wrap:wrap"><span>de <b>${esc(p.agent)}</b></span><span>${flowWhen(p.at, now)}</span>${p.runId ? `<a class="mono" href="${FLUXO_HREF.run(p.runId)}">execução #${esc(p.runId.slice(0, 4))}</a>` : ''}</div>${decided}${acts}</header>`
  return `<div class="rs" data-key="fp-one">${back}${header}<div class="mono rs-count" data-key="fp-body-c">conteúdo</div><pre class="rs-box flow-pre" data-key="fp-body">${esc(flowJson(p.body))}</pre></div>`
}

// Alertas (P5-T86): cx-env `flowAlertsScreen` and `flowPushCard`. DevRounds has no alert rules, so the list is
// "Nenhum alerta ainda."; "Envio" is the member's pause in the project and the devices are their web push
// subscriptions (fluxo-areas.ts). Remover and the push switches are handled by V1Flow.tsx (`data-push-*`), Preferências
// opens the notification settings, where DevRounds keeps which sources a member wants pushed.
export type FluxoPushCard = { support: { state: string; text: string }; on: boolean }

/** cx-env `flowPushCard`: this browser's switch. */
export function fluxoPushCardHtml(push: FluxoPushCard): string {
  const { support, on } = push
  let body: string
  if (support.state !== 'ok') body = `<div class="rs-legend" style="margin:0">${esc(support.text)}</div>`
  else if (on)
    body = `<div class="rs-legend" style="margin:0">Este aparelho recebe os alertas.</div>${flowButtons('fl-push-act', [{ label: 'Testar notificação', path: 'testPush', ok: 'Notificação de teste enviada.' }])}<div class="flow-acts"><button type="button" class="btn sm" data-push-off>Desativar neste aparelho</button></div>`
  else
    body = `<div class="rs-legend" style="margin:0">Receba aqui execuções paradas, agentes desligados ou sem orçamento, PRs que precisam de você, filas paradas e a saúde do motor. Sem serviço de terceiros: só o do próprio navegador.</div><div class="flow-acts"><button type="button" class="btn sm cta" data-push-on>Ativar alertas neste aparelho</button></div>`
  return `<div class="rs-box rs-hcard" data-key="fl-push"><div class="r1"><span class="tg">Este aparelho</span>${on && support.state === 'ok' ? flowChip({ on: ['ativado', 's-pr'] }, 'on') : ''}</div>${body}</div>`
}

/** cx-env `flowAlertsScreen`; `data` and `activity` null while they are read. */
export function fluxoAlertsHtml(
  data: FluxoAlertsJson | null,
  activity: FluxoActivityJson | null,
  push: FluxoPushCard,
  err: string | null,
  now: number,
): string {
  const top = `<div class="rs-top" data-key="fal-top">${flowBack(FLUXO_HREF.home, 'Fluxo')}${flowHead('Alertas', 'fal-hd')}</div>`
  if (data === null)
    return `<div class="rs rs-list" data-key="fal-list">${top}${fluxoPushCardHtml(push)}${flowWait('fal-wait', err)}</div>`
  const paused = data.paused
  const pauseAct: FluxoAct = paused
    ? { label: 'Retomar alertas', path: 'pauseAlerts', body: { on: false }, ok: 'Alertas retomados.', cls: 'cta' }
    : {
        label: 'Pausar alertas',
        path: 'pauseAlerts',
        body: { on: true, reason: 'pausado no painel' },
        ok: 'Alertas pausados.',
      }
  const pause = `<div class="rs-box rs-hcard" data-key="fal-pause"><div class="r1"><span class="tg">Envio</span>${paused ? flowChip({ p: ['pausado', 's-int'] }, 'p') : flowChip({ a: ['ligado', 's-pr'] }, 'a')}</div><div class="rs-legend" style="margin:0">${paused ? `Pausado por ${esc(paused.by)}: ${esc(paused.reason)}. Os alertas continuam aparecendo aqui.` : 'No máximo 6 notificações por hora; vários de uma vez viram uma só.'}</div>${flowButtons('fal-pause-act', [pauseAct])}</div>`
  const devices = data.devices
    .map(
      (d) =>
        `<div class="flow-row flow-dev" data-key="fad-${d.id}"><span>${esc(d.label)}</span><span class="mono">${esc(d.service)}</span><span>${d.lastError ? `<span style="color:#fca5a5">falhou</span>` : d.lastOkAt ? `ok ${flowWhen(d.lastOkAt, now)}` : 'nunca usado'}</span><span title="${esc(flowPrefsSummary(d.prefs))}">${esc(flowPrefsSummary(d.prefs))}</span><button type="button" class="btn small" data-push-prefs="${d.id}">Preferências</button><button type="button" class="btn small" data-push-remove="${d.id}">Remover</button></div>`,
    )
    .join('')
  const list = data.alerts
    .map(
      (a) =>
        `<a class="rcard" data-key="fal-${a.id}" href="${esc(a.url?.startsWith('#') ? a.url : '#fluxo/alertas')}"><div class="r1"><span class="tg">${esc(a.title)}</span></div><div class="r2">${a.resolvedAt ? flowChip({ r: ['resolvido', 's-aband'] }, 'r') : flowChip({ o: [a.severity === 'high' ? 'aberto' : 'aberto (resumo)', a.severity === 'high' ? 's-fail' : 's-int'] }, 'o')}<span>${esc(FLOW_ALERT_RULE[a.rule] ?? a.rule)}</span><span>${esc(FLOW_ALERT_NOTIFY[a.notify ?? ''] ?? '')}</span><span>${flowWhen(a.openedAt, now)}</span></div>${a.body ? `<div class="rs-legend" style="margin:0">${esc(a.body)}</div>` : ''}</a>`,
    )
    .join('')
  const acts = (activity?.audit ?? [])
    .map(
      (r) =>
        `<div class="flow-row" data-key="fac-${r.id}"><span>${flowWhen(r.at, now)}</span><span class="mono">${esc(flowActor(r.actor))}</span><span class="mono">${esc(r.action)} ${esc(r.kind)}/${esc(r.name)}</span></div>`,
    )
    .join('')
  return `<div class="rs rs-list" data-key="fal-list">${top}${fluxoPushCardHtml(push)}${pause}<div class="mono rs-count" data-key="fal-dev-c">aparelhos ativados</div><div class="rs-box flow-table" data-key="fal-dev">${devices || '<div class="flow-row"><span>Nenhum: os alertas vão para o aviso do Windows.</span></div>'}</div><div class="mono rs-count" data-key="fal-c">alertas recentes</div>${list ? `<div class="rs-cards" data-key="fal-cards">${list}</div>` : flowGone('fal-empty', 'Nenhum alerta ainda.')}<div class="mono rs-count" data-key="fac-c">o que os agentes fizeram (recente)</div><div class="rs-box flow-table" data-key="fac">${acts || '<div class="flow-row"><span>Nada.</span></div>'}</div></div>`
}

/**
 * cx-env `flowPrefsDialog`'s form (F-0059), drawn inside `<dialog class="dlg">`: what one device receives. The rules
 * are FLOW_PUSH_RULES, the same set as control-plane alerts/prefs.ts MUTABLE_RULES; `queue.alert` stays listed as cx-env
 * lists it, though no DevRounds rule raises it yet.
 */
export function fluxoPrefsForm(d: FluxoAlertsJson['devices'][number]): string {
  const p = d.prefs ?? { muted: [], digestOnly: false, quiet: null, wakeForHealth: false }
  const box = (name: string, label: string, on: boolean) =>
    `<label class="dlg-check"><input type="checkbox" name="${name}" ${on ? 'checked' : ''} ><span>${esc(label)}</span></label>`
  return `<form method="dialog" class="dlg-form" data-prefs-form="${d.id}">
      <div class="dlg-head"><div style="flex:1;min-width:0"><h3>Preferências de ${esc(d.label)}</h3><div class="sub2">O que este aparelho recebe. O resumo diário e o teste chegam sempre.</div></div><button type="button" class="iconbtn" value="cancel" formnovalidate title="Fechar" data-dlg-cancel>${V1_ICONS.close}</button></div>
      <div class="dlg-label">Avisar sobre</div>
      <div class="dlg-grid">${FLOW_PUSH_RULES.map((r) => box(`rule:${r}`, FLOW_ALERT_RULE[r] ?? r, !p.muted.includes(r))).join('')}</div>
      ${box('digestOnly', 'Só o resumo diário (nenhum alerta avulso)', p.digestOnly)}
      ${box('quietOn', 'Horário de silêncio', p.quiet !== null)}
      <div class="dlg-times"><span>das</span><input type="time" name="from" value="${esc(p.quiet?.from ?? '22:00')}" aria-label="Início do silêncio"><span>às</span><input type="time" name="to" value="${esc(p.quiet?.to ?? '07:00')}" aria-label="Fim do silêncio"></div>
      ${box('wakeForHealth', 'Acordar para a saúde do motor (mesmo no silêncio)', p.wakeForHealth)}
      <div class="dlg-actions"><button type="button" class="btn" data-dlg-cancel>Cancelar</button><button class="btn cta" value="go">Salvar</button></div>
    </form>`
}

/** What the Preferências form sends (cx-env's submit handler): unchecked rules are the muted ones. */
export function fluxoPrefsOf(form: HTMLFormElement) {
  const data = new FormData(form)
  const quiet = data.get('quietOn') ? { from: String(data.get('from') ?? ''), to: String(data.get('to') ?? '') } : null
  return {
    muted: FLOW_PUSH_RULES.filter((r) => !data.get(`rule:${r}`)),
    digestOnly: Boolean(data.get('digestOnly')),
    quiet,
    wakeForHealth: Boolean(data.get('wakeForHealth')),
  }
}
