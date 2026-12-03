import type { TriggerDetailJson, TriggerFireJson, TriggerJson } from '../../data/contract.ts'
import { V1_ICONS } from '../../ui/v1/icons.ts'
import {
  type DkSeries,
  dkCard,
  dkColumns,
  dkColumnsOf,
  dkEsc,
  dkHead,
  dkKv,
  dkPct,
  dkSeg,
  dkSpark,
  dkStats,
  dkTable,
  dkWindow,
} from '../../ui/v2/detail-kit.ts'
import { runHref, TRACE_SVG } from '../pulls/prs-html.ts'

// The Gatilhos screen (P5-T56): cx-env page.html @7d69dd2 `triggersScreen` and `triggerScreen` as the same HTML strings.
// A DevRounds trigger is a code host event that starts a flow (engines/webhooks/triggers.ts), so its type is "evento",
// it targets `flow:<key>`, "Pausar" turns it off and "Retomar" back on (one click, no reason: DevRounds keeps who and
// when). What cx-env reads from its stats route is counted here from the fires the detail returns (the newest ones).

const esc = dkEsc
const ICONS = V1_ICONS
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

const TRIGGER_STATUS: Record<string, [string, string]> = {
  active: ['ativo', 's-pr'],
  disabled: ['desligado', 's-abort'],
  paused: ['pausado', 's-int'],
  blocked: ['bloqueado', 's-fail'],
  unavailable: ['indisponível', 's-aband'],
  backoff: ['aguardando nova tentativa', 's-int'],
}
const TRIGGER_TYPE: Record<string, string> = {
  manual: 'manual',
  schedule: 'agenda',
  event: 'evento',
  sensor: 'sensor',
  watch: 'arquivos',
  webhook: 'webhook',
}
// A DevRounds fire's outcome (TriggerFireOutcome) in cx-env's FIRE_STATUS words and chips.
const FIRE_STATUS: Record<string, [string, string]> = {
  pending: ['pendente', 's-run'],
  started: ['disparou', 's-pr'],
  running: ['já rodando', 's-abort'],
  throttled: ['limitado', 's-abort'],
  no_task: ['sem task', 's-abort'],
  superseded: ['repetido', 's-sup'],
  failed: ['falhou', 's-fail'],
}
const FIRE_SERIES: DkSeries[] = [
  ['started', 'disparou', 'ok'],
  ['pending', 'pendente', 'run'],
  ['superseded', 'repetido', 's1'],
  ['throttled', 'limitado', 'idle'],
  ['running', 'já rodando', 's4'],
  ['no_task', 'sem task', 'idle'],
  ['failed', 'falhou', 'bad'],
]
const FLOW_RUN_STATUS: Record<string, [string, string]> = {
  running: ['rodando', 's-run'],
  done: ['concluída', 's-pr'],
  parked: ['parada', 's-fail'],
  cancelled: ['cancelada', 's-aband'],
  needs_attention: ['precisa de você', 's-int'],
}
const DK_RUN_TONE: Record<string, string> = {
  done: 'ok',
  running: 'run',
  parked: 'bad',
  needs_attention: 'warn',
  cancelled: 'idle',
}
const TRIGGER_GROUPS: [string, string, string, string, string][] = [
  ['active', 'k-ok', 'Ativos', 'ativos', 'ativos'],
  [
    'attention',
    'k-warn',
    'Atenção',
    'precisam de atenção',
    'Precisam de atenção: pausados, bloqueados, indisponíveis ou aguardando nova tentativa',
  ],
  ['disabled', 'k-off', 'Desligados', 'desligados', 'desligados'],
]
const statusOf = (t: TriggerJson) => (t.enabled ? 'active' : 'disabled')
const triggerGroup = (status: string) =>
  status === 'active'
    ? 'active'
    : status === 'disabled'
      ? 'disabled'
      : ['blocked', 'unavailable', 'backoff', 'paused'].includes(status)
        ? 'attention'
        : null
