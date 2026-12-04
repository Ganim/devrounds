import type {
  FluxoDigestJson,
  FluxoFlowStatsJson,
  FluxoJobJson,
  FluxoOverviewJson,
  FluxoRunCardJson,
  FluxoRunDetailJson,
} from '../../data/contract.ts'
import type { FluxoActPath } from '../../data/resources.ts'
import { traceClock, traceDur, traceHm, traceWhen } from '../../lib/trace-format.ts'
import { V1_ICONS } from '../../ui/v1/icons.ts'
import {
  DK_RUN_SERIES,
  dkCard,
  dkColumns,
  dkColumnsOf,
  dkEsc,
  dkFeed,
  dkGantt,
  dkHead,
  dkKv,
  dkLink,
  dkMb,
  dkPct,
  dkRunTone,
  dkSpark,
  dkStats,
  dkTable,
  dkTips,
  runHref,
  TRACE_SVG,
} from '../../ui/v2/detail-kit.ts'
import {
  FLOW_JOB_STATE,
  FLOW_NODE_TYPE,
  FLOW_OUTCOME,
  FLOW_RUN_STATUS,
  FLOW_STEP_STATUS,
  flowActor,
  flowDigestLines,
  flowRunReason,
  flowRunSubject,
  flowTokens,
} from './flow-format.ts'

// The Fluxo home and Execuções (P5-T80, P5-T81): cx-env page.html @7d69dd2 `flowHomeScreen`, `flowRunsScreen`,
// `flowRunCard` and `flowRunScreen` as the same markup strings (ui/v2/html.tsx turns them into elements), so v1.css
// draws them as cx-env does. What changed is where things point and what DevRounds has:
// - A run's and a job's id is a uuid: the screens print `#` and its first 4 characters; links carry the whole uuid.
// - Every write is one click (`data-flow-confirm` carries the call, V1Flow.tsx makes it), no confirmation modal:
//   DevRounds keeps who and when. cx-env's "Tentar de novo o item" is a rerun of the parked run from its last node.
// - Filas and Agentes are fluxo-areas-html.ts. The areas DevRounds still draws elsewhere point there (Propostas,
//   Alertas: until P5-T85, P5-T86); a flow's page is the Esteira's (until P5-T82).

const esc = dkEsc
const ICONS = V1_ICONS
export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
export const ref = (id: string) => `#${id.slice(0, 4)}`
// DevRounds node kinds cx-env has no word for (flows/document.ts).
const NODE_TYPE: Record<string, string> = {
  ...FLOW_NODE_TYPE,
  finish: 'fim',
  pull_request: 'pull request',
  cleanup: 'limpeza',
  measure: 'medição',
  revert: 'reversão',
}
// DevRounds job states (jobs.state) in cx-env's words.
const JOB_STATE: Record<string, string> = {
  ...FLOW_JOB_STATE,
  open: 'rodando',
  finished: 'feito',
  failed: 'falhou',
  stopped: 'cancelado',
  skipped: 'pulado',
}

export const FLUXO_HREF = {
  home: '#fluxo',
  esteira: '#fluxo/esteira',
  runs: '#fluxo/execucoes',
  run: (id: string) => `#fluxo/execucoes/${id}`,
  queues: '#fluxo/filas',
  queue: (q: string) => `#fluxo/filas/${encodeURIComponent(q)}`,
  agents: '#fluxo/agentes',
  agent: (a: string) => `#fluxo/agentes/${encodeURIComponent(a)}`,
  proposals: '#fluxo/propostas',
  proposal: (id: number | string) => `#fluxo/propostas/${id}`,
  alerts: '#fluxo/alertas',
  triggers: '#gatilhos',
  flow: (flow: string) => `#fluxo/fluxos/${encodeURIComponent(flow)}`,
  task: (tag: string) => `#plano/quadro/${encodeURIComponent(tag)}`,
}

/** One write: the endpoint name V1Flow.tsx calls, its params and body, the toast once it is done. */
export type FluxoAct = {
  label: string
  path: FluxoActPath
  params?: Record<string, string>
  body?: Record<string, unknown>
  ok: string
  cls?: string
}

