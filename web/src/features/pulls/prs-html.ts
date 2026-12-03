import type { ConflictMapJson, PullRequestJson } from '../../data/contract.ts'
import { type TraceRunRow, traceCount, traceDur, traceTaskChip, traceWhen } from '../../lib/trace-format.ts'
import { V1_ICONS } from '../../ui/v1/icons.ts'
import {
  dkCard,
  dkEsc,
  dkFeed,
  dkHead,
  dkKv,
  dkPage,
  dkSide,
  dkStats,
  dkTable,
  runHref,
  TRACE_SVG,
} from '../../ui/v2/detail-kit.ts'

export { dkPage, dkSide, runHref, TRACE_SVG }

// The PRs screen (P5-T56): cx-env page.html @7d69dd2 `prsScreen`, `prsRowHtml`, `prsDetailScreen` and the rules of
// src/ui/pr-format.ts, as the same HTML strings (rendered by ui/v2/html.tsx), so the DOM, classes and words are the
// panel's. Edit only against cx-env. What DevRounds does not record is said where it is mapped (`rowOf`).

const esc = dkEsc
const ICONS = V1_ICONS
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
const safeUrl = (u: string | null | undefined) => (/^https?:\/\//i.test(String(u ?? '')) ? esc(u) : '#')
/** A related entity: label, value (HTML), chevron (or a chip). */
const dkLink = (href: string, k: string, v: string, tail = '') =>
  `<a class="dk-link" href="${esc(href)}"${/^https?:\/\//i.test(href) ? ' target="_blank" rel="noreferrer"' : ''}><span class="k">${esc(k)}</span><span class="v">${v}</span>${tail || TRACE_SVG.next}</a>`

/* ---------- pr-format.ts ---------- */

type Ci = 'green' | 'red' | 'pending' | 'none'
type Round = { runId: string; flow: string; status: string; startedAt: number; endedAt: number | null }
export type PrRow = {
  id: string
  pr: number
  tag: string | null
  title: string
  state: 'open' | 'merged' | 'closed'
  draft: boolean
  url: string | null
  branch: string
  ci: { state: Ci; failing: string[] }
  pendingChecks: number
  failedChecks: number
  kody: string
  threads: { kody: number; human: number }
  human: 'approved' | 'changes' | null
  reviewers: { approved: string[]; changes: string[] }
  conflict: boolean | null
  behind: boolean | null
  headAt: number | null
  updatedAt: number
  live: { runId: string } | null
  round: Round | null
  lastRound: Round | null
  rounds: Round[]
  posted: boolean
  // Newest first. `channelId` is the destination the server keys posts by: a channel's id, or `@<person id>` for a DM.
  posts: {
    channelName: string
    channelId: string
    kind: 'user' | 'channel'
    permalink: string | null
    postedAt: number
  }[]
  repo: string
}

const PR_STALL_MS = 30 * 60_000
const prNeedsAction = (r: PrRow) =>
  r.state === 'open' &&
  (r.ci.state === 'red' || r.kody === 'changes' || r.threads.kody + r.threads.human > 0 || r.conflict === true)
export function prGroup(r: PrRow, now: number): 'stalled' | 'action' | 'fixing' | 'waiting' | 'merged' {
  if (r.state !== 'open') return 'merged'
  if (r.live !== null) return 'fixing'
  if (!prNeedsAction(r)) return 'waiting'
  return r.headAt === null || now - r.headAt >= PR_STALL_MS ? 'stalled' : 'action'
}
const PR_SECTIONS: [string, string][] = [
  ['action', 'Precisa de ação'],
  ['fixing', 'Em correção'],
  ['waiting', 'Aguardando review/CI'],
  ['merged', 'Mergeadas'],
]
export const PR_FILTERS: [string, string, string][] = [
  ['all', 'Todas', 'todas as PRs: abertas e as mergeadas ou fechadas nos últimos 7 dias'],
  ['stalled', 'Paradas', 'paradas: precisam de ação, ninguém está corrigindo e o último commit tem mais de 30 min'],
  ['ci', 'CI vermelho', 'CI vermelho: pelo menos um check falhou'],
  ['kody', 'Kody pediu mudanças', 'kody pediu mudanças ou deixou threads abertas'],
  ['conflict', 'Conflito', 'conflito com a trunk'],
  ['fixing', 'Em correção', 'em correção: uma rodada do pr-round está na fila ou rodando'],
  ['norfr', 'Sem RFR', 'abertas sem pedido de review publicado no Slack'],
  ['merged', 'Mergeadas', 'mergeadas ou fechadas nos últimos 7 dias'],
]
function prMatches(r: PrRow, filter: string, now: number): boolean {
  switch (filter) {
    case 'stalled':
      return prGroup(r, now) === 'stalled'
    case 'ci':
      return r.state === 'open' && r.ci.state === 'red'
    case 'kody':
      return r.state === 'open' && (r.kody === 'changes' || r.threads.kody > 0)
    case 'conflict':
      return r.state === 'open' && r.conflict === true
    case 'fixing':
      return r.state === 'open' && r.live !== null
    case 'norfr':
      return r.state === 'open' && !r.posted
    case 'merged':
      return r.state !== 'open'
    default:
      return true
  }
}
export function prFilter(rows: PrRow[], opts: { term: string; filter: string; now: number }) {
  const term = opts.term.trim().toLowerCase().replace(/^#/, '')
  const searched =
    term === ''
      ? rows
      : rows.filter(
          (r) =>
            String(r.pr).includes(term) ||
            (r.tag ?? '').toLowerCase().includes(term) ||
            r.title.toLowerCase().includes(term),
        )
  const counts: Record<string, number> = {}
  for (const [id] of PR_FILTERS) counts[id] = searched.filter((r) => prMatches(r, id, opts.now)).length
  return { rows: searched.filter((r) => prMatches(r, opts.filter, opts.now)), counts }
}
function prSections(rows: PrRow[], now: number) {
  const by: Record<string, PrRow[]> = { action: [], fixing: [], waiting: [], merged: [] }
  for (const r of rows) {
    const g = prGroup(r, now)
    by[g === 'stalled' ? 'action' : g].push(r)
  }
  const recent = (a: PrRow, b: PrRow) => b.updatedAt - a.updatedAt || b.pr - a.pr
  by.action.sort(
    (a, b) => Number(prGroup(b, now) === 'stalled') - Number(prGroup(a, now) === 'stalled') || recent(a, b),
  )
  by.fixing.sort(recent)
  by.waiting.sort(recent)
  by.merged.sort(recent)
  return PR_SECTIONS.map(([id, title]) => ({ id, title, rows: by[id] })).filter((s) => s.rows.length > 0)
}
export function prAgo(at: number, now: number): string {
  const ms = Math.max(0, now - at)
  if (ms < 60_000) return 'agora'
  if (ms < 3_600_000) return `há ${Math.floor(ms / 60_000)} min`
  if (ms < 86_400_000) return `há ${Math.floor(ms / 3_600_000)}h`
  const days = Math.floor(ms / 86_400_000)
  return `há ${days} ${days === 1 ? 'dia' : 'dias'}`
}
export function prTitleWithoutTag(title: string, tag: string | null): string {
  if (tag === null || tag === '') return title.trim()
  const quoted = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const out = title
    .replace(new RegExp(`[\\[(]?\\b${quoted}\\b[\\])]?\\s*[:–—-]?`, 'g'), ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[:–—-]\s*/, '')
    .replace(/\s*[:–—-]$/, '')
    .trim()
  return out === '' ? title.trim() : out
}
export const prPostWhere = (p: { channelName: string }) =>
  p.channelName.startsWith('@') ? p.channelName : `#${p.channelName}`
const PR_CI: Record<string, [string, string]> = {
  green: ['verde', 'ok'],
  red: ['vermelho', 'bad'],
  pending: ['pendente', 'run'],
  none: ['sem CI', 'idle'],
}
const PR_KODY: Record<string, [string, string]> = {
  approved: ['aprovado', 'ok'],
  changes: ['pediu mudanças', 'bad'],
  commented: ['comentou', 'warn'],
  pending: ['pendente', 'idle'],
}
const PR_HUMAN: Record<string, [string, string]> = {
  approved: ['aprovada', 'ok'],
  changes: ['pediu mudanças', 'bad'],
  required: ['aguardando', 'idle'],
}
const PR_LIFECYCLE: Record<string, [string, string]> = {
  open: ['aberta', 'run'],
  merged: ['mergeada', 'ok'],
  closed: ['fechada', 'idle'],
}
const PR_ROUND_STATUS: Record<string, string> = {
  done: 'concluída',
  parked: 'parou',
  cancelled: 'cancelada',
  needs_attention: 'precisa de você',
}
const DK_RUN_TONE: Record<string, string> = {
  done: 'ok',
  running: 'run',
  parked: 'bad',
  needs_attention: 'warn',
  cancelled: 'idle',
}
const dkRunTone = (status: string) => DK_RUN_TONE[status] ?? 'idle'

/* ---------- DevRounds row -> the panel's row ---------- */

const LIVE_RUN = new Set(['running'])
const TAG = /\b[A-Z][A-Z0-9]*-\d+\b/
const ms = (at: string | null) => (at === null ? null : Date.parse(at))
/** A flow run's link: the flow open in observe mode on that run (features/flows/FlowsPage.tsx). */

/**
 * One DevRounds pull request as the row cx-env's pr-panel.ts builds. Kody, threads, reviewers, failing checks and the
 * head commit's time come from the reconciliation's review read (`detail`, P5-T78); before its first pass kody reads
 * pending and the host's last update stands in for the head time. A "round" is a live flow run of the pull request or
 * its task (a trigger's fix run is cx-env's pr-round).
 */
export function rowOf(pr: PullRequestJson): PrRow {
  const d = pr.detail
  const rounds: Round[] = pr.flowRuns.map((f) => ({
    runId: f.id,
    flow: f.flow,
    status: f.state,
    startedAt: Date.parse(f.startedAt),
    endedAt: ms(f.endedAt),
  }))
  const round = rounds.find((r) => LIVE_RUN.has(r.status)) ?? null
  const ci: Ci = pr.ci === 'success' ? 'green' : pr.ci === 'failure' ? 'red' : pr.ci === 'pending' ? 'pending' : 'none'
  return {
    id: pr.id,
    pr: pr.number,
    tag: pr.task ?? (pr.title ?? '').match(TAG)?.[0] ?? null,
    title: pr.title ?? '',
    state: pr.state,
    draft: pr.draft === true,
    url: pr.url,
    branch: pr.headRef ?? '',
    ci: { state: ci, failing: d?.failing ?? [] },
    pendingChecks: pr.checks.pending,
    failedChecks: pr.checks.failure,
    kody: d?.kody ?? 'pending',
    threads: d?.threads ?? { kody: 0, human: 0 },
    human: pr.review === 'approved' ? 'approved' : pr.review === 'changes_requested' ? 'changes' : null,
    reviewers: d?.reviewers ?? { approved: [], changes: [] },
    conflict: pr.mergeable === false ? true : pr.mergeable === true ? false : null,
    behind: pr.behind,
    headAt: ms(d?.headAt ?? pr.sourceUpdatedAt),
    updatedAt: Date.parse(pr.lastEventAt),
    live: round ? { runId: round.runId } : null,
    round,
    lastRound: rounds.find((r) => !LIVE_RUN.has(r.status)) ?? null,
    rounds,
    posted: pr.reviewPosts.length > 0,
    // The label stored at post time (`#canal`, `@Fulano`); a one-click RFR to the member's own conversation has none.
    posts: pr.reviewPosts.map((p) => ({
      channelName: (p.label ?? p.conversation).replace(/^#/, ''),
      channelId: p.conversation,
      kind: p.conversation.startsWith('@') ? 'user' : 'channel',
      permalink: p.url,
      postedAt: Date.parse(p.postedAt),
    })),
    repo: pr.repo,
  }
}

/* ---------- the row's cells ---------- */

function prsCi(x: PrRow): [string, string, string] {
  if (x.state !== 'open') return ['', '', '']
  const [label, cls] = PR_CI[x.ci.state] ?? [x.ci.state, 'idle']
  const failing = x.ci.failing
  const text =
    x.ci.state === 'red' && failing.length > 0
      ? `CI ${label}: ${failing[0]}${failing.length > 1 ? ` +${failing.length - 1}` : ''}`
      : `CI ${label}`
  const tip =
    x.ci.state === 'red'
      ? `Falharam: ${failing.join(', ') || 'checks'}`
      : x.ci.state === 'pending'
        ? plural(x.pendingChecks, 'check rodando ou esperado', 'checks rodando ou esperados')
        : ''
  return [text, cls, tip]
}
function prsKody(x: PrRow): [string, string, string] {
  if (x.state !== 'open') return ['', '', '']
  const [label, cls] = PR_KODY[x.kody] ?? [x.kody, 'idle']
  const open = x.threads.kody + x.threads.human
  const tip = `${plural(x.threads.kody, 'thread aberta do kody', 'threads abertas do kody')} · ${plural(x.threads.human, 'de humano', 'de humanos')}`
  return [
    `kody ${label}${open > 0 ? ` (${plural(open, 'thread', 'threads')})` : ''}`,
    open > 0 && cls === 'ok' ? 'warn' : cls,
    tip,
  ]
}
/** "corrigindo agora" (a live flow run), "parada", else the last run's outcome. */
function prsWho(x: PrRow, now: number): [string, string] {
  const g = prGroup(x, now)
  if (x.round) {
    const what = x.round.status === 'running' ? 'corrigindo agora' : 'na fila para corrigir'
    return [
      `<a href="${esc(runHref(x.round.flow, x.round.runId))}" title="Execução do ${esc(x.round.flow)}">${what} · desde ${esc(prAgo(x.round.startedAt, now).replace(/^há /, ''))}</a>`,
      'run',
    ]
  }
  const last = x.lastRound
  const lastText = last
    ? `última rodada: ${esc(PR_ROUND_STATUS[last.status] ?? last.status)} · ${esc(prAgo(last.endedAt ?? last.startedAt, now))}`
    : ''
  const lastLink = last
    ? `<a href="${esc(runHref(last.flow, last.runId))}" title="${esc(`Execução do ${last.flow}`)}">${lastText}</a>`
    : ''
  if (g === 'stalled')
    return [
      `parada${x.headAt ? ` · último commit ${esc(prAgo(x.headAt, now))}` : ''}${last ? ` · ${lastLink}` : ''}`,
      'bad',
    ]
  if (last) return [lastLink, 'idle']
  return [x.state === 'open' ? 'ninguém' : '', 'idle']
}
function prsSlackCell(x: PrRow, now: number): [string, string] {
  const p = x.posts[0]
  if (p) {
    const text = `RFR em ${esc(prPostWhere(p))} ${esc(prAgo(p.postedAt, now))}`
    return [
      p.permalink
        ? `<a href="${safeUrl(p.permalink)}" target="_blank" rel="noreferrer" title="Abrir a mensagem no Slack">${text}</a>`
        : text,
      'ok',
    ]
  }
  return [x.state === 'open' ? '<span class="none">sem RFR</span>' : '', 'idle']
}
const PRS_DOT: Record<string, string> = { stalled: 'c-bad', action: 'c-bad', fixing: 'c-run', waiting: 'c-warn' }
const PRS_CHECK =
  '<svg class="pck-ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
function prsHuman(x: PrRow): [string, string, string] {
  if (x.state !== 'open' || !x.human) return ['', 'idle', '']
  const [label, cls] = PR_HUMAN[x.human] ?? [x.human, 'idle']
  const people = x.human === 'approved' ? x.reviewers.approved : x.reviewers.changes
  const names = people.length === 0 ? '' : `${esc(people[0])}${people.length > 1 ? ` +${people.length - 1}` : ''}`
  const tip = people.length === 0 ? `review ${label}` : `review ${label} por ${people.join(', ')}`
  // Approved with a name: the check and who already say it. Changes requested keeps its label: a bare name would read
  // as an approval (cx-env, 05/11/2026).
  if (x.human === 'approved') return [`${PRS_CHECK}${names || `review ${esc(label)}`}`, cls, tip]
  return [`review ${esc(label)}${names ? ` · ${names}` : ''}`, cls, tip]
}

/* ---------- conflicts between pull requests (cx-env pr-conflicts.ts, `prConflict*`) ---------- */

/**
 * cx-env's conflict report. DevRounds' map (engines/webhooks/merge.ts) is a file overlap, not a simulated merge, so a
 * pair here changes the same files and may still merge cleanly; a trunk conflict is the host's `mergeable: false`,
 * which names no files.
 */
export type PrConflicts = {
  prs: { number: number; ready: boolean }[]
  conflicts: { a: number; b: number; files: string[] }[]
  trunkConflicts: { pr: number; files: string[] }[]
  order: number[]
}
export function prConflictsOf(map: ConflictMapJson): PrConflicts {
  const numberOf = new Map(map.pullRequests.map((p) => [p.id, p.number]))
  const n = (id: string) => numberOf.get(id) ?? 0
  return {
    prs: map.pullRequests.map((p) => ({ number: p.number, ready: p.ready })),
    conflicts: map.overlaps.map((o) => ({ a: n(o.a), b: n(o.b), files: o.files })),
    trunkConflicts: map.pullRequests.filter((p) => p.mergeable === false).map((p) => ({ pr: p.number, files: [] })),
    order: map.order.map(n),
  }
}
function prConflictPeers(n: number, data: PrConflicts | null) {
  return (data?.conflicts ?? [])
    .filter((c) => c.a === n || c.b === n)
    .map((c) => ({ pr: c.a === n ? c.b : c.a, files: c.files }))
}
/** "conflita com #X" (one badge for every peer; the tooltip names the files per PR); '' when none. */
function prConflictBadge(n: number, data: PrConflicts | null): string {
  const peers = prConflictPeers(n, data)
  if (peers.length === 0) return ''
  const tip = peers.map((p) => `#${p.pr}: ${p.files.join(', ')}`).join('\n')
  return `<span class="pcf-badge" title="${esc(tip)}">conflita com ${peers.map((p) => `#${Number(p.pr)}`).join(', ')}</span>`
}
/** The list's "Conflitos entre PRs": the suggested merge order, each pair with its files, the conflicts with trunk. */
function prConflictSection(data: PrConflicts | null, rows: PrRow[], error: string | null): string {
  const wrap = (inner: string) =>
    `<section class="rs-sec" data-key="pr-sec-conflicts" aria-label="Conflitos entre PRs"><h2 class="sh">Conflitos entre PRs${data ? ` <b class="mono">${data.conflicts.length}</b>` : ''}</h2><div class="rs-box prs-cf">${inner}</div></section>`
  if (!data) return wrap(`<div class="dim">${error ? `sem leitura agora: ${esc(error)}` : 'calculando…'}</div>`)
  if (data.prs.length === 0) return ''
  const info = (n: number) => {
    const x = rows.find((r) => r.pr === n)
    return { tag: x?.tag ?? null, title: x?.title ?? '', ready: data.prs.find((q) => q.number === n)?.ready === true }
  }
  const order = data.order
    .map((n) => {
      const i = info(n)
      return `<li><a class="mono num" href="#prs/${Number(n)}">#${Number(n)}</a><span class="mono tg${i.tag ? '' : ' none'}">${esc(i.tag ?? 'sem TAG')}</span><span class="ti">${esc(i.title)}</span>${i.ready ? ' <span class="c-ok">pronta</span>' : ''}${prConflictBadge(n, data)}</li>`
    })
    .join('')
  const files = (list: string[]) => `<span class="files">${list.map(esc).join('<br>')}</span>`
  const pairs = data.conflicts.map((c) => `<li><b>#${Number(c.a)} × #${Number(c.b)}</b>${files(c.files)}</li>`).join('')
  const trunk = data.trunkConflicts.map((c) => `<li><b>#${Number(c.pr)} × trunk</b>${files(c.files)}</li>`).join('')
  return wrap(
    `<h3>Ordem sugerida de merge</h3><ol>${order}</ol><h3>Pares em conflito</h3>${pairs ? `<ul>${pairs}</ul>` : '<div class="dim">Nenhum conflito entre as PRs abertas.</div>'}${trunk ? `<h3>Conflitos com a trunk</h3><ul>${trunk}</ul>` : ''}${error ? `<div class="dim">última leitura falhou: ${esc(error)}</div>` : ''}`,
  )
}

function prsRowHtml(x: PrRow, now: number, selected: Set<number>, conflicts: PrConflicts | null): string {
  const g = prGroup(x, now)
  const open = x.state === 'open'
  const sel = selected.has(x.pr)
  const dot = PRS_DOT[g] ?? (x.state === 'merged' ? 'c-ok' : 'c-idle')
  const [ci, ciCls, ciTip] = prsCi(x)
  const [kody, kodyCls, kodyTip] = prsKody(x)
  const [who, whoCls] = prsWho(x, now)
  const [slack, slackCls] = prsSlackCell(x, now)
  const [human, humanCls, humanTip] = prsHuman(x)
  const cfBadge = prConflictBadge(x.pr, conflicts)
  const state = open ? '' : `${PR_LIFECYCLE[x.state]?.[0] ?? x.state} · `
  const check = open
    ? `<label class="pck" title="Selecionar"><input type="checkbox" data-prs-sel="${x.pr}" ${sel ? 'checked' : ''} aria-label="Selecionar a PR #${x.pr}"></label>`
    : '<span class="pck"></span>'
  const copy = x.url
    ? `<button type="button" class="iconbtn" data-prs-copy="${x.pr}" title="Copiar o link da PR" aria-label="Copiar o link da PR #${x.pr}">${ICONS.copy}</button>`
    : ''
  const acts =
    copy +
    (open
      ? `<button type="button" class="iconbtn" data-prs-fix="${x.pr}" title="Solicitar correção" aria-label="Solicitar correção da PR #${x.pr}">${ICONS.tools}</button><button type="button" class="iconbtn" data-prs-slack="${x.pr}" title="Publicar no Slack" aria-label="Publicar a PR #${x.pr} no Slack">${ICONS.send}</button>`
      : '')
  return `<div class="prr${sel ? ' sel' : ''}${g === 'stalled' ? ' stalled' : ''}${x.round ? ' live' : ''}" data-key="pr-${x.pr}" data-prs-open="${x.pr}">${check}<i class="dot rdot ${dot}" aria-hidden="true"></i><span class="r1">${x.tag ? `<span class="mono tg">${esc(x.tag)}</span>` : '<span class="mono tg none">sem TAG</span>'}<a class="mono num" href="${safeUrl(x.url)}" target="_blank" rel="noreferrer" title="Abrir a PR no GitHub">#${x.pr}</a><span class="ti" title="${esc(x.title)}">${x.draft ? '<span class="c-idle">rascunho · </span>' : ''}${esc(state + prTitleWithoutTag(x.title, x.tag))}</span></span><span class="r2"><span class="c-ci c-${ciCls}" title="${esc(ciTip)}">${esc(ci)}</span> <span class="c-kody c-${kodyCls}" title="${esc(kodyTip)}">${kody && x.kody === 'approved' ? PRS_CHECK : ''}${esc(kody)}</span> <span class="c-hu c-${humanCls}" title="${esc(humanTip)}">${human}</span> <span class="c-cf${(x.conflict === true || cfBadge !== '') && open ? ' c-bad' : ''}">${x.conflict === true && open ? 'conflito' : ''}${open ? cfBadge : ''}</span> <span class="c-who c-${whoCls}${who === 'ninguém' ? ' c-lo' : ''}">${who}</span> <span class="c-sl c-${slackCls}${open && x.posts.length === 0 ? ' c-lo' : ''}">${slack}</span></span><span class="acts">${acts}</span></div>`
}

export type PrsListState = {
  rows: PrRow[] | null
  error: string | null
  query: string
  filter: string
  selected: Set<number>
  readAt: number | null
  conflicts: PrConflicts | null
  conflictError: string | null
  // The `#prs/ajustes` section (prsSettingsHtml), null when closed.
  settings: string | null
}

/** cx-env `prsScreen` (the list). */
export function prsListHtml(s: PrsListState, now: number): string {
  const rows = s.rows
  const shown = prFilter(rows ?? [], { term: s.query, filter: s.filter, now })
  const totals = prFilter(rows ?? [], { term: '', filter: 'all', now }).counts
  const n = (v: number) => (rows === null ? '–' : v)
  const kpi = (cls: string, value: number | string, label: string, f: string) =>
    `<button type="button" class="${cls}${s.filter === f ? ' on' : ''}" data-prs-filter="${s.filter === f ? 'all' : f}" aria-pressed="${s.filter === f}" title="Filtrar: ${esc(PR_FILTERS.find(([id]) => id === f)?.[2] ?? f)}"><b class="mono">${value}</b>${label}</button>`
  const settingsOpen = s.settings !== null
  const head = `<header class="rs-bar" data-key="pr-hd"><h1>PRs</h1><span class="mono rs-period">todas</span><div class="rs-kpis" data-key="pr-sum" aria-label="Resumo">${kpi('k-bad', n(totals.stalled), 'Paradas', 'stalled')}${kpi('k-run', n(totals.fixing), 'Em correção', 'fixing')}${kpi('k-warn', n(totals.norfr), 'Sem RFR', 'norfr')}</div><div class="prs-hbtns"><button type="button" class="iconbtn${settingsOpen ? ' on' : ''}" data-go="${settingsOpen ? '#prs' : '#prs/ajustes'}" title="Canais e menções do Slack" aria-label="Canais e menções do Slack" aria-pressed="${settingsOpen}">${ICONS.gear}</button><button type="button" class="iconbtn" data-prs-refresh title="Ler de novo do GitHub" aria-label="Ler de novo do GitHub">${ICONS.refresh}</button></div></header>`
  const search = `<div class="rs-q" data-key="pr-q">${TRACE_SVG.search}<input type="search" placeholder="TAG, número ou título" aria-label="Buscar PR por TAG, número ou título" value="${esc(s.query)}" data-prs-q autocomplete="off" spellcheck="false"></div>`
  const chips = PR_FILTERS.map(
    ([id, label, legend]) =>
      `<button type="button" class="${s.filter === id ? 'on' : ''}" data-prs-filter="${id}" aria-pressed="${s.filter === id}" title="${esc(legend)}">${esc(label)} <b class="mono">${rows === null ? '–' : shown.counts[id]}</b></button>`,
  ).join('')
  const filters = `<div class="rs-fbar" data-key="pr-fl">${search}<div class="rs-strip scroll" data-key="pr-strip"><div class="rs-fl scroll" data-key="pr-chips" role="group" aria-label="Filtrar PRs">${chips}</div></div></div>`
  const colhead =
    '<div class="prs-colhead" data-key="pr-colhead" aria-hidden="true"><span></span><span></span><span>TAG</span><span>PR</span><span>Título</span><span>CI</span><span>Kody</span><span>Review</span><span>Conflito</span><span>Quem está nela</span><span>Slack</span><span></span></div>'
  const sections = prSections(shown.rows, now)
    .map((sec) => {
      const selectable = sec.rows.filter((x) => x.state === 'open')
      const allOn = selectable.length > 0 && selectable.every((x) => s.selected.has(x.pr))
      const secsel =
        selectable.length > 0
          ? `<label class="prs-secsel"><input type="checkbox" data-prs-secsel="${sec.id}" data-on="${allOn ? 1 : 0}" ${allOn ? 'checked' : ''}>selecionar ${selectable.length === 1 ? 'a PR' : `as ${selectable.length}`}</label>`
          : ''
      return `<section class="rs-sec" data-key="pr-sec-${sec.id}" aria-label="${esc(sec.title)}"><h2 class="sh">${esc(sec.title)} <b class="mono">${sec.rows.length}</b>${secsel}</h2><div class="rs-box rs-rows">${sec.rows.map((x) => prsRowHtml(x, now, s.selected, s.conflicts)).join('')}</div></section>`
    })
    .join('')
  const term = s.query.trim()
  const empty =
    rows === null
      ? s.error
        ? `sem leitura agora: ${esc(s.error)}`
        : 'lendo do GitHub…'
      : rows.length === 0
        ? 'Nenhuma PR aberta ou fechada nos últimos 7 dias.'
        : term !== '' && shown.counts.all === 0
          ? 'Nenhuma PR com esse texto.'
          : 'Nenhuma PR nesse filtro.'
  const read = s.readAt
    ? ` · lido do GitHub ${prAgo(s.readAt, now)}${s.error ? ` · última leitura falhou: ${esc(s.error)}` : ''}`
    : ''
  const count = `<div class="mono rs-count" data-key="pr-count">${plural(shown.rows.length, 'PR', 'PRs')}${read}</div>`
  const bulk =
    s.selected.size === 0
      ? ''
      : `<div class="prs-bulk" data-key="pr-bulk"><button type="button" class="iconbtn" data-prs-clear title="Limpar a seleção" aria-label="Limpar a seleção">${ICONS.close}</button><span class="n">${plural(s.selected.size, 'selecionada', 'selecionadas')}</span><button type="button" class="btn sm" data-prs-copy-sel title="Copiar os links das PRs selecionadas, um por linha" aria-label="Copiar os links das PRs selecionadas">${ICONS.copy}<span class="wd">Copiar links</span></button><button type="button" class="btn sm" data-prs-fix-sel><span class="wd">Solicitar correção</span><span class="ph">Corrigir</span></button><button type="button" class="btn sm cta" data-prs-slack-sel><span class="wd">Publicar no Slack</span><span class="ph">Publicar</span></button></div>`
  const body =
    rows !== null && shown.rows.length > 0
      ? `${count}${colhead}${sections}${rows !== null ? prConflictSection(s.conflicts, rows, s.conflictError) : ''}${bulk}`
      : `<div class="rs-empty" data-key="pr-empty">${empty}</div>`
  return `<div class="rs rs-list rs-trace rs-prs" data-key="rs-prs">${head}${s.settings ?? ''}${filters}${body}</div>`
}

/* ---------- #prs/ajustes (P5-T111): cx-env page.html `prsSettingsHtml` ---------- */

export type MentionRef = { name: string; id: string | null }
export type PrSettings = {
  channels: Record<string, string>
  mentions: MentionRef[]
  channelMentions: Record<string, MentionRef[]>
}
/** The form while edited: rows of [prefix, channel], the mentions as typed, rows of [channel, names]. */
export type PrSettingsDraft = { channels: [string, string][]; mentions: string; overrides: [string, string][] }

/** The TAG's prefix as the settings route it ("FLOWS" of FLOWS-123, "P5" of P5-T23; server review-settings.ts keyPrefix). */
export const prTagPrefix = (tag: string | null) => /^([A-Z][A-Z0-9]*)-[A-Z0-9-]*\d$/.exec(tag ?? '')?.[1] ?? null
/** The project's channel for the TAG's prefix, else null. */
export const prChannelForTag = (s: PrSettings | null, tag: string | null) => {
  const prefix = prTagPrefix(tag)
  return (prefix === null ? undefined : s?.channels[prefix]) ?? null
}

export function prsDraftFrom(s: PrSettings): PrSettingsDraft {
  const names = (l: MentionRef[]) => l.map((m) => m.name).join(', ')
  return {
    channels: Object.entries(s.channels),
    mentions: names(s.mentions),
    overrides: Object.entries(s.channelMentions).map(([c, l]) => [c, names(l)]),
  }
}

/** The names of a comma-separated list, trimmed, empties dropped. */
export const prsNames = (text: string): string[] =>
  String(text ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

/** The draft as the route takes it (cx-env `prsSaveSettings`): blank rows dropped, prefixes upper case. */
export function prsSettingsBody(d: PrSettingsDraft) {
  return {
    channels: Object.fromEntries(
      d.channels
        .filter(([p, c]) => p.trim() !== '' || c.trim() !== '')
        .map(([p, c]) => [p.trim().toUpperCase(), c.trim()]),
    ),
    mentions: prsNames(d.mentions),
    channelMentions: Object.fromEntries(
      d.overrides.filter(([c]) => c.trim() !== '').map(([c, names]) => [c.trim(), prsNames(names)]),
    ),
  }
}

/** The settings section above the list (`#prs/ajustes`): channel per TAG prefix, who is mentioned, per-channel overrides. */
export function prsSettingsHtml(
  settings: PrSettings | null,
  draft: PrSettingsDraft | null,
  error: string | null,
): string {
  if (settings === null || draft === null)
    return `<section class="rs-box prs-set" data-key="pr-set"><div class="dim">${error ? `sem leitura agora: ${esc(error)}` : 'lendo…'}</div></section>`
  const d = draft
  const del = (list: string, i: number) =>
    `<button type="button" class="iconbtn" data-prs-set-del="${list}" data-i="${i}" title="Remover" aria-label="Remover">${ICONS.trash}</button>`
  const channels = d.channels
    .map(
      ([p, c], i) =>
        `<div class="prs-kv" data-key="pr-set-ch-${i}"><input value="${esc(p)}" data-prs-set="channels" data-i="${i}" data-j="0" placeholder="FLOWS" aria-label="Prefixo da TAG" autocomplete="off" spellcheck="false"><input value="${esc(c)}" data-prs-set="channels" data-i="${i}" data-j="1" placeholder="cx-squad-flows" aria-label="Canal" autocomplete="off" spellcheck="false">${del('channels', i)}</div>`,
    )
    .join('')
  const people = settings.mentions
    .map(
      (m) =>
        `<span class="chip ${m.id ? 'ok' : ''}" title="${m.id ? 'id do Slack já conhecido' : 'o id é procurado no Slack ao salvar ou na primeira publicação'}">${esc(m.name)}${m.id ? '' : ' · sem id ainda'}</span>`,
    )
    .join('')
  const overrides = d.overrides
    .map(
      ([c, names], i) =>
        `<div class="prs-kv wide" data-key="pr-set-ov-${i}"><input value="${esc(c)}" data-prs-set="overrides" data-i="${i}" data-j="0" placeholder="cx-dev-ops" aria-label="Canal" autocomplete="off" spellcheck="false"><input value="${esc(names)}" data-prs-set="overrides" data-i="${i}" data-j="1" placeholder="Nome, Outro Nome" aria-label="Quem mencionar nesse canal" autocomplete="off">${del('overrides', i)}</div>`,
    )
    .join('')
  return `<section class="rs-box prs-set" data-key="pr-set" aria-label="Slack: canais e menções"><h2>Slack: canais e menções</h2><div class="cols">
      <div class="col"><b>Canal por prefixo da TAG</b><small>Sem prefixo no mapa, o canal sai das suas preferências; sem canal, você escolhe ao publicar.</small>${channels}<button type="button" class="btn sm add" data-prs-set-add="channels">${ICONS.plus} prefixo</button></div>
      <div class="col"><b>Quem é mencionado</b><small>Nomes como estão no Slack (ou e-mails), separados por vírgula.</small><input value="${esc(d.mentions)}" data-prs-set="mentions" aria-label="Quem é mencionado" autocomplete="off"><div class="who">${people}</div></div>
      <div class="col"><b>Menções por canal (opcional)</b><small>Troca a lista padrão só nesse canal.</small>${overrides}<button type="button" class="btn sm add" data-prs-set-add="overrides">${ICONS.plus} canal</button></div>
    </div><div class="foot"><span class="dim">Fica guardado no banco do DevRounds.</span><button type="button" class="btn sm" data-prs-set-reset>Descartar</button><button type="button" class="btn sm cta" data-prs-set-save>Salvar</button></div></section>`
}

export type PrsDetail = { main: string; side: string; title: string }

/** cx-env `prsDetailScreen`: the main column and the side cards (the caller puts them in the right panel when wide). */
export function prsDetailHtml(
  x: PrRow | null,
  s: {
    loading: boolean
    error: string | null
    merge: { ready: boolean; why: string | null }
    // The TAG's runs on Atividade (null while read) and the TAGs whose pull request merged.
    traces: (TraceRunRow & { id: string; startedAt: number; durationMs: number; total: { output: number } })[] | null
    merged: ReadonlySet<string>
    // Where the next RFR goes: the project's channel for the TAG's prefix (#prs/ajustes), else the member's review
    // conversation (REVIEW_PREF); null when neither.
    channel: { name: string; by: 'tag' | 'pref' } | null
    // How many repositories the list spans.
    repos: number
  },
  now: number,
): PrsDetail {
  const back = `<a class="rs-back" data-key="pr-back" href="#prs">${TRACE_SVG.back}PRs</a>`
  if (x === null) {
    const msg = s.loading
      ? s.error
        ? `sem leitura agora: ${esc(s.error)}`
        : 'lendo do GitHub…'
      : 'Essa PR não está na lista: o painel mostra as abertas e as mergeadas ou fechadas nos últimos 7 dias.'
    return {
      main: `<div class="rs prs-detail" data-key="pr-one">${back}<div class="rs-empty" data-key="pr-missing">${msg}</div></div>`,
      side: '',
      title: 'PR',
    }
  }
  const open = x.state === 'open'
  const [stateLabel, stateCls] = PR_LIFECYCLE[x.state] ?? [x.state, 'idle']
  const chipCls = ({ ok: 's-pr', run: 's-run', idle: 's-abort' } as Record<string, string>)[stateCls] ?? 's-abort'
  const g = prGroup(x, now)
  const github = `<a class="btn sm" href="${safeUrl(x.url)}" target="_blank" rel="noreferrer">${ICONS.ext} GitHub</a>`
  // The merge box of P5-T31 as one button, shown only when the pull request can merge (cx-env has none, and the tiles
  // already say why one cannot): it merges at the shown head with the member's last method.
  const merge =
    open && s.merge.ready ? `<button type="button" class="btn sm" data-prs-merge="${x.pr}">Mergear</button>` : ''
  const actions = `${open ? `<button type="button" class="btn sm" data-prs-fix="${x.pr}">${ICONS.tools} Solicitar correção</button>${merge}<button type="button" class="btn sm cta" data-prs-slack="${x.pr}">${ICONS.send} Publicar no Slack</button>` : ''}${github}<button type="button" class="iconbtn" data-prs-refresh title="Ler de novo do GitHub" aria-label="Ler de novo do GitHub">${ICONS.refresh}</button>`
  const head = dkHead({
    key: 'pr-head',
    eyebrow: `PR · ${x.tag ?? 'sem TAG'}`,
    title: `<span class="dk-prn">#${x.pr}</span> ${esc(prTitleWithoutTag(x.title, x.tag))}`,
    chips: `<span class="chip ${chipCls}"><i class="dot"></i>${esc(stateLabel)}${x.draft ? ' · rascunho' : ''}</span>${g === 'stalled' ? '<span class="chip s-fail"><i class="dot"></i>parada</span>' : ''}${x.round ? '<span class="chip s-run"><i class="dot"></i>em correção</span>' : ''}`,
    sub: `${x.tag ? `<span class="dk-tag">${esc(x.tag)}</span>` : ''}<span class="mono">${esc(x.branch)}</span>${x.headAt ? `<span>último commit <b>${esc(prAgo(x.headAt, now))}</b></span>` : ''}`,
    actions,
  })
  const [ci, ciCls, ciTip] = prsCi(x)
  const [, kodyCls, kodyTip] = prsKody(x)
  const toneOf = (cls: string | undefined) =>
    (({ ok: 'ok', bad: 'bad', warn: 'warn', run: 'run' }) as Record<string, string>)[cls ?? ''] ?? 'idle'
  const lastRound = x.rounds[0] ?? null
  // Before the first review read the names are unknown, so the count of failed suites stands in.
  const failedCount = x.ci.failing.length || x.failedChecks
  const tiles = dkStats('pr-checks', [
    ...(open
      ? [
          {
            label: 'CI',
            value: (PR_CI[x.ci.state] ?? [x.ci.state])[0],
            sub:
              x.ci.state === 'red'
                ? `<b>${failedCount}</b> ${failedCount === 1 ? 'check falhou' : 'checks falharam'}`
                : x.ci.state === 'pending'
                  ? plural(x.pendingChecks, 'check rodando', 'checks rodando')
                  : esc(ci.replace(/^CI /, '')),
            tone: toneOf(ciCls),
            title: ciTip,
          },
          {
            label: 'Kody',
            value: (PR_KODY[x.kody] ?? [x.kody])[0],
            sub: `<b>${x.threads.kody}</b> do kody · <b>${x.threads.human}</b> de humano`,
            tone: toneOf(kodyCls),
            title: kodyTip,
          },
          {
            label: 'Conflito',
            value: x.conflict === true ? 'sim' : x.conflict === false ? 'não' : '…',
            sub: x.conflict === null ? 'o GitHub ainda não calculou' : 'com a trunk',
            tone: x.conflict === true ? 'bad' : x.conflict === false ? 'ok' : 'idle',
          },
          {
            label: 'Review humano',
            value: x.human ? (PR_HUMAN[x.human]?.[0] ?? x.human) : 'não exigido',
            tone: x.human ? toneOf(PR_HUMAN[x.human]?.[1]) : 'idle',
          },
        ]
      : []),
    {
      label: 'Rodadas',
      value: String(x.rounds.length),
      sub: lastRound
        ? `última: ${esc(PR_ROUND_STATUS[lastRound.status] ?? lastRound.status)}`
        : 'nenhuma correção pedida',
      tone: x.round ? 'run' : lastRound ? dkRunTone(lastRound.status) : 'idle',
    },
  ])
  const live = x.round
    ? `<div class="dk-banner warn" data-key="pr-live">${TRACE_SVG.warn}<div><b>${x.round.status === 'running' ? 'Corrigindo agora' : 'Na fila para corrigir'}</b>${esc(x.round.flow)} ${esc(prAgo(x.round.startedAt, now))} · <a href="${esc(runHref(x.round.flow, x.round.runId))}">execução</a></div></div>`
    : ''
  const roundItems = x.rounds.map((r) => ({
    tone: dkRunTone(r.status),
    href: runHref(r.flow, r.runId),
    title: `Rodada <span class="mono">${esc(r.flow)}</span> · ${esc(PR_ROUND_STATUS[r.status] ?? (r.status === 'running' ? 'rodando' : r.status))}`,
    meta: `${esc(prAgo(r.startedAt, now))} · ${r.endedAt ? esc(prAgo(r.startedAt, r.endedAt).replace(/^há /, '')) : 'em andamento'}`,
  }))
  const roundsCard = dkCard({
    key: 'pr-rounds',
    title: 'Rodadas de correção',
    meta: `<span>${x.rounds.length}</span>`,
    body: dkFeed(
      'prr',
      roundItems,
      open ? 'Nenhuma correção pedida ainda: "Solicitar correção" abre uma rodada.' : 'Nenhuma rodada.',
    ),
  })
  const [who] = prsWho(x, now)
  // cx-env suggests a channel by the TAG's prefix or the touched files; DevRounds by the prefix, else the member's
  // review channel (notifications/review-request.ts). The repository shows only when the project has more than one,
  // and "Atrás da base" only when the branch must take its base.
  const props = dkCard({
    key: 'pr-props',
    title: 'Propriedades',
    body: dkKv([
      ['Estado', `${esc(stateLabel)}${x.draft ? ' · rascunho' : ''}`],
      ['TAG', x.tag ? `<span class="dk-tag">${esc(x.tag)}</span>` : 'sem TAG'],
      ['Branch', `<span class="mono">${esc(x.branch)}</span>`],
      s.repos > 1 ? ['Repositório', `<span class="mono">${esc(x.repo)}</span>`] : null,
      ['Quem está nela', who || '–'],
      ['Último commit', x.headAt ? esc(prAgo(x.headAt, now)) : null],
      ['Atualizada', esc(prAgo(x.updatedAt, now))],
      open && x.behind === true ? ['Atrás da base', 'sim'] : null,
      open
        ? [
            'Canal sugerido',
            s.channel
              ? `${esc(s.channel.name.startsWith('@') || s.channel.name.startsWith('#') ? s.channel.name : `#${s.channel.name}`)} <span class="dim">(${s.channel.by === 'tag' ? 'pelo prefixo da TAG' : 'das suas preferências'})</span>`
              : '<span class="dim">nenhum: escolha ao publicar</span>',
          ]
        : null,
    ]),
  })
  const postsCard = dkCard({
    key: 'pr-posts',
    title: 'Slack',
    meta: `<span>${x.posts.length}</span>`,
    body: dkFeed(
      'prp',
      x.posts.map((p) => ({
        tone: 'ok',
        title: `RFR em ${esc(prPostWhere(p))}`,
        meta: esc(prAgo(p.postedAt, now)),
        ...(p.permalink && /^https?:\/\//i.test(p.permalink) ? { href: p.permalink } : {}),
      })),
      open ? 'Nenhum RFR publicado.' : 'Nenhum RFR.',
    ),
  })
  const related = dkCard({
    key: 'pr-rel',
    title: 'Relacionados',
    body: `<div class="dk-links">${x.url ? dkLink(x.url, 'GitHub', `<span class="dk-prn">#${x.pr}</span>`, ICONS.ext) : ''}${x.round ? dkLink(runHref(x.round.flow, x.round.runId), 'Correção', esc(x.round.flow)) : ''}</div>`,
  })
  const failing =
    open && x.ci.state === 'red' && x.ci.failing.length > 0
      ? dkCard({
          key: 'pr-failing',
          title: 'Checks com falha',
          meta: `<a href="${safeUrl(x.url)}/checks" target="_blank" rel="noreferrer">abrir no GitHub</a>`,
          body: dkFeed(
            'prf',
            x.ci.failing.map((name) => ({ tone: 'bad', title: `<span class="mono">${esc(name)}</span>` })),
          ),
        })
      : ''
  // The TAG's runs on Atividade (cx-env's Rastro): what built this pull request, with time and output tokens.
  const traces = s.traces
  const traceRows = (traces ?? []).map((r) => {
    const [label] = traceTaskChip(r, now, s.merged)
    return [
      `/${esc(r.pipeline)} #${esc(r.id.slice(0, 4))}`,
      esc(label),
      traceWhen(r.startedAt, now),
      traceDur(r.durationMs),
      traceCount(r.total.output),
    ]
  })
  const tracesCard = x.tag
    ? dkCard({
        key: 'pr-traces',
        title: 'No Rastro',
        meta: `<a href="#trace" data-dk-trace="${esc(x.tag)}">ver todas</a>`,
        body:
          traces === null
            ? '<div class="dk-empty">lendo…</div>'
            : traceRows.length === 0
              ? '<div class="dk-empty">Nenhuma execução /work ou /ship desta TAG.</div>'
              : dkTable(
                  'prt',
                  [['Execução', 'mono'], ['Situação'], ['Quando'], ['Duração', 'num'], ['Saída', 'num']],
                  traceRows,
                  { hrefs: traces.map((r) => `#trace/${r.id}`) },
                ),
      })
    : ''
  return {
    main: `${back}${head}${live}${tiles}${failing}${roundsCard}${tracesCard}`,
    side: `${props}${related}${postsCard}`,
    title: `PR #${x.pr}`,
  }
}