const triggerChip = (map: Record<string, [string, string]>, status: string) => {
  const [label, cls] = map[status] ?? [status, 's-abort']
  return `<span class="chip ${cls}"><i class="dot"></i>${esc(label)}</span>`
}
const pad = (n: number) => String(n).padStart(2, '0')
const hm = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`
const dayStart = (ms: number) => {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}
/** cx-env trace-format.ts `traceWhen`: agora, há 41m, hoje 09:19, ontem 22:08, 27/10 07:05. */
export function traceWhen(at: number, now: number): string {
  const ago = now - at
  if (ago >= 0 && ago < 60_000) return 'agora'
  if (ago >= 0 && ago < 3_600_000) return `há ${Math.floor(ago / 60_000)}m`
  const d = new Date(at)
  const today = dayStart(now)
  if (at >= today && at < today + 86_400_000) return `hoje ${hm(d)}`
  if (at >= dayStart(today - 1) && at < today) return `ontem ${hm(d)}`
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${hm(d)}`
}
const emitOf = (t: TriggerJson) => `flow:${t.flow}`
/** What the trigger listens to, as one line: `github pull_request (closed)`. */
const eventOf = (t: TriggerJson) =>
  `${t.on.provider} ${t.on.event}${t.on.actions && t.on.actions.length > 0 ? ` (${t.on.actions.join(', ')})` : ''}`

/** cx-env `triggersScreen`. */
export function triggersListHtml(
  list: TriggerJson[] | null,
  error: string | null,
  groupSel: string,
  now: number,
): string {
  const all = list ?? []
  const counts: Record<string, number> = { active: 0, attention: 0, disabled: 0 }
  for (const t of all) {
    const g = triggerGroup(statusOf(t))
    if (g !== null) counts[g] += 1
  }
  const shown = groupSel === 'all' ? all : all.filter((t) => triggerGroup(statusOf(t)) === groupSel)
  const n = (v: number) => (list === null ? '–' : v)
  const kpis = TRIGGER_GROUPS.map(
    ([id, cls, label, , hint]) =>
      `<button type="button" class="${cls}${groupSel === id ? ' on' : ''}" data-trigger-group="${groupSel === id ? 'all' : id}" aria-pressed="${groupSel === id}" title="Filtrar: ${esc(hint)}"><b class="mono">${n(counts[id])}</b>${label}</button>`,
  ).join('')
  const head = `<header class="rs-bar" data-key="tg-hd"><h1>Gatilhos</h1><span class="mono rs-period">fluxos</span><div class="rs-kpis" data-key="tg-sum" aria-label="Resumo">${kpis}</div><button type="button" class="iconbtn" data-triggers-refresh title="Ler de novo" aria-label="Ler de novo">${ICONS.refresh}</button></header>`
  const word = TRIGGER_GROUPS.find(([id]) => id === groupSel)?.[3]
  const count =
    list === null
      ? error
        ? `sem leitura agora: ${esc(error)}`
        : 'lendo…'
      : word
        ? `${shown.length} de ${plural(all.length, 'gatilho', 'gatilhos')} · ${word}`
        : plural(all.length, 'gatilho', 'gatilhos')
  const cards = shown
    .map((t) => {
      const last = t.lastFire ? Date.parse(t.lastFire.at) : null
      return `<a class="rcard" data-key="tg-${esc(t.key)}" href="#gatilhos/${encodeURIComponent(t.key)}"><div class="r1"><span class="mono tg">${esc(t.key)}</span><span class="pl">${esc(TRIGGER_TYPE.event)}</span>${TRACE_SVG.next}</div><div class="r2">${triggerChip(TRIGGER_STATUS, statusOf(t))}<span>→ ${esc(emitOf(t))}</span></div><div class="meta"><span>último disparo <b>${last ? traceWhen(last, now) : 'nunca'}</b></span>${t.pending > 0 ? `<span>pendentes <b>${t.pending}</b></span>` : ''}</div><div class="rs-legend">${esc(eventOf(t))}</div></a>`
    })
    .join('')
  const body =
    list === null
      ? ''
      : shown.length > 0
        ? `<div class="rs-cards" data-key="tg-cards">${cards}</div>`
        : `<div class="rs-empty" data-key="tg-empty">${all.length === 0 ? 'Nenhum gatilho definido.' : 'Nenhum gatilho nesse estado.'}</div>`
  return `<div class="rs rs-list rs-trace rs-tg" data-key="tg-list">${head}<div class="mono rs-count" data-key="tg-count">${count}</div>${body}</div>`
}