/** A row of buttons, each one write (cx-env `flowButtons`, the modal left out). */
export function flowButtons(key: string, list: Array<FluxoAct | null>): string {
  const items = list.filter((o): o is FluxoAct => o !== null)
  if (items.length === 0) return ''
  return `<div class="flow-acts" data-key="${key}">${items.map((o) => `<button type="button" class="btn sm ${o.cls ?? ''}" data-flow-confirm="${esc(JSON.stringify(o))}">${esc(o.label)}</button>`).join('')}</div>`
}
export const flowChip = (map: Record<string, [string, string]>, status: string) => {
  const [label, cls] = map[status] ?? [status, 's-abort']
  return `<span class="chip ${cls}"><i class="dot"></i>${esc(label)}</span>`
}
export const flowHead = (title: string, key: string) =>
  `<div class="rs-hd" data-key="${key}"><div><span class="mono ov">cx-env · fluxo</span><h1>${esc(title)}</h1></div><button type="button" class="iconbtn" data-flow-refresh title="Ler de novo" aria-label="Ler de novo">${ICONS.refresh}</button></div>`
export const flowBack = (href: string, label: string) =>
  `<a class="rs-back" data-key="fl-back" href="${href}">${TRACE_SVG.back}${esc(label)}</a>`
export const flowWait = (key: string, err: string | null) =>
  `<div class="rs-empty" data-key="${key}">${err ? `sem leitura agora: ${esc(err)}` : 'lendo…'}</div>`
export const flowGone = (key: string, text: string) => `<div class="rs-empty" data-key="${key}">${esc(text)}</div>`

function flowRunCard(x: FluxoRunCardJson, now: number): string {
  const subject = flowRunSubject(x)
  const reason = flowRunReason(x)
  return `<a class="rcard" data-key="fr-${x.id}" href="${FLUXO_HREF.run(x.id)}"><div class="r1"><span class="mono tg">${ref(x.id)} ${esc(x.flow)}</span>${subject ? `<span class="pl">${esc(subject)}</span>` : ''}${TRACE_SVG.next}</div><div class="r2">${flowChip(FLOW_RUN_STATUS, x.status)}<span>${x.updatedAt ? traceWhen(x.updatedAt, now) : '–'}</span></div>${reason ? `<div class="rs-legend">${esc(reason)}</div>` : ''}</a>`
}

