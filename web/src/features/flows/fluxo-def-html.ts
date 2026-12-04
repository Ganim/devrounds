import type { FluxoFlowDefinitionJson } from '../../data/contract.ts'
import { traceDur, traceWhen } from '../../lib/trace-format.ts'
import { V1_ICONS } from '../../ui/v1/icons.ts'
import {
  DK_RUN_SERIES,
  dkCard,
  dkColumns,
  dkColumnsOf,
  dkFeed,
  dkHead,
  dkKv,
  dkLink,
  dkPct,
  dkSeg,
  dkSpark,
  dkStats,
  dkTable,
  dkTips,
  dkWindow,
  dkEsc as esc,
} from '../../ui/v2/detail-kit.ts'
import { FLOW_NODE_TYPE, FLOW_OUTCOME, FLOW_RUN_STATUS, flowActor } from './flow-format.ts'
import { FLUXO_HREF, flowBack, flowChip, plural, ref } from './fluxo-html.ts'

// The definition screen (P5-T82): cx-env page.html @7d69dd2 `flowDefScreen` as the same markup strings. Run ids are
// uuids printed as `#` and their first 4 characters. The data (steps, starters, why runs stopped) is mapped in
// control-plane/src/flows/fluxo-areas.ts `fluxoFlowDefinition`.

// The two trigger states a DevRounds trigger has (features/triggers/triggers-html.ts keeps cx-env's whole map; a
// feature never imports another).
const TRIGGER_STATUS: Record<string, [string, string]> = {
  active: ['ativo', 's-pr'],
  disabled: ['desligado', 's-abort'],
}
const TRIGGER_TYPE: Record<string, string> = { event: 'evento', schedule: 'agenda' }
// A flow schedule is no trigger in DevRounds (F-0062): it links to the schedules screen, not to `#gatilhos/<name>`.
const triggerHref = (tr: { name: string; type: string }) =>
  tr.type === 'schedule' ? '#configuracoes/agendamentos' : `#gatilhos/${encodeURIComponent(tr.name)}`

const dkDur = (ms: number | null | undefined) => (ms === null || ms === undefined ? '–' : traceDur(ms))
const dkTotals = (buckets: ReadonlyArray<{ counts: Record<string, number> }>) =>
  buckets.map((b) => Object.values(b.counts).reduce((s, n) => s + n, 0))
const waitPage = (key: string, back: string, text: string) =>
  `<div class="rs dk" data-key="${key}">${back}<div class="rs-empty" data-key="${key}-msg">${text}</div></div>`
const actorLabel = (k: string) =>
  k === 'human'
    ? 'você (painel/CLI)'
    : k === 'session'
      ? 'sessão do Claude'
      : k.startsWith('trigger:')
        ? `gatilho ${k.slice(8)}`
        : k.startsWith('agent:')
          ? `agente ${k.slice(6)}`
          : k

export type FluxoDefHtml = { main: string; side: string; title: string; ready: boolean }

