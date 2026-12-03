import type { SlotJson, SlotsJson } from '../../data/contract.ts'
import { slotBusy } from '../../data/slots.ts'
import { ago, dur, plural } from '../../ui/v2/format.ts'
import { V2_ICONS as ICONS } from '../../ui/v2/icons.ts'
import { esc } from '../../ui/v2/md.ts'

// Configurações › Slots de trabalho (P5-T63): cx-env V2's markup, ported verbatim from page-v2.html @7d69dd2
// (`slState`, `slSteps`, `slCard`, `settingsScreen`, `slSetupHtml`, `slDialogHtml`), so the cards are the panel's. The
// differences are where the frame differs: the section's title and sentence are the Configurações modal's, so the
// screen starts at its controls (Novo slot, Ler a saúde agora, the interval), which the panel keeps in its title row.

export const SL_INTERVALS = [5, 10, 15, 30, 60, 120, 240]
export const SL_ACTION: Record<string, string> = {
  refresh: 'Preparando',
  start: 'Subindo',
  stop: 'Parando',
  'reset-db': 'Resetando o banco',
  handoff: 'Entregando para a task',
  delete: 'Apagando',
}
const SL_STEP: Record<string, string> = {
  fetch: 'git fetch',
  reset: 'checkout',
  symlinks: 'symlinks',
  env: '.env',
  install: 'install',
  'build-deps': 'build-deps',
  seed: 'seed',
  'warmup-stop': 'parar lane',
  migrate: 'migrations',
  template: 'banco modelo',
}

const since = (ms: number | null | undefined) =>
  ms === null || ms === undefined ? '' : `<time data-ts="${ms}">há ${ago(ms)}</time>`