/** cx-env `flowHomeScreen`: `o` and `digest` null while they are read. */
export function fluxoHomeHtml(
  o: FluxoOverviewJson | null,
  digest: { digest: FluxoDigestJson; sentAt: number | null } | null,
  err: string | null,
  now: number,
): string {
  const head = flowHead('Fluxo', 'fl-hd')
  if (o === null)
    return `<div class="rs" data-key="fl-home"><div class="rs-top" data-key="fl-top">${head}</div>${flowWait('fl-wait', err)}</div>`
  const n = (v: number | null | undefined) => (v === null || v === undefined ? '–' : v)
  const attention = o.attention ?? []
  const queuesFiring = (o.queues ?? []).filter((q) => q.firing > 0 || q.state !== 'active').length
  const killed = (o.agents ?? []).filter((a) => a.killed).length + (o.globalKill ? 1 : 0)
  const alerts = o.alerts as unknown[] | null
  const sum = `<div class="sum" data-key="fl-sum"><div><span>Precisam de você</span><b style="${attention.length > 0 ? 'color:#fbbf24' : 'color:inherit'}">${n(o.attention?.length)}</b></div><div><span>Rodando</span><b>${n(o.running?.length)}</b></div><div><span>Propostas</span><b>${n(o.proposalsOpen)}</b></div></div>`
  const sum2 = `<div class="sum" data-key="fl-sum2"><div><span>Filas fora do normal</span><b>${o.queues === null ? '–' : queuesFiring}</b></div><div><span>Agentes desligados</span><b>${o.agents === null ? '–' : killed}</b></div><div><span>Alertas abertos</span><b>${n(alerts?.length)}</b></div></div>`
  const paused = o.dispatchPaused
    ? `<div class="rs-box rs-hcard" data-key="fl-paused"><div class="r1">${flowChip({ p: ['despacho pausado', 's-int'] }, 'p')}</div><div class="rs-legend" style="margin:0">${esc(o.dispatchPaused)}</div>${flowButtons('fl-paused-act', [{ label: 'Retomar despacho', path: 'resumeDispatch', ok: 'Despacho retomado.', cls: 'cta' }])}</div>`
    : ''
  const need =
    attention.length > 0
      ? `<div class="mono rs-count" data-key="fl-need-c">precisam de você</div><div class="rs-cards" data-key="fl-need">${attention.map((x) => flowRunCard(x, now)).join('')}</div>`
      : ''
  const area = (id: string, href: string, title: string, meta: string) =>
    `<a class="rcard" data-key="fl-a-${id}" href="${href}"><div class="r1"><span class="tg">${esc(title)}</span>${TRACE_SVG.next}</div><div class="r2">${meta}</div></a>`
  const areas = `<div class="mono rs-count" data-key="fl-areas-c">áreas</div><div class="rs-cards flow-grid" data-key="fl-areas">${[
    area('esteira', FLUXO_HREF.esteira, 'Esteira', 'os fluxos desenhados: ver, editar e acompanhar uma execução'),
    area('runs', FLUXO_HREF.runs, 'Execuções', `${n(o.running?.length)} rodando · ${n(o.attention?.length)} paradas`),
    area(
      'queues',
      FLUXO_HREF.queues,
      'Filas',
      o.queues === null
        ? '–'
        : `${plural(o.queues.length, 'fila', 'filas')} · ${o.queues.reduce((s, q) => s + q.queued, 0)} na fila`,
    ),
    area(
      'agents',
      FLUXO_HREF.agents,
      'Agentes',
      o.agents === null
        ? '–'
        : `${plural(o.agents.length, 'agente', 'agentes')} · ${flowTokens(o.agents.reduce((s, a) => s + a.tokens24h, 0))} tokens em 24 h`,
    ),
    area('props', FLUXO_HREF.proposals, 'Propostas', `${n(o.proposalsOpen)} abertas`),
    area(
      'alerts',
      FLUXO_HREF.alerts,
      'Alertas e aparelhos',
      o.alertsPaused ? 'alertas pausados' : `${n(alerts?.length)} abertos`,
    ),
    area(
      'triggers',
      FLUXO_HREF.triggers,
      'Gatilhos',
      o.triggers === null ? '–' : `${o.triggers.total} · ${o.triggers.paused} pausados`,
    ),
  ].join('')}</div>`
  const lines = flowDigestLines(digest?.digest ?? null)
  const digestCard = `<div class="rs-box rs-hcard" data-key="fl-digest"><div class="r1"><span class="tg">Resumo das últimas 24 h</span>${digest?.sentAt ? `<span class="pl">enviado ${traceWhen(digest.sentAt, now)}</span>` : ''}</div>${lines.length > 0 ? `<div class="flow-lines">${lines.map((l) => `<span>${esc(l)}</span>`).join('')}</div>` : '<div class="rs-legend" style="margin:0">lendo…</div>'}${flowButtons('fl-digest-act', [{ label: 'Enviar resumo agora', path: 'sendDigest', ok: 'Resumo enviado.' }])}</div>`
  const dispatch = o.dispatchPaused
    ? ''
    : flowButtons('fl-dispatch', [
        { label: 'Pausar despacho', path: 'pauseDispatch', ok: 'Despacho pausado.', cls: 'danger' },
      ])
  // The Esteira is the first thing on the Fluxo home: as one card among the areas it sat below the summaries and went unseen.
  const canvas = `<a class="rs-box rs-hcard" data-key="fl-esteira" href="${FLUXO_HREF.esteira}" style="display:flex;align-items:center;gap:12px;text-decoration:none"><div style="flex:1"><div class="r1"><span class="tg">Esteira</span></div><div class="rs-legend" style="margin:0">os fluxos desenhados como grafo: acompanhar uma execução, editar passos e ligações</div></div><span class="btn sm cta">Abrir a Esteira</span></a>`
  return `<div class="rs" data-key="fl-home"><div class="rs-top" data-key="fl-top">${head}${sum}${sum2}</div>${canvas}${paused}${need}${areas}${digestCard}${dispatch}</div>`
}

