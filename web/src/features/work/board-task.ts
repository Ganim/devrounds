import type { FlowRunSummaryJson, PullRequestJson, TaskView } from '../../data/contract.ts'
import { traceDur, traceTaskChip, traceWhen } from '../../lib/trace-format.ts'
import { dkCard, dkFeed, dkGantt } from '../../ui/v2/detail-kit.ts'
import { ago } from '../../ui/v2/format.ts'
import { esc, md } from '../../ui/v2/md.ts'
import { ciOf, prStateOf, stopText } from './board.ts'

// cx-env V2's board-task modal pieces (page-v2.html @44fc265 `btTimeline`, the Tentativas card, `runTaskRow`, `prChip`,
// `presenceLine`) over DevRounds flow runs and Atividade (trace) runs: the same markup, so v2.css draws the same pixels.

const PR_STATE: Record<string, string> = { open: 'aberta', draft: 'rascunho', merged: 'mergeada', closed: 'fechada' }
const CI_LABEL: Record<string, string> = { pass: 'CI verde', fail: 'CI vermelho', pending: 'CI rodando' }
const STEP_STATUS: Record<string, [string, string]> = {
  ok: ['ok', 'ok'],
  fail: ['falhou', 'bad'],
  abort: ['abortada', 'bad'],
  skipped: ['pulada', 'idle'],
}

/** An Atividade row of the task (GET /trace/runs?tag=). */
export type TraceTry = {
  id: string
  tag: string
  pipeline: string
  status: string
  runStatus?: string
  taskStatus?: string
  chainStatus?: string | null
  startedAt: number
  lastSignalAt?: number
  durationMs: number
  total: { output: number }
}
/** One Atividade run with its steps (GET /trace/runs/:id). */
export type TraceDetail = {
  run: { startedAt: number }
  status: string
  endAt: number
  steps: Array<{
    name: string
    startedAt: number
    endedAt: number | null
    status: string | null
    detail: string | null
  }>
}

/** cx-env's run groups: a flow run's state as the panel words it. */
type Group = 'active' | 'done' | 'stopped'
const groupOf = (run: FlowRunSummaryJson): Group =>
  run.state === 'running' ? 'active' : run.state === 'done' ? 'done' : 'stopped'
const GROUP_COUNT: Record<Group, [string, string]> = {
  active: ['em andamento', 'em andamento'],
  done: ['concluída', 'concluídas'],
  stopped: ['parada', 'paradas'],
}

/** cx-env runSummary: "1 em andamento · 2 concluídas", empty groups left out. */
export function runSummary(runs: FlowRunSummaryJson[]): string {
  return (['active', 'done', 'stopped'] as const)
    .map((g): [Group, number] => [g, runs.filter((r) => groupOf(r) === g).length])
    .filter(([, n]) => n > 0)
    .map(([g, n]) => `${n} ${GROUP_COUNT[g][n === 1 ? 0 : 1]}`)
    .join(' · ')
}

/** cx-env prChip: the PR as a link with its CI dot. */
export function prChipHtml(pr: PullRequestJson): string {
  const state = prStateOf(pr)
  const ci = ciOf(pr)
  const tip = [`PR #${pr.number}`, PR_STATE[state] ?? state, ci ? CI_LABEL[ci] : 'CI sem leitura', pr.title]
    .filter(Boolean)
    .join(' · ')
  const inner = `<span class="ci ${state === 'merged' ? 'merged' : (ci ?? '')}"></span>#${pr.number}`
  const href = pr.url ?? `#/pulls/${pr.id}`
  return `<a class="${esc(state)}" href="${esc(href)}"${pr.url ? ' target="_blank" rel="noreferrer"' : ''} title="${esc(tip)}">${inner}</a>`
}

/** cx-env runTaskRow: the task, when, why it stopped, its PR; a click opens the run on its flow's graph. */
export function runRowHtml(run: FlowRunSummaryJson, title: string | null, pr: PullRequestJson | null, href: string) {
  const g = groupOf(run)
  const when =
    g === 'active'
      ? `há ${ago(run.startedAt)}`
      : run.endedAt
        ? `${g === 'done' ? 'concluída' : 'parou'} há ${ago(run.endedAt)}`
        : ''
  const meta = [g === 'active' ? run.node : null, when].filter(Boolean).join(' · ')
  const why = g === 'stopped' ? stopText(run.reason ?? 'parked') : null
  const dot = g === 'active' ? 'live' : g === 'done' ? 'ok' : 'down'
  return `<div class="rtask g-${g} click" data-key="rt-${esc(run.id)}" data-go="${esc(href)}">
      <span class="dot ${dot}"></span>
      <div class="rt-main"><div class="rt-ttl"><span class="mono">${esc(run.task ?? run.flow)}</span>${title ? ` <span class="rt-name">· ${esc(title)}</span>` : ''}</div>
      <div class="rt-sub">${esc(meta)}</div>${why ? `<div class="rt-why" title="${esc(run.reason ?? '')}">${esc(why)}</div>` : ''}</div>
      <div class="rt-side">${pr ? `<span class="prs">${prChipHtml(pr)}</span>` : ''}</div>
    </div>`
}