/** Seconds with one decimal under a minute (a DB reset takes 2 s, a start 50 s), otherwise the panel's dur. */
const slSec = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1).replace('.', ',')} s` : dur(ms))

/** [dot, label] of the card badge: what runs now wins over what the slot is. */
export function slState(s: SlotJson): [string, string] {
  const h = s.health
  const running = s.action?.finishedAt === null ? s.action.action : s.busy
  if (running) {
    const [verb, step] = String(running).split(': ')
    return ['run', `${SL_ACTION[verb] ?? verb}${step ? ` · ${SL_STEP[step] ?? step}` : ''}`]
  }
  if (s.state === 'refreshing') return ['run', 'Preparando']
  if (s.state === 'failed') return ['down', 'Erro']
  if (h?.lane.running) return ['live', 'No ar']
  const changes = h?.worktree.changes ?? 0
  if (changes > 0) return ['warn', `Sujo · ${plural(changes, 'mudança', 'mudanças')}`]
  if (s.state === 'new') return ['', 'Novo']
  const behind = h?.worktree.behind ?? 0
  if (behind > 0) return ['warn', `Defasado · ${plural(behind, 'commit', 'commits')}`]
  if (s.state === 'stale' || h?.marker.fresh === false) return ['warn', 'Defasado']
  return ['ok', 'Pronto']
}

function slSteps(s: SlotJson) {
  const done = s.lastRefresh ?? {}
  const steps = Object.entries(done).filter(([k]) => k !== 'total')
  const running = String(s.busy ?? '')
  const cur = running.startsWith('refresh: ') ? running.slice(9) : null
  if (steps.length === 0 && cur === null) return ''
  const total = done.total ?? steps.reduce((n, [, ms]) => n + ms, 0)
  const chips = steps.map(([k, ms]) => `<span class="sl-step"><b>${esc(SL_STEP[k] ?? k)}</b>${slSec(ms)}</span>`)
  if (cur !== null && !done[cur]) chips.push(`<span class="sl-step cur"><b>${esc(SL_STEP[cur] ?? cur)}</b>agora</span>`)
  return `<div class="sl-steps"><div class="k">${cur !== null ? 'Preparo em andamento' : 'Último preparo'} · <b>${slSec(total)}</b></div><div class="row">${chips.join('')}</div></div>`
}

export function slCard(s: SlotJson, menuOpen: string | null) {
  const h = s.health
  const [dot, label] = slState(s)
  const busy = slotBusy(s)
  const name = esc(s.name)
  const menuId = `sl:${s.name}`
  const open = menuOpen === menuId
  const units = s.extraUnits?.length ? ` · ${s.extraUnits.map(esc).join(', ')}` : ''
  const sub = `${h?.lane.reference ? `<span class="mono">${esc(h.lane.reference)}</span> · ` : ''}perfil <b>${esc(s.profile)}</b>${units}`
  const laneUrl = h?.lane.url ?? ''
  const url =
    h?.lane.running && /^https?:\/\//i.test(laneUrl)
      ? `<a class="sl-url" href="${esc(laneUrl)}" target="_blank" rel="noreferrer">${ICONS.ext}${esc(laneUrl.replace(/^https?:\/\//, ''))}</a>`
      : ''
  const wt = h?.worktree
  const wtText = !wt
    ? '…'
    : !wt.exists
      ? '<span class="t-bad">pasta não encontrada</span>'
      : (wt.changes ?? 0) > 0
        ? `<span class="t-warn">${plural(wt.changes ?? 0, 'mudança', 'mudanças')} não salvas</span>`
        : wt.detached === false
          ? '<span class="t-warn">em uma branch</span>'
          : `limpa · <span class="mono">${esc((wt.head ?? '').slice(0, 8))}</span>${(wt.behind ?? 0) > 0 ? ` · <span class="t-warn">${plural(wt.behind ?? 0, 'commit', 'commits')} atrás de ${esc(s.baseRef)}</span>` : ''}`
  const prep = s.preparedAt
    ? `${h?.marker.fresh === false ? '<span class="t-warn">desatualizado</span>' : '<span class="t-ok">em dia</span>'} · ${since(s.preparedAt)}`
    : '<span class="t-warn">nunca preparado</span>'
  const tpl = s.templateDb
    ? `<span class="mono">${esc(s.templateDb)}</span>${h?.templateDb.exists === false ? ' · <span class="t-bad">faltando</span>' : ''}`
    : '<span class="t-warn">ainda não criado</span>'
  const rows: [string, string][] = [
    [
      'Lane e banco',
      h?.lane.db
        ? `<span class="mono">${esc(h.lane.db)}</span>${h.lane.running ? ` · ${plural(h.lane.live.length, 'unidade', 'unidades')} no ar` : ' · parada'}`
        : '…',
    ],
    ['Última subida', s.lastStartMs ? slSec(s.lastStartMs) : 'ainda não subiu'],
    ['Preparo', prep],
    ['Banco modelo', tpl],
    ['Worktree', wtText],
    ['Atualização automática', s.autoRefresh ? 'ligada' : 'desligada'],
  ]
  const a = s.action
  const failed =
    a?.finishedAt && a.ok === false
      ? `<div class="sl-err">${esc(SL_ACTION[a.action] ?? a.action)} falhou: ${esc(a.detail ?? '')}</div>`
      : ''
  const lastError = !failed && s.lastError ? `<div class="sl-err">${esc(s.lastError)}</div>` : ''
  const blocker =
    !busy && h?.refreshBlocker
      ? `<div class="sl-note">A atualização automática está esperando: ${esc(h.refreshBlocker)}</div>`
      : ''
  const done =
    a?.finishedAt && a.ok
      ? `<div class="sl-note">${esc(SL_ACTION[a.action] ?? a.action)} terminou em ${slSec(a.finishedAt - a.startedAt)} · ${since(a.finishedAt)}${a.detail && a.action === 'handoff' ? ` · ${esc(a.detail)}` : ''}</div>`
      : ''
  const dis = busy ? ' disabled' : ''
  const main = h?.lane.running
    ? `<button type="button" class="btn sm" data-sl-do="stop" data-sl-name="${name}"${dis}>${ICONS.stop}Parar</button>`
    : `<button type="button" class="btn ink sm" data-sl-do="start" data-sl-name="${name}"${dis}>${ICONS.play}Subir</button>`
  const item = (verb: string, icon: keyof typeof ICONS, text: string, cls = '') =>
    `<button type="button" role="menuitem"${cls} data-sl-open="${verb}" data-sl-name="${name}"${dis}>${ICONS[icon]}${text}</button>`
  const menu = open
    ? `<div class="v2menu glass" role="menu">${item('configure', 'gear', 'Configurar')}${item('rename', 'pencil', 'Renomear')}${item('handoff', 'forward', 'Entregar para uma task')}${item('delete', 'trash', 'Apagar', ' class="bad"')}</div>`
    : ''
  return `<article class="slcard glass${open ? ' menu-open' : ''}" data-key="sl-${name}" aria-label="Slot ${name}: ${esc(label)}">
      <div class="sl-head"><div class="sl-id"><div class="sl-name">${name}</div><div class="sl-sub">${sub}</div></div><span class="int-st"><span class="dot ${dot}"></span>${esc(label)}</span></div>
      ${url}<dl class="sl-kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>${slSteps(s)}${failed}${lastError}${blocker}${done}
      <div class="sl-foot">${main}<button type="button" class="btn sm" data-sl-open="reset" data-sl-name="${name}"${dis}>Resetar banco</button><button type="button" class="btn sm" data-sl-do="refresh" data-sl-name="${name}"${dis}>${ICONS.refresh}Atualizar agora</button>
        <button type="button" class="ic-more" data-int-menu="${esc(menuId)}" aria-haspopup="menu" aria-expanded="${open}" aria-label="Mais ações do slot ${name}">${ICONS.dots}</button>${menu}</div>
    </article>`
}

/**
 * The section under the modal's title: the controls of the panel's title row and section header, the option error,
 * then the cards (or the panel's own empty and error lines).
 */
export function slotsScreen(data: SlotsJson | null, error: string | null, menuOpen: string | null) {
  const minutes = data?.settings.autoRefreshMinutes ?? 10
  const choices = SL_INTERVALS.includes(minutes) ? SL_INTERVALS : [...SL_INTERVALS, minutes].sort((a, b) => a - b)
  const select = `<label class="cfg-ctl">Atualização automática a cada <select data-sl-interval aria-label="Intervalo da atualização automática">${choices.map((m) => `<option value="${m}"${m === minutes ? ' selected' : ''}>${m < 60 ? `${m} min` : `${m / 60} h`}</option>`).join('')}</select></label>`
  const ctl = `<div class="int-ctl sl-ctl"><button type="button" class="btn ink sm" data-sl-open="create">${ICONS.plus}Novo slot</button>
      <button type="button" class="iconbtn" data-sl-reload title="Ler a saúde agora" aria-label="Ler a saúde dos slots agora">${ICONS.refresh}</button></div>`
  const head = `<header>${ctl}${select}</header>`
  const slots = data?.slots ?? []
  const optErr = data?.options.errors.length
    ? `<div class="sl-err">Não consegui ler as opções do devlanes: ${esc(data.options.errors.join(' · '))}</div>`
    : ''
  const body =
    error !== null && data === null
      ? `<div class="sl-empty glass"><b>Não consegui ler os slots.</b><br><span class="mono">${esc(error)}</span></div>`
      : data === null
        ? '<div class="sl-empty glass">Lendo os slots…</div>'
        : slots.length === 0
          ? '<div class="sl-empty glass">Nenhum slot ainda. Crie o primeiro em <b>Novo slot</b>.</div>'
          : `<div class="slg">${slots.map((s) => slCard(s, menuOpen)).join('')}</div>`
  return `<div class="cfg"><section class="cfg-sec">${head}${optErr}${body}</section></div>`
}

/* The slot modals share one form shape: data-sl-form says which verb the submit sends. */
const slHead = (title: string, sub?: string) =>
  `<div class="dlg-head"><div class="sl-dlg-title"><h3>${title}</h3>${sub ? `<div class="sub2">${sub}</div>` : ''}</div><button class="iconbtn" value="cancel" formnovalidate title="Fechar" aria-label="Fechar">${ICONS.close}</button></div>`
const slFoot = (label: string, cls = 'primary') =>
  `<div class="id-err" data-sl-err hidden></div><div class="dlg-actions"><button type="button" class="btn" data-dlg-cancel>Cancelar</button><button class="btn ${cls}" value="go">${label}</button></div>`

export function slSetupHtml(options: SlotsJson['options'], s: SlotJson | null) {
  const profile = s?.profile ?? 'default'
  const profiles = options.profiles.some((p) => p.name === profile)
    ? options.profiles
    : [{ name: profile, include: '' }, ...options.profiles]
  const picked = new Set(s?.extraUnits ?? [])
  const optional = options.units.filter((u) => u.optional)
  const known = new Set(optional.map((u) => u.name))
  const other = [...picked].filter((u) => !known.has(u)).join(', ')
  const include = profiles.find((p) => p.name === profile)?.include ?? ''
  const left = `<div class="sl-field"${s ? ' hidden' : ''}><span>Nome</span><input class="dlg-input" name="name" autocomplete="off" spellcheck="false" placeholder="guilherme" value="${esc(s?.name ?? '')}" aria-label="Nome do slot"><small>A pasta fica em WorkTree/slot-&lt;nome&gt; e a lane ganha o próprio banco.</small></div>
      <label class="sl-field"><span>Perfil do devlanes</span><select name="profile" data-sl-profile>${profiles.map((p) => `<option value="${esc(p.name)}" data-include="${esc(p.include)}"${p.name === profile ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select><small data-sl-include>${include ? `Sobe ${esc(include)}` : ''}</small></label>
      <label class="sl-toggle"><input type="checkbox" name="autoRefresh"${s?.autoRefresh === false ? '' : ' checked'}>Atualizar sozinho quando a ${esc(s?.baseRef ?? 'trunk')} andar</label>`
  const right = `<div class="sl-field"><span>Unidades a mais</span><div class="sl-units">${optional.map((u) => `<label title="${esc(u.name)}"><input type="checkbox" name="unit" value="${esc(u.name)}"${picked.has(u.name) ? ' checked' : ''}><span>${esc(u.label)}</span></label>`).join('') || '<small>O devlanes.yaml não tem unidades opcionais.</small>'}</div></div>
      <label class="sl-field"><span>Outras unidades</span><input class="dlg-input" name="other" autocomplete="off" spellcheck="false" placeholder="api-blog, +queue" value="${esc(other)}"><small>Nomes ou +tags do devlanes.yaml, separados por vírgula.</small></label>`
  return `<form method="dialog" class="dlg-form intdlg sldlg" data-sl-form="${s ? 'configure' : 'create'}" data-sl-name="${esc(s?.name ?? '')}" novalidate>
      ${slHead(s ? `Configurar ${esc(s.name)}` : 'Novo slot', s ? 'Vale na próxima subida da lane' : 'O preparo começa logo depois de criar')}
      <div class="id-body"><div class="sl-cols two"><div class="sl-cols">${left}</div><div class="sl-cols">${right}</div></div></div>${slFoot(s ? 'Salvar' : 'Criar slot')}</form>`
}

export type SlotDialogKind = 'rename' | 'handoff' | 'reset' | 'delete'

export function slDialogHtml(kind: SlotDialogKind, s: SlotJson, branchPrefix: string, extra: { dirty?: boolean } = {}) {
  const name = esc(s.name)
  const form = (body: string, label: string, cls?: string) =>
    `<form method="dialog" class="dlg-form intdlg sldlg" data-sl-form="${kind}" data-sl-name="${name}" novalidate>${body}${slFoot(label, cls)}</form>`
  if (kind === 'rename')
    return form(
      `${slHead(`Renomear ${name}`)}<div class="id-body"><label class="sl-field"><span>Novo nome</span><input class="dlg-input" name="to" autocomplete="off" spellcheck="false" value="${name}"><small>A pasta e a lane continuam as mesmas.</small></label></div>`,
      'Renomear',
    )
  if (kind === 'handoff')
    return form(
      `${slHead(`Entregar ${name} para uma task`, 'O slot vira a worktree da task e um slot novo começa a ser preparado')}<div class="id-body"><div class="sl-cols two">
      <label class="sl-field"><span>Nome da branch</span><input class="dlg-input" name="slug" autocomplete="off" spellcheck="false" placeholder="corrige-envio-de-template"><small>Em kebab-case; vira ${esc(branchPrefix)}&lt;nome&gt;.</small></label>
      <label class="sl-field"><span>TAG do card (opcional)</span><input class="dlg-input" name="tag" autocomplete="off" spellcheck="false" placeholder="FLOWS-1234"></label></div>
      <div class="id-note">As mudanças que estiverem no slot vão para a branch nova num commit de WIP. A lane é parada antes.</div></div>`,
      'Entregar',
    )
  if (kind === 'reset')
    return form(
      `${slHead(`Resetar o banco de ${name}`)}<div class="id-body"><div class="id-note">O banco da lane volta a ser uma cópia do banco modelo${s.templateDb ? ` (<span class="mono">${esc(s.templateDb)}</span>)` : ''} e o Redis da lane é limpo. Tudo o que foi criado no app desse slot se perde.</div></div>`,
      'Resetar banco',
      'danger',
    )
  const changes = s.health?.worktree.changes ?? 0
  const dirty = extra.dirty || changes > 0
  return form(
    `${slHead(`Apagar ${name}`)}<div class="id-body"><div class="id-note">A worktree, a lane e o banco modelo do slot são removidos.</div>
      ${dirty ? `<div class="sl-err">O slot tem ${changes > 0 ? plural(changes, 'mudança não salva', 'mudanças não salvas') : 'mudanças não salvas'}.</div><label class="sl-toggle"><input type="checkbox" name="force">Apagar mesmo assim e perder as mudanças</label>` : ''}</div>`,
    'Apagar slot',
    'danger',
  )
}