/** cx-env `flowDefScreen`; `s` null while it is read, `gone` when the flow does not exist. */
export function fluxoDefHtml(
  name: string,
  s: FluxoFlowDefinitionJson | null,
  o: { gone: boolean; error: string | null; days: number },
  now: number,
): FluxoDefHtml {
  const back = flowBack(FLUXO_HREF.runs, 'Execuções')
  if (o.gone) return { main: waitPage('fd-one', back, 'Esse fluxo não existe.'), side: '', title: name, ready: false }
  if (s === null) {
    const text = o.error ? `sem leitura agora: ${esc(o.error)}` : 'lendo…'
    return { main: waitPage('fd-one', back, text), side: '', title: name, ready: false }
  }
  const def = s.definition
  const head = dkHead({
    key: 'fd-head',
    eyebrow: 'Fluxo · definição',
    title: `<span class="mono">${esc(name)}</span>`,
    chips: def
      ? `<span class="pl mono">v${esc(def.version)}</span>`
      : '<span class="chip s-abort"><i class="dot"></i>sem definição</span>',
    sub: `<span><b>${s.total}</b> ${s.total === 1 ? 'execução' : 'execuções'} em ${s.days} dias</span>${def?.start ? `<span>começa em <b class="mono">${esc(def.start)}</b></span>` : ''}${def ? `<span>${plural(def.nodes.length, 'passo', 'passos')}</span>` : ''}`,
    actions: `${dkWindow('data-dk-days', o.days)}<a class="btn sm cta" href="${FLUXO_HREF.esteira}/${encodeURIComponent(name)}">Ver na Esteira</a><a class="btn sm" href="${FLUXO_HREF.runs}">Execuções</a><button type="button" class="iconbtn" data-flow-refresh title="Ler de novo" aria-label="Ler de novo">${V1_ICONS.refresh}</button>`,
  })
  const totals = dkTotals(s.perDay)
  const stopped = (s.byStatus.parked ?? 0) + (s.byStatus.needs_attention ?? 0)
  const done = s.perDay.map((b) => b.counts.done ?? 0)
  const rate = s.successRate
  const tiles = dkStats('fd-tiles', [
    {
      label: 'Execuções',
      value: String(s.total),
      sub: `<b>${s.byStatus.running ?? 0}</b> rodando agora`,
      spark: dkSpark(totals, {
        label: 'Execuções por dia',
        tips: dkTips(s.perDay, totals, (n) => plural(n, 'execução', 'execuções')),
        tone: 's1',
      }),
    },
    {
      label: 'Concluídas',
      value: dkPct(rate),
      sub: 'das que terminaram',
      tone: rate === null ? undefined : rate >= 0.9 ? 'ok' : rate >= 0.7 ? 'warn' : 'bad',
      spark: dkSpark(done, {
        label: 'Concluídas por dia',
        tips: dkTips(s.perDay, done, (n) => plural(n, 'concluída', 'concluídas')),
        tone: 's3',
      }),
    },
    {
      label: 'Duração p50',
      value: dkDur(s.p50Ms),
      sub: `p90 <b>${dkDur(s.p90Ms)}</b>`,
      spark: dkSpark(s.durationPerDay, {
        label: 'Duração mediana por dia',
        tips: dkTips(s.perDay, s.durationPerDay, traceDur),
        tone: 's1',
      }),
    },
    {
      label: 'Paradas',
      value: String(stopped),
      sub: `<b>${s.byStatus.needs_attention ?? 0}</b> precisam de você`,
      tone: stopped > 0 ? 'bad' : 'ok',
    },
    { label: 'Canceladas', value: String(s.byStatus.cancelled ?? 0), sub: 'no período' },
  ])
  const perDay = dkCard({
    key: 'fd-days',
    title: 'Execuções por dia',
    meta: `<span>${s.days} dias</span>`,
    body: dkColumns('fd-cols', dkColumnsOf(s.perDay), DK_RUN_SERIES, {
      label: 'Execuções por dia, por situação',
      empty: `Nenhuma execução nos últimos ${s.days} dias.`,
      unit: ['execução', 'execuções'],
    }),
  })
  // Per-step health in the definition's order (then any step only the history knows), failure share toned.
  const order = new Map((def?.nodes ?? []).map((n, i) => [n.name, i]))
  const nodes = [...s.nodes].sort((a, b) => (order.get(a.node) ?? 999) - (order.get(b.node) ?? 999) || b.n - a.n)
  const nodeRows = nodes.map((n) => {
    const share = n.n > 0 ? n.failed / n.n : 0
    return [
      esc(n.node),
      esc(FLOW_NODE_TYPE[n.type] ?? n.type),
      String(n.n),
      `<span class="${share > 0.1 ? 't-bad' : share > 0 ? 't-warn' : ''}">${n.failed}${n.failed > 0 ? ` (${dkPct(share)})` : ''}</span>`,
      String(n.retries),
      dkDur(n.p50Ms),
      dkDur(n.p90Ms),
    ]
  })
  const health = dkCard({
    key: 'fd-nodes',
    title: 'Saúde por passo',
    meta: `<span>${s.days} dias</span>`,
    body:
      nodes.length === 0
        ? '<div class="dk-empty">Nenhum passo rodou no período.</div>'
        : dkTable(
            'fdn',
            [
              ['Passo', 'mono'],
              ['Tipo'],
              ['Vezes', 'num'],
              ['Falhas', 'num'],
              ['Retentativas', 'num'],
              ['p50', 'num'],
              ['p90', 'num'],
            ],
            nodeRows,
          ),
  })
  const recentRows = s.recent.map((r) => [
    ref(r.id),
    flowChip(FLOW_RUN_STATUS, r.status),
    r.pr !== null
      ? `<span class="dk-prn">PR #${r.pr}</span>`
      : r.tag
        ? `<span class="dk-tag">${esc(r.tag)}</span>`
        : '–',
    traceWhen(r.createdAt, now),
    dkDur(r.durationMs),
  ])
  const recent = dkCard({
    key: 'fd-recent',
    title: 'Execuções recentes',
    meta: `<span>${s.recent.length}</span>`,
    body:
      s.recent.length === 0
        ? '<div class="dk-empty">Nenhuma execução no período.</div>'
        : dkTable(
            'fdr',
            [['Execução', 'mono'], ['Situação'], ['Assunto'], ['Quando'], ['Duração', 'num']],
            recentRows,
            {
              hrefs: s.recent.map((r) => FLUXO_HREF.run(r.id)),
            },
          ),
  })
  // Side: properties, who starts it (categorical steps 1-4, the rest folded into "outros"), triggers, why runs stopped, changes.
  const props = dkCard({
    key: 'fd-props',
    title: 'Propriedades',
    body: dkKv([
      ['Versão', def ? `<span class="mono">${esc(def.version)}</span>` : null],
      ['Origem', def ? esc(def.source) : null],
      ['Início', def?.start ? `<span class="mono">${esc(def.start)}</span>` : null],
      ['Passos', def ? def.nodes.map((n) => `<span class="mono">${esc(n.name)}</span>`).join(', ') : null],
    ]),
  })
  const actors = Object.entries(s.byActor).sort((a, b) => b[1] - a[1])
  const shownActors: Array<[string, number]> =
    actors.length > 4 ? [...actors.slice(0, 3), ['outros', actors.slice(3).reduce((sum, [, n]) => sum + n, 0)]] : actors
  const who = dkCard({
    key: 'fd-who',
    title: 'Quem inicia',
    body:
      actors.length === 0
        ? '<div class="dk-empty">Ninguém no período.</div>'
        : dkSeg(
            'fd-actors',
            shownActors.map(([k, n], i) => ({
              label: k === 'outros' ? 'outros' : actorLabel(k),
              value: n,
              tone: `s${i + 1}`,
            })),
            { label: 'Quem inicia as execuções' },
          ),
  })
  const triggers = dkCard({
    key: 'fd-trg',
    title: 'Gatilhos',
    meta: `<span>${s.triggers.length}</span>`,
    body:
      s.triggers.length === 0
        ? '<div class="dk-empty">Nenhum gatilho dispara este fluxo.</div>'
        : `<div class="dk-links">${s.triggers.map((tr) => dkLink(triggerHref(tr), TRIGGER_TYPE[tr.type] ?? tr.type, `<span class="mono">${esc(tr.name)}</span>`, flowChip(TRIGGER_STATUS, tr.status))).join('')}</div>`,
  })
  const reasons = [
    ...Object.entries(s.outcomes).map(([k, n]): [string, number] => [FLOW_OUTCOME[k] ?? k, n]),
    ...Object.entries(s.failureClasses).map(([k, n]): [string, number] => [`falha: ${k}`, n]),
  ].sort((a, b) => b[1] - a[1])
  const topReason = Math.max(1, ...reasons.map(([, n]) => n))
  const why = dkCard({
    key: 'fd-why',
    title: 'Por que não concluíram',
    body:
      reasons.length === 0
        ? '<div class="dk-empty">Nada parou no período.</div>'
        : `<div class="dk-rank">${reasons.map(([k, n]) => `<div><span class="k" title="${esc(k)}">${esc(k)}</span><span class="b"><i class="t-bad" style="width:${((n / topReason) * 100).toFixed(1)}%"></i></span><span class="n">${n}</span></div>`).join('')}</div>`,
  })
  const changes = dkCard({
    key: 'fd-changes',
    title: 'Mudanças',
    body: dkFeed(
      'fdc',
      s.changes.map((c) => ({
        tone: 's1',
        title: `${esc(c.action)}${c.version ? ` <span class="mono">v${esc(c.version)}</span>` : ''}`,
        meta: `${traceWhen(c.at, now)} · ${esc(flowActor(c.actor))}`,
        note: c.reason ? esc(c.reason) : undefined,
      })),
      'Nenhuma mudança registrada.',
    ),
  })
  return {
    main: `${back}${head}${tiles}${perDay}${health}${recent}`,
    side: `${props}${who}${triggers}${why}${changes}`,
    title: name,
    ready: true,
  }
}