/** cx-env btTimeline: the newest Atividade run of the task as a Gantt of its steps. */
export function timelineHtml(tries: TraceTry[] | null, detail: TraceDetail | null, now = Date.now()): string {
  const card = (body: string, meta?: string) => dkCard({ key: 'bt-gantt', title: 'Linha do tempo', meta, body })
  if (tries === null) return card('<div class="dk-empty">lendo…</div>')
  const latest = tries[0]
  if (!latest) return card('<div class="dk-empty">Nenhuma execução desta task na Atividade.</div>')
  const meta = `<a href="#trace/${esc(latest.id)}">/${esc(latest.pipeline)} #${esc(latest.id.slice(0, 4))} na Atividade</a>`
  if (!detail) return card('<div class="dk-empty">lendo…</div>', meta)
  const running = detail.status === 'running'
  const end = running ? now : detail.endAt
  const steps = detail.steps
  const spans = steps.map((s, i) => s.endedAt ?? steps[i + 1]?.startedAt ?? end)
  const body =
    steps.length === 0
      ? '<div class="dk-empty">Essa execução não registrou etapas.</div>'
      : dkGantt(
          'bt-g',
          steps.map((s, i) => {
            const live = s.endedAt === null && running && i === steps.length - 1
            const [label, tone] =
              s.endedAt === null
                ? [live ? 'em andamento' : 'aberta', live ? 'run' : 'idle']
                : (STEP_STATUS[s.status ?? ''] ?? [s.status ?? 'sem status', 'idle'])
            const d = Math.max(0, spans[i] - s.startedAt)
            return {
              label: s.name,
              sub: `${traceDur(d)} · ${label}`,
              start: s.startedAt,
              end: live ? null : spans[i],
              tone,
              tip: `${s.name}: ${label} · ${traceDur(d)}${s.detail ? `\n${s.detail}` : ''}`,
            }
          }),
          detail.run.startedAt,
          end,
          (ms) => traceDur(ms),
        )
  return card(body, meta)
}

/** cx-env's "Tentativas no Rastro": every Atividade run of the task, when it has more than one. */
export function triesHtml(tries: TraceTry[] | null, merged: ReadonlySet<string>, now = Date.now()): string {
  if (!tries || tries.length <= 1) return ''
  return dkCard({
    key: 'bt-tries',
    title: 'Tentativas na Atividade',
    meta: `<span>${tries.length}</span>`,
    body: dkFeed(
      'bt-tf',
      tries.map((x) => {
        const [label] = traceTaskChip(x, now, merged)
        return {
          tone: x.status === 'running' ? 'run' : 'idle',
          title: `<span class="mono">/${esc(x.pipeline)} #${esc(x.id.slice(0, 4))}</span>`,
          meta: `${traceWhen(x.startedAt, now)} · ${traceDur(x.durationMs)} · ${esc(label)}`,
          href: `#trace/${x.id}`,
        }
      }),
    ),
  })
}

/**
 * Column 1 below the property boxes (cx-env linearIssueBody in the modal): the description and, in place of Linear's
 * comments, the plan task's criteria, each a comment-like box saying who checked it and when.
 */
export function taskTextHtml(task: TaskView, now = Date.now()): string {
  const criteria = task.criteria
  const met = criteria.filter((c) => c.checked).length
  const rows = criteria
    .map((c) => {
      const who = c.checked
        ? `Conferido${c.checkedBy ? ` por ${esc(c.checkedBy)}` : ''}${c.checkedAt ? ` · há ${ago(c.checkedAt, now)}` : ''}`
        : 'Em aberto'
      return `<div class="lcomment" data-key="lc-${c.position}"><div class="who">${who}</div><div class="lmd">${md(c.text)}</div></div>`
    })
    .join('')
  return `<div class="groupname">Descrição</div>${task.description.trim() ? `<div class="lmd">${md(task.description)}</div>` : '<div class="dim">Sem descrição.</div>'}
      <div class="groupname">Critérios${criteria.length ? ` · ${met}/${criteria.length}` : ''}</div>${rows || '<div class="dim">Nenhum critério.</div>'}`
}

/**
 * cx-env presenceLine over the task's flow runs: who is on it now, or why nobody is. The executor is the delivery
 * flow's agent, the round flow's is its fix round.
 */
export function presenceHtml(runs: FlowRunSummaryJson[], pr: PullRequestJson | null, deliveryFlow: string): string {
  const newest = runs[0]
  if (!newest) return ''
  const live = runs.find((r) => r.state === 'running') ?? null
  let text: string
  let tone: string
  if (live) {
    text = `Executor trabalhando agora · há ${ago(live.startedAt)}`
    tone = 'live'
  } else if (newest.state === 'parked' || newest.state === 'cancelled') {
    const since = newest.endedAt ? ` há ${ago(newest.endedAt)}` : ''
    text = `Ninguém: a execução ${newest.id.slice(0, 8)} parou${since}${newest.reason ? ` · ${stopText(newest.reason)}` : ''}`
    tone = 'down'
  } else {
    const waitsFor = !pr
      ? null
      : pr.state === 'merged'
        ? 'PR mergeada'
        : pr.state === 'closed'
          ? 'PR fechada'
          : 'a PR espera CI, revisão ou merge'
    const since = newest.endedAt ? ` há ${ago(newest.endedAt)}` : ''
    text = `Ninguém agora: a última ${newest.flow === deliveryFlow ? 'execução' : 'rodada de correção'} terminou${since}${waitsFor ? ` · ${waitsFor}` : ''}`
    tone = ''
  }
  return `<div class="sub2 task-presence" data-key="presence"><span class="dot ${tone}" style="display:inline-block;margin-right:8px"></span>${esc(text)}</div>`
}