/** The fires of the last `days` days as cx-env's day buckets (each ending at `now`), oldest first. */
function perDay(fires: TriggerFireJson[], days: number, now: number) {
  return Array.from({ length: days }, (_, i) => {
    const start = now - (days - i) * 86_400_000
    const counts: Record<string, number> = {}
    for (const f of fires) {
      const at = Date.parse(f.at)
      if (at > start && at <= start + 86_400_000) counts[f.outcome] = (counts[f.outcome] ?? 0) + 1
    }
    return { start, counts }
  })
}

export type TriggerDetailHtml = { main: string; side: string; title: string }

/** cx-env `triggerScreen`. */
export function triggerDetailHtml(
  name: string,
  d: TriggerDetailJson | null,
  s: { missing: boolean; error: string | null; days: number },
  now: number,
): TriggerDetailHtml {
  const back = `<a class="rs-back" data-key="tg-back" href="#gatilhos">${TRACE_SVG.back}Gatilhos</a>`
  if (d === null) {
    const msg = s.missing ? 'Esse gatilho não existe mais.' : s.error ? `sem leitura agora: ${esc(s.error)}` : 'lendo…'
    return {
      main: `<div class="rs" data-key="tg-one">${back}<div class="rs-empty" data-key="tg-missing">${msg}</div></div>`,
      side: '',
      title: name,
    }
  }
  const t = d.trigger
  const status = statusOf(t)
  const when = (at: string | null | undefined) => (at ? traceWhen(Date.parse(at), now) : '–')
  const lastAt = t.lastFire?.at ?? null
  const lastError = t.lastFire?.outcome === 'failed' ? (t.lastFire.errorCode ?? 'falhou') : null
  const rows: [string, string][] = [
    ['Tipo', TRIGGER_TYPE.event],
    ['Evento', eventOf(t)],
    ['Destino', emitOf(t)],
    ['Versão', t.flowVersion === null ? '–' : String(t.flowVersion)],
    ['Task', t.task],
    ['Último disparo', when(lastAt)],
    ['Pendentes', String(t.pending)],
    ['Limite por hora', String(t.throttlePerH)],
    ['Espera (debounce)', t.debounceS > 0 ? `${t.debounceS}s` : 'nenhuma'],
    ['Alterado por', `${t.updatedBy} · ${when(t.updatedAt)}`],
    ...(lastError ? ([['Último erro', lastError]] as [string, string][]) : []),
  ]
  const actions = `${dkWindow('data-dk-days', s.days)}<div class="flow-acts" data-key="tg-act"><button type="button" class="btn sm " data-trigger-toggle="${t.enabled ? 'off' : 'on'}">${t.enabled ? 'Pausar' : 'Retomar'}</button></div><button type="button" class="iconbtn" data-triggers-refresh title="Ler de novo" aria-label="Ler de novo">${ICONS.refresh}</button>`
  const target = `<a class="mono" href="#/flows?flow=${encodeURIComponent(t.flow)}">${esc(emitOf(t))}</a>`
  const head = dkHead({
    key: 'tg-head',
    eyebrow: `Gatilho · ${TRIGGER_TYPE.event}`,
    title: `<span class="mono">${esc(t.key)}</span>`,
    chips: triggerChip(TRIGGER_STATUS, status),
    sub: `<span>→ ${target}</span><span>último disparo <b>${lastAt ? when(lastAt) : 'nunca'}</b></span>`,
    actions,
  })
  const banner = lastError
    ? `<div class="dk-banner bad" data-key="tg-err">${TRACE_SVG.warn}<div><b>Último erro</b>${esc(lastError)}</div></div>`
    : ''
  const since = now - s.days * 86_400_000
  const fires = d.fires.filter((f) => Date.parse(f.at) > since)
  const buckets = perDay(fires, s.days, now)
  const totals = buckets.map((b) => Object.values(b.counts).reduce((a, n) => a + n, 0))
  const emitted = fires.filter((f) => f.outcome === 'started').length
  const failedFires = fires.filter((f) => f.outcome === 'failed').length
  const tiles = dkStats('tg-tiles', [
    {
      label: 'Disparos',
      value: String(fires.length),
      sub: `em ${s.days} dias`,
      spark: dkSpark(totals, {
        label: 'Disparos por dia',
        tips: buckets.map(
          (b, i) => `até ${dkColumnsOf([b])[0]?.label}: ${plural(totals[i] ?? 0, 'disparo', 'disparos')}`,
        ),
        tone: 's1',
      }),
    },
    {
      label: 'Emitidos',
      value: fires.length > 0 ? dkPct(emitted / fires.length) : '–',
      sub: `<b>${emitted}</b> viraram execução`,
      tone: fires.length > 0 ? (failedFires > 0 ? 'warn' : 'ok') : undefined,
    },
    { label: 'Nas últimas 24h', value: String(t.fires24h), sub: 'disparos do gatilho' },
    {
      label: 'Pendentes',
      value: String(t.pending),
      sub: failedFires > 0 ? `<b>${failedFires}</b> falharam no período` : 'nenhuma falha no período',
      tone: t.pending > 0 ? 'warn' : failedFires > 0 ? 'bad' : undefined,
    },
  ])
  const perDayCard = dkCard({
    key: 'tg-days',
    title: 'Disparos por dia',
    meta: `<span>${s.days} dias</span>`,
    body: dkColumns('tg-cols', dkColumnsOf(buckets), FIRE_SERIES, {
      label: 'Disparos por dia, por situação',
      empty: `Nenhum disparo nos últimos ${s.days} dias.`,
      unit: ['disparo', 'disparos'],
    }),
  })
  const fireRows = d.fires.map((f) => [
    when(f.at),
    triggerChip(FIRE_STATUS, f.outcome),
    f.flowRun ? `v${f.flowRun.version}` : '–',
    f.task ? esc(f.task) : '–',
    esc(f.subject),
    f.errorCode ? `<span class="t-bad" title="${esc(f.errorCode)}">${esc(f.errorCode)}</span>` : '',
  ])
  const firesCard = dkCard({
    key: 'tg-fires',
    title: 'Últimos disparos',
    meta: `<span>${d.fires.length}</span>`,
    body:
      d.fires.length === 0
        ? '<div class="dk-empty">Nenhum disparo ainda.</div>'
        : dkTable(
            'tgf',
            [['Quando'], ['Situação'], ['Execução', 'mono'], ['Task', 'mono'], ['Assunto'], ['Erro']],
            fireRows,
            { hrefs: d.fires.map((f) => (f.flowRun ? runHref(t.flow, f.flowRun.id) : null)) },
          ),
  })
  const props = dkCard({ key: 'tg-props', title: 'Propriedades', body: dkKv(rows.map(([k, v]) => [k, esc(v)])) })
  const outcomes: Record<string, number> = {}
  for (const f of fires) if (f.flowRun) outcomes[f.flowRun.state] = (outcomes[f.flowRun.state] ?? 0) + 1
  const entries = Object.entries(outcomes)
  const runsCard = dkCard({
    key: 'tg-runs',
    title: 'O que as execuções fizeram',
    meta: `<a href="#/flows?flow=${encodeURIComponent(t.flow)}">fluxo</a>`,
    body:
      entries.length === 0
        ? '<div class="dk-empty">Nenhuma execução no período.</div>'
        : dkSeg(
            'tg-out',
            entries.map(([k, n]) => ({
              label: (FLOW_RUN_STATUS[k] ?? [k])[0],
              value: n,
              tone: DK_RUN_TONE[k] ?? 'idle',
            })),
            { label: 'Situação das execuções iniciadas' },
          ),
  })
  return {
    main: `${back}${head}${banner}${tiles}${perDayCard}${firesCard}`,
    side: `${props}${runsCard}`,
    title: t.key,
  }
}