/** cx-env's run filter segments: [id, label, statuses asked for]. */
export const FLUXO_RUN_FILTERS: Array<[string, string, string]> = [
  ['attention', 'Paradas', 'parked,needs_attention'],
  ['running', 'Rodando', 'running'],
  ['done', 'Concluídas', 'done'],
  ['all', 'Todas', ''],
]

/** cx-env `flowRunsScreen`: `runs` null while read. */
export function fluxoRunsHtml(filter: string, runs: FluxoRunCardJson[] | null, err: string | null, now: number) {
  const seg = `<div class="rs-seg flow-seg4" data-key="fr-seg" role="group" aria-label="Filtrar execuções">${FLUXO_RUN_FILTERS.map(([id, label]) => `<button type="button" class="${filter === id ? 'on' : ''}" data-flow-runs="${id}">${label}</button>`).join('')}</div>`
  const top = `<div class="rs-top" data-key="fr-top">${flowBack(FLUXO_HREF.home, 'Fluxo')}${flowHead('Execuções', 'fr-hd')}${seg}</div>`
  if (runs === null) return `<div class="rs rs-list" data-key="fr-list">${top}${flowWait('fr-wait', err)}</div>`
  const body =
    runs.length > 0
      ? `<div class="rs-cards" data-key="fr-cards">${runs.map((x) => flowRunCard(x, now)).join('')}</div>`
      : flowGone('fr-empty', 'Nenhuma execução aqui.')
  return `<div class="rs rs-list" data-key="fr-list">${top}<div class="mono rs-count" data-key="fr-count">${plural(runs.length, 'execução', 'execuções')}</div>${body}</div>`
}

export function flowJson(value: unknown): string {
  if (value === null || value === undefined) return ''
  // An empty object/list is no output to show (an approval or a park step).
  if (typeof value === 'object' && Object.keys(value).length === 0) return ''
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 1)
  return text.length > 4000 ? `${text.slice(0, 4000)}\n…` : text
}

export type FluxoRunHtml = { main: string; side: string; title: string }

/** A run screen that has nothing to draw yet (cx-env's `fr-one` with the back link and one line). */
export const fluxoRunWaitHtml = (gone: boolean, err: string | null) =>
  `<div class="rs" data-key="fr-one">${flowBack(FLUXO_HREF.runs, 'Execuções')}${gone ? flowGone('fr-gone', 'Essa execução não existe mais.') : flowWait('fr-wait', err)}</div>`

