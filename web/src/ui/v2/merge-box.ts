import { useState } from 'react'
import { ago, plural } from './format.ts'
import { V2_ICONS } from './icons.ts'
import { esc } from './md.ts'

// cx-env V2's PR card with its merge box (page-v2.html @44fc265 `prStrip`, `prCard`, `prHeadState`, `mbColumn`,
// `checksPanel`, `commentsPanel`, `approvalsPanel`): the strip over a session's conversation and the "Ações" column of
// a Tarefas card. The same strings, so v2.css draws the same pixels; only the facts come from DevRounds' pull request
// (data/contract PullRequestJson, typed here by shape: ui never imports data).
//
// What DevRounds' reconciliation does not read (engines/webhooks ReviewDetail) falls back the way cx-env falls back for
// an older daemon: checks are suite counts plus the failing names (no per-check rows), review threads are counts by who
// opened them (kody or a person), and one approval is required (lib/merge.ts: a web merge never skips the review).

const ICONS = V2_ICONS

/** The pull request facts the box reads; PullRequestJson has them all. */
export type MergeBoxPull = {
  number: number
  title: string | null
  url: string | null
  state: string
  draft: boolean | null
  ci: string | null
  checks: { success: number; failure: number; pending: number }
  review: string | null
  mergeable: boolean | null
  behind: boolean | null
  sourceUpdatedAt: string | null
  lastEventAt: string
  reviewPosts: { conversation: string; label: string | null; url: string | null; postedAt: string }[]
  detail: {
    threads: { kody: number; human: number }
    reviewers: { approved: string[]; changes: string[] }
    failing: string[]
  } | null
}

/** The merge box's own state: the open column per PR, the PR armed for merge, the PRs merging now. */
export type MergeBoxUi = {
  open: Map<number, MergeBoxColumn>
  armed: number | null
  merging: Set<number>
  /** The open PRs PR `n` conflicts with (cx-env prConflictPeers): the "conflita com #X" badge after the title. */
  peers?: (n: number) => { pr: number; files: string[] }[]
}
export type MergeBoxColumn = 'checks' | 'comments' | 'approvals'
const MB_COLUMNS: MergeBoxColumn[] = ['checks', 'comments', 'approvals']

const safeUrl = (u: string | null | undefined) => (/^https?:\/\//i.test(String(u ?? '')) ? esc(u) : '')
const isOpen = (pr: MergeBoxPull) => pr.state === 'open'
/** cx-env's PR state words: a draft is its own state there. */
const stateOf = (pr: MergeBoxPull) => (pr.state === 'open' && pr.draft ? 'draft' : pr.state)

function checksModel(pr: MergeBoxPull) {
  const m = { success: pr.checks.success, failure: pr.checks.failure, pending: pr.checks.pending, skipped: 0, total: 0 }
  m.total = m.success + m.failure + m.pending
  return m
}
function commentsModel(pr: MergeBoxPull) {
  const t = pr.detail?.threads ?? { kody: 0, human: 0 }
  return { read: pr.detail !== null, open: t.kody + t.human, resolved: 0, kody: t.kody, human: t.human }
}
/** One approval asked (lib/merge.ts), and the host's own decision wins: `review: approved` already counted. */
function approvalsModel(pr: MergeBoxPull) {
  const r = pr.detail?.reviewers ?? { approved: [], changes: [] }
  const approved = r.approved.length
  const changes = r.changes.length + (r.changes.length === 0 && pr.review === 'changes_requested' ? 1 : 0)
  const required = 1
  const needed = pr.review === 'approved' ? 0 : Math.max(0, required - approved)
  return {
    read: pr.detail !== null,
    r,
    approved,
    changes,
    required,
    needed,
    missing: needed,
    total: approved + changes + needed,
  }
}
type Head = { cls: string; title: string; why: string }
/** cx-env `prHeadState`: one of conflict / blocked / waiting for checks / draft / behind / ready, with why. */
export function mergeHead(pr: MergeBoxPull, now = Date.now()): Head {
  if (pr.state === 'merged')
    return { cls: 'merged', title: 'Mergeada', why: `Há ${ago(pr.sourceUpdatedAt ?? pr.lastEventAt, now)}.` }
  if (pr.state === 'closed') return { cls: 'bad', title: 'PR fechada sem merge', why: '' }
  if (pr.mergeable === false)
    return {
      cls: 'bad',
      title: 'Conflito com a trunk',
      why: 'Sincronize com a trunk e resolva os conflitos antes do merge.',
    }
  const checks = checksModel(pr)
  const approvals = approvalsModel(pr)
  const failures = checks.failure > 0 ? checks.failure : (pr.detail?.failing ?? []).length
  if (failures > 0 || pr.ci === 'failure')
    return {
      cls: 'bad',
      title: 'Merge bloqueado',
      why: `${plural(Math.max(1, failures), 'check falhou', 'checks falharam')}.`,
    }
  if (approvals.changes > 0)
    return {
      cls: 'bad',
      title: 'Merge bloqueado',
      why:
        approvals.r.changes.length > 0
          ? `Mudanças pedidas por ${approvals.r.changes.join(', ')}.`
          : 'Mudanças pedidas na review.',
    }
  if (pr.ci !== 'success' || checks.pending > 0)
    return {
      cls: 'warn',
      title: 'Aguardando checks',
      why:
        checks.total > 0
          ? `${checks.total - checks.pending} de ${plural(checks.total, 'check terminado', 'checks terminados')}.`
          : 'Nenhum check reportado ainda.',
    }
  if (stateOf(pr) === 'draft')
    return { cls: 'warn', title: 'PR em rascunho', why: 'Marque como pronta para review antes do merge.' }
  if (approvals.needed > 0)
    return {
      cls: 'bad',
      title: 'Merge bloqueado',
      why: `${plural(approvals.needed, 'aprovação ainda necessária', 'aprovações ainda necessárias')}.`,
    }
  if (pr.behind) return { cls: 'warn', title: 'Atrás da trunk', why: 'Atualize a branch antes do merge.' }
  return { cls: 'ok', title: 'Pronta para merge', why: 'Checks verdes e nada bloqueia o merge.' }
}

/** cx-env `prAttention`: what on an open PR waits for someone (conflict, failed checks, changes asked, open threads). */
export function mergeAttention(pr: MergeBoxPull) {
  if (!isOpen(pr)) return null
  const threads = commentsModel(pr).open
  const changes = approvalsModel(pr).r.changes
  const conflict = pr.mergeable === false
  const failed = pr.detail?.failing ?? []
  return {
    threads,
    changes,
    conflict,
    failed,
    any: conflict || threads > 0 || changes.length > 0 || failed.length > 0 || pr.checks.failure > 0,
  }
}

/** cx-env's "Resolver no terminal" request, written into the composer for the person to read and send. */
export function resolveRequest(pr: MergeBoxPull): string | null {
  const a = mergeAttention(pr)
  if (a === null || !a.any) return null
  const asks = [
    a.conflict ? 'sincronize com a trunk e resolva os conflitos' : '',
    a.failed.length > 0 ? `corrija os checks que falharam (${a.failed.join(', ')})` : '',
    a.changes.length > 0 ? `atenda o pedido de mudanças de ${a.changes.join(', ')}` : '',
    a.threads > 0
      ? `resolva os ${a.threads} comentários de review abertos (fix ou descarte técnico respondido na thread)`
      : '',
  ].filter(Boolean)
  return `Na PR #${pr.number}: ${asks.join('; ')}.`
}

function mbBar(parts: [number, string, string][]) {
  const shown = parts.filter(([n]) => n > 0)
  if (shown.length === 0) return '<span class="mb-bar none"></span>'
  return `<span class="mb-bar">${shown.map(([n, cls, tip]) => `<i class="${cls}" style="flex-grow:${n}" title="${esc(tip)}"></i>`).join('')}</span>`
}

function checksPanel(pr: MergeBoxPull) {
  const failed = (pr.detail?.failing ?? [])
    .map(
      (name) =>
        `<div class="mb-row"><span class="mb-i bad">✕</span><span class="mb-name">${safeUrl(pr.url) ? `<a href="${safeUrl(pr.url)}/checks" target="_blank" rel="noreferrer">${esc(name)}</a>` : esc(name)}</span></div>`,
    )
    .join('')
  const m = checksModel(pr)
  return `${failed}<div class="dim mb-note">${m.total > 0 ? `${m.total - m.pending} de ${m.total} checks terminados.` : 'Nenhum check reportado ainda.'}</div>`
}
function commentsPanel(pr: MergeBoxPull) {
  const m = commentsModel(pr)
  if (!m.read) return '<div class="dim mb-note">Comentários ainda não lidos do GitHub.</div>'
  if (m.open === 0) return '<div class="dim mb-note">Nenhum comentário aberto.</div>'
  // Threads by who opened them: the reconciliation counts them, the excerpts stay on the code host.
  const by = (who: string, bot: boolean, n: number) =>
    n === 0
      ? ''
      : `<div class="thr"><b>${esc(who)}</b>${bot ? ' <span class="botk">bot</span>' : ''}
      <div class="ex">${safeUrl(pr.url) ? `<a href="${safeUrl(pr.url)}/files" target="_blank" rel="noreferrer">${plural(n, 'comentário aberto', 'comentários abertos')}</a>` : plural(n, 'comentário aberto', 'comentários abertos')}</div></div>`
  return `<div class="grp">${plural(m.open, 'comentário aberto', 'comentários abertos')}</div>${by('kody', true, m.kody)}${by('revisores', false, m.human)}`
}
function approvalsPanel(pr: MergeBoxPull) {
  const m = approvalsModel(pr)
  if (!m.read) return '<div class="dim mb-note">Reviews ainda não lidos do GitHub.</div>'
  const rows = [
    ...m.r.approved.map(
      (who) =>
        `<div class="mb-row"><span class="mb-i ok">✓</span><span class="mb-name"><b>${esc(who)}</b></span><span class="mb-when">aprovou</span></div>`,
    ),
    ...m.r.changes.map(
      (who) =>
        `<div class="mb-row"><span class="mb-i bad">✕</span><span class="mb-name"><b>${esc(who)}</b></span><span class="mb-when">pediu mudanças</span></div>`,
    ),
  ].join('')
  const need =
    m.needed > 0
      ? `<div class="dim mb-note">${plural(m.needed, 'aprovação ainda necessária', 'aprovações ainda necessárias')}${m.required > 0 ? ` (a trunk exige ${m.required})` : ''}.</div>`
      : ''
  return rows === '' ? `<div class="dim mb-note">Nenhum review ainda.</div>${need}` : `${rows}${need}`
}
function mbColumn(
  n: number,
  id: MergeBoxColumn,
  label: string,
  hint: string,
  hintCls: string,
  bar: string,
  open: boolean,
) {
  return `<button type="button" class="mb-col${open ? ' on' : ''}" data-pr-col="${n}:${id}" aria-expanded="${open}"><span class="mb-lbl"><b>${label}</b><span class="${hintCls}">${esc(hint)}</span></span>${bar}</button>`
}

/** cx-env `prAgo` + `prPostWhere`: "em #canal há 3 min", "para @Fulano agora". */
function postWhere(p: MergeBoxPull['reviewPosts'][number], now: number) {
  const label = p.label ?? p.conversation
  const name = label.startsWith('@') || label.startsWith('#') ? label : `#${label}`
  const ms = Math.max(0, now - Date.parse(p.postedAt))
  const when =
    ms < 60_000
      ? 'agora'
      : ms < 3_600_000
        ? `há ${Math.floor(ms / 60_000)} min`
        : ms < 86_400_000
          ? `há ${Math.floor(ms / 3_600_000)}h`
          : `há ${Math.floor(ms / 86_400_000)} ${Math.floor(ms / 86_400_000) === 1 ? 'dia' : 'dias'}`
  return `${name.startsWith('@') ? 'para' : 'em'} ${esc(name)} ${esc(when)}`
}

/**
 * One PR card (cx-env `prCard`): the head (state, why, actions), the PR line, the three bars and the open column's
 * panel. `online`: the session is up, so "Resolver no terminal" can write into its composer.
 */
export function prCard(pr: MergeBoxPull, ui: MergeBoxUi, online: boolean, now = Date.now()): string {
  const a = mergeAttention(pr)
  const checks = checksModel(pr)
  const comments = commentsModel(pr)
  const approvals = approvalsModel(pr)
  const head = mergeHead(pr, now)
  const open = ui.open.get(pr.number) ?? null
  const icon =
    head.cls === 'ok'
      ? ICONS.tick
      : head.cls === 'warn'
        ? '<span class="mb-dot"></span>'
        : head.cls === 'merged'
          ? ICONS.tick
          : ICONS.close
  const link = safeUrl(pr.url)
    ? `<a href="${safeUrl(pr.url)}" target="_blank" rel="noreferrer" title="Abrir a PR no GitHub">#${pr.number}</a>`
    : `#${pr.number}`
  const resolve =
    a?.any && online
      ? `<button type="button" class="btn sm" data-resolve-pr="${pr.number}">Resolver no terminal</button>`
      : ''
  const fixReq =
    a?.any && isOpen(pr)
      ? `<button type="button" class="btn sm" data-prs-fix="${pr.number}" title="Abre uma rodada do pr-round nessa PR: lê CI, kody e threads e corrige o que der">${ICONS.tools}<span>Solicitar correção</span></button>`
      : ''
  const post = pr.reviewPosts[0] ?? null
  const pub = post
    ? `<span class="mb-pub ok" title="Pedido de review publicado no Slack">${safeUrl(post.url) ? `<a href="${safeUrl(post.url)}" target="_blank" rel="noreferrer">Publicada ${postWhere(post, now)}</a>` : `Publicada ${postWhere(post, now)}`}</span>`
    : '<span class="mb-pub">Não publicada</span>'
  const publish = isOpen(pr)
    ? `<button type="button" class="btn sm${post ? '' : ' cta'}" data-prs-slack="${pr.number}" title="Publicar o pedido de review no Slack">${ICONS.send}<span>${post ? 'Publicar de novo' : 'Publicar'}</span></button>`
    : ''
  const mergeable = head.cls === 'ok' && head.title === 'Pronta para merge'
  const armed = ui.armed === pr.number
  const merging = ui.merging.has(pr.number)
  const merge =
    mergeable || merging
      ? `<button type="button" class="btn sm mb-merge${armed ? ' armed' : ''}" data-pr-merge="${pr.number}" ${merging ? 'disabled' : ''} title="Squash and merge na trunk, pelo seu usuário do GitHub">${merging ? 'Mergeando…' : armed ? 'Confirmar merge' : 'Squash and merge'}</button>`
      : ''
  const copyLink = safeUrl(pr.url)
    ? `<button type="button" class="iconbtn small" data-pr-copy-url="${safeUrl(pr.url)}" title="Copiar o link da PR" aria-label="Copiar o link da PR #${pr.number}">${ICONS.copy}</button>`
    : ''
  const checksHint: [string, string] =
    checks.failure > 0
      ? [plural(checks.failure, 'falhou', 'falharam'), 'bad']
      : checks.pending > 0
        ? [`${checks.total - checks.pending} de ${checks.total}`, 'dim']
        : checks.total > 0
          ? ['todos passaram', 'ok']
          : ['nenhum', 'dim']
  const commentsHint: [string, string] = !comments.read
    ? ['não lidos', 'dim']
    : comments.open > 0
      ? [plural(comments.open, 'aberto', 'abertos'), 'warn']
      : comments.resolved > 0
        ? ['todos resolvidos', 'ok']
        : ['nenhum', 'dim']
  const approvalsHint: [string, string] = !approvals.read
    ? ['não lidas', 'dim']
    : approvals.changes > 0
      ? ['mudanças pedidas', 'bad']
      : approvals.needed > 0
        ? [`${approvals.needed} ainda ${approvals.needed === 1 ? 'necessária' : 'necessárias'}`, 'warn']
        : approvals.approved > 0
          ? ['aprovada', 'ok']
          : ['nenhuma exigida', 'dim']
  const cols = [
    mbColumn(
      pr.number,
      'checks',
      'Checks',
      ...checksHint,
      mbBar([
        [checks.success, 'ok', plural(checks.success, 'check com sucesso', 'checks com sucesso')],
        [checks.failure, 'bad', plural(checks.failure, 'check falhou', 'checks falharam')],
        [checks.pending, 'warn', plural(checks.pending, 'check em andamento', 'checks em andamento')],
        [checks.skipped, 'skip', plural(checks.skipped, 'check ignorado', 'checks ignorados')],
      ]),
      open === 'checks',
    ),
    mbColumn(
      pr.number,
      'comments',
      'Comentários',
      ...commentsHint,
      mbBar([
        [comments.resolved, 'ok', plural(comments.resolved, 'conversa resolvida', 'conversas resolvidas')],
        [comments.open, 'warn', plural(comments.open, 'comentário aberto', 'comentários abertos')],
      ]),
      open === 'comments',
    ),
    mbColumn(
      pr.number,
      'approvals',
      'Aprovações',
      ...approvalsHint,
      mbBar([
        [approvals.approved, 'ok', plural(approvals.approved, 'aprovação', 'aprovações')],
        [approvals.changes, 'bad', plural(approvals.changes, 'pedido de mudanças', 'pedidos de mudanças')],
        [approvals.missing, 'skip', plural(approvals.missing, 'aprovação faltando', 'aprovações faltando')],
      ]),
      open === 'approvals',
    ),
  ].join('')
  const panel =
    open === 'checks'
      ? checksPanel(pr)
      : open === 'comments'
        ? commentsPanel(pr)
        : open === 'approvals'
          ? approvalsPanel(pr)
          : ''
  const peers = ui.peers?.(pr.number) ?? []
  const badge = peers.length
    ? `<span class="pcf-badge" title="${esc(peers.map((p) => `#${p.pr}: ${p.files.join(', ')}`).join('\n'))}">conflita com ${peers.map((p) => `#${Number(p.pr)}`).join(', ')}</span>`
    : ''
  return `<div class="pr-strip mbox" data-key="pr-card-${pr.number}">
      <div class="mb-head"><span class="mb-ico ${head.cls}">${icon}</span><div class="mb-ttl"><b>${esc(head.title)}</b><span class="mb-why">${esc(head.why)}</span></div><div class="mb-act">${pub}${resolve}${fixReq}${copyLink}${publish}${merge}</div></div>
      <div class="mb-pr"><b>${link}</b>${pr.title ? ` <span class="ttl2">${esc(pr.title)}</span>` : ''}${badge}</div>
      <div class="mb-cols">${cols}</div>${panel ? `<div class="mb-panel" data-key="mb-panel-${open}">${panel}</div>` : ''}</div>`
}

/**
 * cx-env `prStrip`: a card per open PR (newest first), or with none the stage line (`stage` › `step`, a progress bar);
 * '' with neither. `merged` is the lead PR when it already merged: the line says so.
 */
export function prStrip(
  prs: MergeBoxPull[],
  ui: MergeBoxUi,
  online: boolean,
  stage: { stage: string | null; progress: number | null; merged: MergeBoxPull | null },
  now = Date.now(),
): string {
  const list = prs.filter((p) => isOpen(p)).sort((x, y) => y.number - x.number)
  if (list.length > 0) return list.map((pr) => prCard(pr, ui, online, now)).join('')
  const merged = stage.merged
  if (!stage.stage && merged === null) return ''
  const progress = merged ? 100 : stage.progress
  const text = merged
    ? `<span class="pst merged">${esc(`Mergeada · há ${ago(merged.sourceUpdatedAt ?? merged.lastEventAt, now)}`)}</span>`
    : `<b>${esc(stage.stage)}</b>`
  return `<div class="pr-strip stage" data-key="stage-card"><div class="line">${text}${progress === null ? '' : `<span class="dim" style="margin-left:auto">${Math.round(progress)}%</span>`}</div>${progress === null ? '' : `<div class="edge ${merged ? 'merged' : ''}"><b style="width:${progress}%"></b></div>`}</div>`
}

/** What a click in a merge box asks for; null when the click was not on one of its controls. */
export type MergeBoxClick =
  | { kind: 'column'; number: number; column: MergeBoxColumn }
  | { kind: 'merge'; number: number }
  | { kind: 'fix'; number: number }
  | { kind: 'publish'; number: number }
  | { kind: 'copy'; url: string }
  | { kind: 'resolve'; number: number }

/** Reads the box's `data-*` hooks off a click target (the strings above carry hooks, not handlers). */
export function mergeBoxClick(target: HTMLElement): MergeBoxClick | null {
  const hit = (sel: string) => target.closest<HTMLElement>(sel)
  const col = hit('[data-pr-col]')
  if (col) {
    const [n, id] = (col.dataset.prCol ?? '').split(':')
    return MB_COLUMNS.includes(id as MergeBoxColumn)
      ? { kind: 'column', number: Number(n), column: id as MergeBoxColumn }
      : null
  }
  const merge = hit('[data-pr-merge]')
  if (merge) return { kind: 'merge', number: Number(merge.dataset.prMerge) }
  const fix = hit('[data-prs-fix]')
  if (fix) return { kind: 'fix', number: Number(fix.dataset.prsFix) }
  const slack = hit('[data-prs-slack]')
  if (slack) return { kind: 'publish', number: Number(slack.dataset.prsSlack) }
  const copy = hit('[data-pr-copy-url]')
  if (copy) return { kind: 'copy', url: copy.dataset.prCopyUrl ?? '' }
  const resolve = hit('[data-resolve-pr]')
  if (resolve) return { kind: 'resolve', number: Number(resolve.dataset.resolvePr) }
  return null
}

/** The column toggle (cx-env): clicking the open column closes it, another one switches; one panel per PR. */
export function toggleColumn(open: Map<number, MergeBoxColumn>, n: number, column: MergeBoxColumn) {
  const next = new Map(open)
  if (next.get(n) === column) next.delete(n)
  else next.set(n, column)
  return next
}

/** cx-env arms "Squash and merge" for 6 s: the second click within it merges. */
export const MERGE_ARM_MS = 6000

/** What a feature does for the box's actions (its data writes); each resolves to the toast text, or throws. */
export type MergeBoxActions<P extends MergeBoxPull> = {
  merge: (pr: P) => Promise<string>
  fix: (pr: P) => Promise<string>
  publish: (pr: P) => Promise<string>
  copy: (text: string) => Promise<boolean>
  // "Resolver no terminal" only writes the request in the composer: the person reads it, adjusts and sends.
  resolve: (text: string) => void
  toast: (text: string, ok: boolean) => void
}

/**
 * The box's state and its delegated click (cx-env prMergeClick, the column toggle, prsFixDialog / prsSlackOpen as one
 * click, copyTextToast and "Resolver no terminal"). `click` returns false when the target was not one of its controls.
 */
export function useMergeBox<P extends MergeBoxPull>(prs: P[], actions: MergeBoxActions<P>) {
  const [open, setOpen] = useState<Map<number, MergeBoxColumn>>(() => new Map())
  const [armed, setArmed] = useState<number | null>(null)
  const [merging, setMerging] = useState<Set<number>>(() => new Set())
  const ui: MergeBoxUi = { open, armed, merging }
  const click = (target: HTMLElement): boolean => {
    const hit = mergeBoxClick(target)
    if (hit === null) return false
    if (hit.kind === 'copy') {
      void actions
        .copy(hit.url)
        .then((ok) => actions.toast(ok ? 'Link da PR copiado.' : 'Não foi possível copiar.', ok))
      return true
    }
    const pr = prs.find((p) => p.number === hit.number)
    if (!pr) return true
    if (hit.kind === 'column') setOpen((now) => toggleColumn(now, hit.number, hit.column))
    else if (hit.kind === 'resolve') {
      const text = resolveRequest(pr)
      if (text !== null) actions.resolve(text)
    } else if (hit.kind === 'merge') {
      if (merging.has(pr.number)) return true
      if (armed !== pr.number) {
        setArmed(pr.number)
        setTimeout(() => setArmed((now) => (now === pr.number ? null : now)), MERGE_ARM_MS)
        return true
      }
      setArmed(null)
      setMerging((now) => new Set(now).add(pr.number))
      void actions
        .merge(pr)
        .then(
          (text) => actions.toast(text, true),
          (err: Error) => actions.toast(`Merge: ${err.message ?? err}`, false),
        )
        .finally(() =>
          setMerging((now) => {
            const next = new Set(now)
            next.delete(pr.number)
            return next
          }),
        )
    } else {
      const run = hit.kind === 'fix' ? actions.fix : actions.publish
      void run(pr).then(
        (text) => actions.toast(text, true),
        (err: Error) => actions.toast(err.message ?? String(err), false),
      )
    }
    return true
  }
  return { ui, click }
}