/** cx-env `flowRunScreen`: the run, its jobs' resources (`insight`, undefined while read) and the flow's 14 days. */
export function fluxoRunHtml(
  data: FluxoRunDetailJson,
  insight: { jobs: FluxoJobJson[] } | undefined,
  usual: FluxoFlowStatsJson | null,
  now: number,
): FluxoRunHtml {
  const run = data.run
  const id = run.id
  const subject = flowRunSubject(run)
  const reason = flowRunReason(run)
  const cancel: FluxoAct | null =
    run.status === 'running'
      ? { label: 'Cancelar execução', path: 'cancelFlowRun', params: { id }, ok: 'Execução cancelada.', cls: 'danger' }
      : null
  const steps = data.steps
  const end = run.endedAt ?? now
  const running = run.status === 'running'
  const jobs = insight?.jobs ?? []
  const lastStep = steps[steps.length - 1]
  const retry: FluxoAct | null =
    lastStep?.jobId && run.status === 'parked'
      ? {
          label: `Tentar de novo o item ${ref(lastStep.jobId)}`,
          path: 'rerunFlowRun',
          params: { id },
          body: { from: lastStep.node },
          ok: 'Item de volta na fila.',
          cls: 'cta',
        }
      : null
  const pr = typeof run.input?.pr === 'number' ? run.input.pr : null
  const tag = typeof run.input?.tag === 'string' ? run.input.tag : null
  const subjectChip =
    pr !== null
      ? `<a class="pl dk-prn" href="#prs/${pr}">PR #${pr}</a>`
      : subject
        ? `<a class="pl dk-tag" href="${FLUXO_HREF.task(subject)}">${esc(subject)}</a>`
        : ''
  const flowHref = FLUXO_HREF.flow(run.flow)
  const head = dkHead({
    key: 'fr-head',
    eyebrow: 'Fluxo · execução',
    title: `<span class="mono">${ref(run.id)}</span> <a href="${flowHref}">${esc(run.flow)}</a>`,
    chips: `${flowChip(FLOW_RUN_STATUS, run.status)}${subjectChip}`,
    sub: `<span>começou <b>${traceWhen(run.createdAt, now)}</b></span><span>${running ? 'rodando há' : 'durou'} <b>${traceDur(end - run.createdAt)}</b></span><span>por <b>${esc(flowActor(run.actor))}</b></span>${running && run.node ? `<span>passo atual <b class="mono">${esc(run.node)}</b></span>` : ''}`,
    actions: `${flowButtons('fr-act', [cancel, retry])}<a class="btn sm" href="${runHref(run.flow, run.id)}">Ver na Esteira</a><button type="button" class="iconbtn" data-flow-refresh title="Ler de novo" aria-label="Ler de novo">${ICONS.refresh}</button>`,
  })
  // A stopped run a later one of the same flow and TAG/PR took over is history, not something to act on.
  const sup = data.supersededBy ?? null
  const why = sup
    ? `<div class="dk-banner warn" data-key="fr-why">${TRACE_SVG.warn}<div><b>Substituída pela execução <a href="${FLUXO_HREF.run(sup.id)}">${ref(sup.id)}</a> (${esc((FLOW_RUN_STATUS[sup.status] ?? [sup.status])[0])})</b>nada a fazer aqui. Parou antes por: ${esc(reason ?? '–')}</div></div>`
    : reason
      ? `<div class="dk-banner ${run.status === 'needs_attention' ? 'warn' : 'bad'}" data-key="fr-why">${TRACE_SVG.warn}<div><b>Por que parou</b>${esc(reason)}</div></div>`
      : ''
  const failed = steps.filter((s) => s.status === 'failed').length
  const retries = steps.filter((s) => s.attempt > 1).length
  const peaks = jobs.map((j) => j.peakRssMb).filter((v): v is number => v !== null)
  const waits = jobs.map((j) => j.waitMs).filter((v): v is number => v !== null)
  const rss = jobs.flatMap((j) => j.samples).sort((a, b) => a[0] - b[0])
  const cpu = jobs.map((j) => j.meanCpuPct).filter((v): v is number => v !== null)
  const durNow = end - run.createdAt
  const tiles = dkStats('fr-tiles', [
    {
      label: 'Duração',
      value: traceDur(durNow),
      sub: usual?.p50Ms
        ? `p50 do fluxo <b>${traceDur(usual.p50Ms)}</b>${usual.p90Ms && durNow > usual.p90Ms && !running ? ' · acima do p90' : ''}`
        : 'sem histórico do fluxo',
      tone: running ? 'run' : usual?.p90Ms && durNow > usual.p90Ms ? 'warn' : undefined,
      spark: usual
        ? dkSpark(usual.durationPerDay, {
            label: 'Duração mediana por dia (14 dias)',
            tips: dkTips(usual.perDay, usual.durationPerDay, traceDur),
            tone: 's1',
          })
        : '',
    },
    {
      label: 'Passos',
      value: String(steps.length),
      sub: failed > 0 ? `<b>${failed}</b> com falha` : 'nenhum com falha',
      tone: failed > 0 ? 'bad' : steps.length > 0 ? 'ok' : undefined,
    },
    {
      label: 'Retentativas',
      value: String(retries),
      sub: retries > 0 ? plural(retries, 'passo repetido', 'passos repetidos') : 'nenhuma',
      tone: retries > 0 ? 'warn' : undefined,
    },
    {
      label: 'Pico de RAM',
      value: peaks.length > 0 ? dkMb(Math.max(...peaks)) : '–',
      sub:
        cpu.length > 0
          ? `CPU média <b>${Math.round(cpu.reduce((a, b) => a + b, 0) / cpu.length)}%</b>`
          : insight === undefined
            ? 'lendo…'
            : 'sem amostras',
      spark:
        rss.length > 1
          ? dkSpark(
              rss.map((p) => p[1]),
              {
                label: 'RAM ao longo da execução',
                tips: rss.map((p) => `${traceHm(new Date(p[0]))}: ${dkMb(p[1])}`),
                tone: 's4',
              },
            )
          : '',
    },
    {
      label: 'Espera na fila',
      value: waits.length > 0 ? traceDur(waits.reduce((a, b) => a + b, 0)) : '–',
      sub: jobs.length > 0 ? plural(jobs.length, 'item do motor', 'itens do motor') : 'nenhum item do motor',
    },
  ])
  // Timeline of the steps (Temporal/Inngest): each bar from its start to its end; an open step is striped to now.
  const STEP_TONE: Record<string, string> = { done: 'ok', failed: 'bad', running: 'run', waiting: 'warn' }
  const gantt =
    steps.length === 0
      ? '<div class="dk-empty">Nenhum passo ainda.</div>'
      : dkGantt(
          'frg',
          steps.map((s) => {
            const start = s.startedAt ?? run.createdAt
            const stop = s.endedAt ?? (running ? null : end)
            const [label] = FLOW_STEP_STATUS[s.status] ?? [s.status]
            return {
              label: `${s.seq}. ${s.node}`,
              sub: `${esc(NODE_TYPE[s.type] ?? s.type)} · ${traceDur((stop ?? now) - start)}${s.attempt > 1 ? ` · tentativa ${s.attempt}` : ''}`,
              start,
              end: stop,
              tone: STEP_TONE[s.status] ?? 'idle',
              tip: `${s.node}: ${label} · ${traceDur((stop ?? now) - start)}${s.failureClass ? ` · falha ${s.failureClass}` : ''}${s.jobId ? ` · item ${ref(s.jobId)}` : ''}`,
            }
          }),
          run.createdAt,
          end,
          (ms) => traceDur(ms),
        )
  const timeline = dkCard({
    key: 'fr-gantt',
    title: 'Linha do tempo',
    meta: `<span>${traceClock(run.createdAt, end)}</span>`,
    body: gantt,
  })
  // Steps: the registry (status, attempt, failure class, item), then each step's output and error, collapsed.
  const stepRows = steps.map((s) => [
    `${s.seq}. ${esc(s.node)}`,
    esc(NODE_TYPE[s.type] ?? s.type),
    flowChip(FLOW_STEP_STATUS, s.status),
    s.attempt > 1 ? String(s.attempt) : '1',
    s.failureClass ? esc(s.failureClass) : '–',
    s.jobId ? ref(s.jobId) : '–',
    s.startedAt && s.endedAt ? traceDur(s.endedAt - s.startedAt) : '–',
  ])
  const outs = steps
    .map((s) => {
      const out = flowJson(s.output)
      if (!out && !s.error) return ''
      return `<details class="dk-out" data-key="fro-${s.id}"${s.error ? ' open' : ''}><summary>${s.seq}. ${esc(s.node)}${s.error ? `<span class="e">${esc((s.error.split('\n')[0] ?? '').slice(0, 160))}</span>` : ' · saída'}</summary>${s.error ? `<pre>${esc(s.error.slice(0, 2000))}</pre>` : ''}${out ? `<pre>${esc(out)}</pre>` : ''}</details>`
    })
    .join('')
  const stepsCard = dkCard({
    key: 'fr-steps',
    title: 'Passos',
    meta: `<span>${steps.length}</span>`,
    body:
      steps.length === 0
        ? '<div class="dk-empty">Nenhum passo ainda.</div>'
        : `${dkTable(
            'frt',
            [
              ['Passo', 'mono'],
              ['Tipo'],
              ['Situação'],
              ['Tentativa', 'num'],
              ['Falha', 'mono'],
              ['Item', 'mono'],
              ['Duração', 'num'],
            ],
            stepRows,
          )}${outs ? `<div>${outs}</div>` : ''}`,
  })
  // Resources: one row per kernel job (queue wait, RAM peak and curve, CPU), the item's queue linked.
  const jobRows = jobs.map((j) => [
    ref(j.jobId),
    j.queue ? `<a href="${FLUXO_HREF.queues}">${esc(j.queue)}</a>` : '–',
    esc(JOB_STATE[j.state ?? ''] ?? j.state ?? '–'),
    j.waitMs === null ? '–' : traceDur(j.waitMs),
    dkMb(j.peakRssMb),
    j.meanCpuPct === null ? '–' : `${Math.round(j.meanCpuPct)}%`,
    j.samples.length > 1
      ? dkSpark(
          j.samples.map((p) => p[1]),
          {
            label: `RAM do item ${ref(j.jobId)}`,
            tips: j.samples.map((p) => `${traceHm(new Date(p[0]))}: ${dkMb(p[1])}`),
            tone: 's4',
            h: 20,
          },
        )
      : '–',
  ])
  const resources =
    jobs.length === 0
      ? ''
      : dkCard({
          key: 'fr-res',
          title: 'Recursos',
          meta: '<span>itens do motor</span>',
          body: dkTable(
            'frj',
            [
              ['Item', 'mono'],
              ['Fila'],
              ['Estado'],
              ['Espera', 'num'],
              ['Pico de RAM', 'num'],
              ['CPU média', 'num'],
              ['RAM no tempo'],
            ],
            jobRows,
          ),
        })
  // Side: properties, related screens, the flow's usual numbers, child runs.
  const props = dkCard({
    key: 'fr-props',
    title: 'Propriedades',
    body: dkKv([
      ['Fluxo', `<a href="${flowHref}">${esc(run.flow)}</a>`],
      ['Versão', `<span class="mono">${esc(run.flowVersion)}</span>`],
      ['Situação', flowChip(FLOW_RUN_STATUS, run.status)],
      ['Iniciada por', esc(flowActor(run.actor))],
      ['Começou', traceWhen(run.createdAt, now)],
      ['Terminou', run.endedAt ? traceWhen(run.endedAt, now) : null],
      ['Passo atual', run.node ? `<span class="mono">${esc(run.node)}</span>` : null],
      ['Resultado', run.outcome ? esc(FLOW_OUTCOME[run.outcome] ?? run.outcome) : null],
      ['Execução mãe', null],
    ]),
  })
  const enc = tag ? encodeURIComponent(tag) : ''
  const links = `${pr !== null ? dkLink(`#prs/${pr}`, 'PR', `<span class="dk-prn">#${pr}</span>`) : ''}${tag ? `${dkLink(FLUXO_HREF.task(tag), 'Task', `<span class="dk-tag">${esc(tag)}</span>`)}${dkLink(`#linear/issue/${enc}`, 'Linear', 'card no Linear')}${dkLink('#trace', 'Rastro', 'execuções desta TAG', '', ` data-dk-trace="${esc(tag)}"`)}` : ''}${dkLink(flowHref, 'Fluxo', `${esc(run.flow)}: histórico e saúde`)}`
  const related = dkCard({ key: 'fr-rel', title: 'Relacionados', body: `<div class="dk-links">${links}</div>` })
  const mini = usual
    ? dkCard({
        key: 'fr-usual',
        title: 'Este fluxo em 14 dias',
        meta: `<a href="${flowHref}">abrir</a>`,
        body: `<div class="dk-mini"><div class="row"><span><b>${usual.total}</b>execuções</span><span><b>${dkPct(usual.successRate)}</b>concluídas</span><span><b>${usual.p50Ms === null ? '–' : traceDur(usual.p50Ms)}</b>p50</span><span><b>${usual.p90Ms === null ? '–' : traceDur(usual.p90Ms)}</b>p90</span></div>${dkColumns('fr-mini-cols', dkColumnsOf(usual.perDay), DK_RUN_SERIES, { label: 'Execuções por dia', unit: ['execução', 'execuções'] })}</div>`,
      })
    : ''
  const children = data.children as Array<{ id: string; status: string }>
  const kids =
    children.length > 0
      ? dkCard({
          key: 'fr-kids',
          title: 'Execuções filhas',
          meta: `<span>${children.length}</span>`,
          body: dkFeed(
            'frk',
            children.map((c) => ({
              tone: dkRunTone(c.status),
              title: `<span class="mono">${ref(c.id)}</span> ${esc((FLOW_RUN_STATUS[c.status] ?? [c.status])[0])}`,
              href: FLUXO_HREF.run(c.id),
            })),
          ),
        })
      : ''
  return {
    main: `${flowBack(FLUXO_HREF.runs, 'Execuções')}${head}${why}${tiles}${timeline}${stepsCard}${resources}`,
    side: `${props}${related}${mini}${kids}`,
    title: `Execução ${ref(run.id)}`,
  }
}
