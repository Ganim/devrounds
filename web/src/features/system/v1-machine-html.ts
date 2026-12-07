import { V1_ICONS } from '../../ui/v1/icons.ts'
import { dkEsc } from '../../ui/v2/detail-kit.ts'

// Computador, Slots, Worktrees and Fila (P5-T57): cx-env V1's `systemScreen`, `slotsScreen`, `slotPanel`,
// `worktreesScreen` and `queueScreen` of page.html @7d69dd2, as the same markup strings (ui/v2/html.tsx turns them
// into elements) so v1.css draws them as cx-env does. The input is already DevRounds' (machine-view.ts reads it from the
// API): a slot is a worktree of the project with a lane or a live run, a job is a run, the daemon is the executor.

const esc = dkEsc
const ICONS = V1_ICONS
const gb = (b: number) => `${(b / 1024 ** 3).toFixed(1).replace('.', ',')} GB`
export const mb = (b: number) => (b >= 1024 ** 3 ? gb(b) : `${Math.round(b / 1024 ** 2)} MB`)
const pct = (p: number | null | undefined) =>
  p === null || p === undefined ? '–' : `${p.toFixed(p < 10 ? 1 : 0).replace('.', ',')}%`
export const dur = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  if (s < 3600) return `${Math.round(s / 60)} min`
  if (s < 86400) return `${(s / 3600).toFixed(1).replace('.', ',')} h`
  return `${Math.round(s / 86400)} d`
}
const since = (ms: number | null, now: number) =>
  ms === null ? '' : `<time data-ts="${ms}">há ${dur(now - ms)}</time>`
const level = (p: number) => (p >= 85 ? 'bad' : p >= 60 ? 'warn' : '')
const chip = (label: string, cls = '', dot = false) =>
  `<span class="chip ${cls}">${dot ? `<span class="dot ${cls === 'ok' ? 'live' : cls === 'bad' ? 'down' : cls}"></span>` : ''}${esc(label)}</span>`
const ring = (p: number | null, cls = '') => {
  const r = 15.5
  const c = 2 * Math.PI * r
  const v = Math.max(0, Math.min(100, p ?? 0))
  return `<svg viewBox="0 0 40 40"><circle class="track" cx="20" cy="20" r="${r}"/><circle class="arc ${cls || level(v)}" cx="20" cy="20" r="${r}" stroke-dasharray="${((v / 100) * c).toFixed(2)} ${c.toFixed(2)}"/></svg>`
}
const baseName = (path: string) =>
  String(path ?? '')
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() ?? ''

/* ---------- What the screens read ---------- */

export type SlotStatus = 'running' | 'preparing' | 'claimed_idle' | 'unowned' | 'free'
export const SLOT_STATUS: Record<SlotStatus, [string, string]> = {
  running: ['Em uso', 'ok'],
  preparing: ['Preparando', 'info'],
  claimed_idle: ['Reservado', 'warn'],
  unowned: ['Ocupado sem TAG', 'bad'],
  free: ['Livre', ''],
}
/** cx-env `HEALTH.unhealthy`'s label: the unit is up and fails its check. */
const HEALTH_UNHEALTHY = 'de pé, sem resposta'
/** A run as cx-env's job card reads it. `state` is DevRounds' run state. */
export type V1Job = {
  id: string
  tag: string
  kind: string
  state: string
  urgent: boolean
  slot: number | null
  attempts: number
  updatedAt: number
  error: string | null
  position?: number
  backoff?: boolean
}
/** DevRounds run states in cx-env's job words (page.html `JOB_STATE`). */
const JOB_STATE: Record<string, [string, string]> = {
  queued: ['na fila', ''],
  offered: ['atribuído', 'info'],
  admitted: ['subindo ambiente', 'info'],
  // cx-env's word verbatim (its jobs are smoke and test runs; a DevRounds job runs a command, its kind beside it).
  running: ['rodando testes', 'info'],
  finished: ['ok', 'ok'],
  failed: ['falhou (código)', 'bad'],
  orphaned: ['desistiu', 'bad'],
  stopped: ['cancelado', ''],
  skipped: ['pulado', ''],
}
export const jobWord = (state: string) => (JOB_STATE[state] ?? [state, ''])[0]
/** How a slot's last run ended (cx-env `historyLabel`): a finished one reads "encerrado". */
const historyWord = (state: string) => (state === 'finished' ? 'encerrado' : jobWord(state))
const ACTIVE = new Set(['offered', 'admitted', 'running'])
const jobChip = (j: V1Job) => {
  const [l, c] = JOB_STATE[j.state] ?? [j.state, '']
  return chip(l, c)
}
/** A run's first 4 hex digits after a hash sign, as the Atividade screen numbers them. */
export const runNo = (id: string) => `#${id.slice(0, 4)}`

export type V1Slot = {
  slot: number
  /** The worktree's id in the environments inventory (`<machine>:<cwd key>`). */
  id: string
  status: SlotStatus
  tag: string | null
  ports: number[]
  memoryBytes: number
  processes: number
  job: V1Job | null
  /** What the worktree ran last, nothing alive: cx-env's `lastJob`. */
  lastJob: { id: string; tag: string; kind: string; state: string; at: number; reason: string | null } | null
  appUrl: string | null
  cwd: string
  machine: string
  laneState: string | null
  /**
   * The lane's units (cx-env's services): up = a state the provider calls running; `health` 'unhealthy' = up but failing
   * its check (cx-env's bound-but-not-answering), with the provider's reason in `healthDetail`.
   */
  services: {
    name: string
    state: string
    up: boolean
    port: number | null
    /** The unit's first URL (Abrir admin opens the admin web unit's). */
    url: string | null
    /** Processes, memory and CPU of the unit as the provider measured them; null on a reading without them. */
    procs: number | null
    memoryBytes: number | null
    cpuPct: number | null
    health: 'unhealthy' | null
    healthDetail: string | null
  }[]
  /** Job type a "Regenerar ambiente" runs again here: the last one. */
  regenJobType: string | null
  live: number
}

export type V1Gauges = {
  connected: boolean
  usedBytes: number
  totalBytes: number
  cpuPct: number | null
  /** The containers category (cx-env's vmmemWSL); null without a memory reading. */
  dockerBytes: number | null
}

/* ---------- Sub-screens (page.html `PARENT`, `SUBSCREEN`, `subButton`, `backButton`) ---------- */

const PARENT = { queue: ['slots', 'Slots'], worktrees: ['system', 'Computador'] } as const
const SUBSCREEN = { slots: ['queue', 'Fila'], system: ['worktrees', 'Worktrees'] } as const

function subButton(parent: keyof typeof SUBSCREEN, n = 0, go?: string) {
  const [id, label] = SUBSCREEN[parent]
  return `<button type="button" class="btn sm subbtn" data-key="sub-${id}" data-go="${go ?? `#${id}`}" aria-label="${label}" title="${label}">${ICONS[id]}<span class="lbl">${label}</span>${n > 0 ? `<span class="nbadge">${n}</span>` : ''}</button>`
}
function backButton(screen: keyof typeof PARENT, go?: string) {
  const [parent, label] = PARENT[screen]
  return `<button type="button" class="iconbtn back" data-key="back" data-go="${go ?? `#${parent}`}" aria-label="Voltar para ${label}" title="Voltar para ${label}">${ICONS.back}</button>`
}
const liveDot = (connected: boolean) => `<span class="dot ${connected ? 'live' : 'down'}"></span>`

function headerHtml(g: V1Gauges, title: string, sub: string, action: string) {
  const memPct = g.totalBytes > 0 ? (g.usedBytes / g.totalBytes) * 100 : 0
  const vm = g.dockerBytes
  return `<div class="head" data-key="head">
      <div><h1>${esc(title)}</h1><div class="sub">${liveDot(g.connected)}${sub}</div></div>
      <span class="spacer"></span>
      ${action}
    </div>
    <div class="rings" data-key="rings">
      <div class="ring">${ring(g.cpuPct)}<div><div class="lbl">CPU</div><div class="val">${pct(g.cpuPct)}</div></div></div>
      <div class="ring">${ring(memPct)}<div><div class="lbl">RAM</div><div class="val">${(g.usedBytes / 1024 ** 3).toFixed(1).replace('.', ',')} <small>/ ${Math.round(g.totalBytes / 1024 ** 3)} GB</small></div></div></div>
      <div class="ring">${ring(0, vm === null ? 'idle' : '')}<div><div class="lbl">Docker</div><div class="val">${vm === null ? '–' : gb(vm)}</div></div></div>
    </div>`
}

/* ---------- Slots ---------- */

export type SlotsView = {
  gauges: V1Gauges
  slots: V1Slot[]
  queueLoad: number
  selected: number | null
  now: number
  /** The machine whose Trava de RAM the switch turns; null hides it (no machine paired). */
  ramMachine: string | null
  ramGateBypassed: boolean
  ramBusy: boolean
}

export function slotsHtml(v: SlotsView): string {
  const { slots, now } = v
  const busy = slots.filter((s) => s.status !== 'free' || s.processes > 0)
  const unowned = slots.filter((s) => s.status === 'unowned').length
  const cards = slots
    .map((s) => {
      const [label, cls] = SLOT_STATUS[s.status]
      const idle = s.status === 'free' && s.processes === 0
      const meta = idle
        ? s.lastJob
          ? `${s.lastJob.tag} · ${historyWord(s.lastJob.state)} há ${dur(now - s.lastJob.at)}`
          : 'vazio'
        : `${s.ports.length ? `:${s.ports[0]}` : 'sem porta'} · ${mb(s.memoryBytes)} · ${s.processes} proc`
      const title = s.tag ?? 'Disponível'
      // cx-env's card: units up but not answering take the status chip's place.
      const unhealthy = s.services.filter((x) => x.up && x.health === 'unhealthy').length
      return `<div class="card click slotc ${s.status}${v.selected === s.slot ? ' sel' : ''}" data-key="s-${s.slot}" data-go="#slot/${s.slot}">
        <div class="n">${String(s.slot).padStart(2, '0')}${unhealthy ? chip(`${unhealthy} sem resposta`, 'bad', true) : chip(label, cls, true)}</div>
        <div class="t">${esc(title)}</div>
        <div class="m">${esc(meta)}${s.job ? ` · job ${runNo(s.job.id)}` : ''}</div>
      </div>`
    })
    .join('')
  // The machine's Trava de RAM (P5-T92): on, the scheduler places a run only where its memory need fits; off
  // (machines.ram_gate_bypassed), it places with no room left. cx-env's Provedor seg shows only with 2+ providers, and
  // DevRounds lanes have one (devlanes), so it never shows. data-ram-gate keeps cx-env's contract: "on" turns it off.
  const bypass = v.ramGateBypassed
  const ramGate = v.ramMachine
    ? `<span class="lbl${bypass ? ' c-warn' : ''}">Trava de RAM</span><button type="button" class="sw ram${v.ramBusy ? ' busy' : ''}" role="switch" aria-checked="${bypass ? 'false' : 'true'}" aria-label="Trava de memória" data-ram-gate="${bypass ? 'off' : 'on'}" title="${bypass ? 'Sobe sem RAM livre — a máquina pode travar' : 'Só sobe com memória livre para o run'}"></button>`
    : ''
  const controls = ramGate ? `<div class="card ctlrow" data-key="slot-controls">${ramGate}</div>` : ''
  const empty =
    slots.length === 0
      ? '<div class="empty" data-key="slots-empty">Nenhuma worktree com ambiente ou run ao vivo. Um run com ambiente (lane) ocupa a próxima.</div>'
      : ''
  return `${headerHtml(v.gauges, 'Slots', `${busy.length} de ${slots.length} em uso${unowned ? ` · ${unowned} sem TAG` : ''}`, subButton('slots', v.queueLoad))}${controls}<div class="grid2" data-key="slots">${cards}</div>${empty}`
}

/** `pending`: the `<slot>/<unit>` switches whose start or stop is on its way. */
export type SlotPanelState = { killArmed: boolean; regenArmed: boolean; busy: boolean; pending: Set<string> }

/** A lane unit that belongs to the project's admin app (cx-env's `admin-api`/`admin-web`; devlanes `api-admin`). */
const ADMIN_UNIT = /(^|-)admin(-|$)/

/**
 * cx-env's "Subir admin" units: the lane's admin units, the API first, and the web one whose being up means the admin
 * is up (cx-env's `admin-web`). A lane without admin units has neither button.
 */
export function adminUnitsOf(s: V1Slot): { names: string[]; web: V1Slot['services'][number] } | null {
  const units = s.services.filter((x) => ADMIN_UNIT.test(x.name))
  const web = units.find((x) => /web/.test(x.name)) ?? units.at(-1)
  if (!web) return null
  return { names: [...units.filter((x) => x !== web).map((x) => x.name), web.name], web }
}

/** The slot's side panel (cx-env `slotPanel`): its head kicker and title, and the body. */
export function slotPanelHtml(
  s: V1Slot,
  totalBytes: number,
  st: SlotPanelState,
  now: number,
  slots: V1Slot[],
): { kicker: string; title: string; body: string } {
  const [label, cls] = SLOT_STATUS[s.status]
  const up = s.services.filter((x) => x.up)
  // cx-env runs one admin per machine (pages/admin pins the inspector's port), so another slot's blocks this one's.
  const admin = adminUnitsOf(s)
  const adminUp = admin?.web.up === true
  const adminElsewhere = slots.find(
    (o) => o.slot !== s.slot && o.machine === s.machine && adminUnitsOf(o)?.web.up === true,
  )
  const adminBusy = admin !== null && st.pending.has(`${s.slot}/${admin.web.name}`)
  const idle = s.status === 'free' && s.processes === 0
  const h = s.lastJob
  const history =
    h && (idle || s.status === 'claimed_idle')
      ? `<div class="kv"><span class="l">Histórico</span><span class="r"><a href="#/runs/${esc(h.id)}">${runNo(h.id)}</a> · ${esc(h.tag)} · ${esc(h.kind)} · ${esc(historyWord(h.state))} ${since(h.at, now)}</span></div>
        ${h.reason ? `<div class="sub2" style="margin:-2px 0 8px" title="${esc(h.reason)}">${esc(h.reason.length > 160 ? `${h.reason.slice(0, 160)}…` : h.reason)}</div>` : ''}`
      : ''
  const killable = s.live > 0
  const killLabel = st.busy
    ? 'Matando…'
    : st.killArmed
      ? s.job
        ? `Confirmar: cancela o job ${runNo(s.job.id)}`
        : 'Confirmar: mata o ambiente'
      : 'Matar ambiente'
  const regen = s.regenJobType
  const regenLabel = killable
    ? st.regenArmed
      ? `Confirmar: derruba e roda ${regen} de novo`
      : 'Regenerar ambiente'
    : `Rodar ${regen} de novo`
  // Each switch runs `devlanes start|stop <unit>` in the slot's worktree, as the devlanes-unit job (P5-T92); Reiniciar
  // (P5-T122) runs `devlanes restart <unit>` there, shown as cx-env shows it: only on an up unit failing its check.
  const svcRow = (x: V1Slot['services'][number]) => {
    const busy = st.pending.has(`${s.slot}/${x.name}`)
    const unhealthy = x.up && x.health === 'unhealthy'
    const health = unhealthy
      ? `<span class="c-bad">${HEALTH_UNHEALTHY}${x.healthDetail ? ` (${esc(x.healthDetail)})` : ''}</span>`
      : ''
    return `<div class="svc" data-key="svc-${esc(x.name)}">
        <div class="l"><div class="n"><span class="dot ${x.up ? (unhealthy ? 'down' : 'live') : ''}"></span>${esc(x.name)}</div><div class="m">${esc(x.state)}${x.port !== null ? ` · :${x.port}` : ''}${x.up && x.procs !== null ? ` · ${x.procs} proc${x.cpuPct !== null ? ` · CPU ${pct(x.cpuPct)}` : ''}` : ''}${health ? ` · ${health}` : ''}</div></div>
        <div class="mem">${x.up && x.memoryBytes !== null ? mb(x.memoryBytes) : ''}</div>
        ${unhealthy ? `<button class="btn small" data-restart="${esc(x.name)}" data-slot="${s.slot}" ${busy ? 'disabled' : ''} title="Mata e sobe de novo ${esc(x.name)}">${busy ? 'Reiniciando…' : 'Reiniciar'}</button>` : ''}
        <button class="sw${busy ? ' busy' : ''}" role="switch" aria-checked="${x.up ? 'true' : 'false'}" data-service="${esc(x.name)}" data-slot="${s.slot}" data-up="${x.up ? 1 : 0}" ${busy ? 'disabled' : ''} title="${x.up ? 'Parar' : 'Subir'} ${esc(x.name)}"></button>
      </div>`
  }
  const services =
    s.services.length === 0
      ? `<div class="empty">${s.processes > 0 ? 'A lane não informou serviços.' : 'Nenhum serviço de pé.'}</div>`
      : `<details class="fold" data-key="svc-group-${s.slot}"><summary>Serviços <span class="${up.length > 0 ? 'c-ok' : 'dim'}">· ${up.length} de ${s.services.length} ${up.length === 1 ? 'ativo' : 'ativos'}</span><span class="chev">${ICONS.chevron}</span></summary><div class="rows">${s.services.map(svcRow).join('')}</div></details>`
  const unhealthyCount = s.services.filter((x) => x.up && x.health === 'unhealthy').length
  const body = `<div class="chips" data-key="chips">${chip(label, cls, true)}${s.laneState ? chip(s.laneState, 'mono') : ''}${s.job ? jobChip(s.job) : ''}${unhealthyCount ? chip(`${unhealthyCount} sem resposta`, 'bad', true) : ''}</div>
      <div class="card" style="margin-top:12px;padding:4px 14px" data-key="facts">
        ${s.appUrl ? `<div class="kv"><span class="l">App</span><span class="r"><a href="${esc(s.appUrl)}" target="_blank" rel="noreferrer">${esc(s.appUrl.replace(/^https?:\/\//, ''))}</a></span></div>` : ''}
        ${s.job ? `<div class="kv"><span class="l">Job</span><span class="r"><a href="#/runs/${esc(s.job.id)}">${runNo(s.job.id)}</a> · ${esc(s.job.kind)}</span></div>` : ''}
        ${history}
        <div class="kv"><span class="l">Worktree</span><span class="r" title="${esc(s.cwd)}">${esc(baseName(s.cwd))}</span></div>
        <div class="kv"><span class="l">Memória</span><span class="r">${mb(s.memoryBytes)} · ${pct(totalBytes > 0 ? (s.memoryBytes / totalBytes) * 100 : null)} da máquina</span></div>
        <div class="kv"><span class="l">CPU · processos</span><span class="r">${pct(null)} · ${s.processes}</span></div>
        ${s.ports.length ? `<div class="kv"><span class="l">Portas</span><span class="r">${s.ports.join(' ')}</span></div>` : ''}
      </div>
      <div class="actions" data-key="actions">
        ${admin && !adminUp ? `<button class="btn primary" data-admin="${s.slot}" ${adminBusy || adminElsewhere ? 'disabled' : ''} title="${adminElsewhere ? `O admin já está de pé em wt${adminElsewhere.slot}` : `Sobe ${esc(admin.names.join(' e '))} neste slot`}">${adminBusy ? 'Subindo admin…' : 'Subir admin'}</button>` : ''}
        ${s.appUrl ? `<button class="btn" data-open-browser="${esc(s.appUrl)}" title="Abre o app deste slot no navegador da máquina, dentro do painel">Abrir no painel</button>` : ''}
        ${admin && adminUp && admin.web.url ? `<a class="btn" href="${esc(admin.web.url)}" target="_blank" rel="noreferrer">${ICONS.ext} Abrir admin</a>` : ''}
        ${regen ? `<button class="btn${killable ? (st.regenArmed ? ' danger armed' : '') : ' primary'}" data-regen="${s.slot}" ${st.busy ? 'disabled' : ''} title="${killable ? `Para o que está rodando aqui e roda ${esc(regen)} de novo nesta worktree` : `Roda ${esc(regen)} de novo nesta worktree`}">${esc(regenLabel)}</button>` : ''}
        ${killable || up.length > 0 ? `<button class="btn danger${st.killArmed ? ' armed' : ''}" data-kill="${s.slot}" ${st.busy ? 'disabled' : ''}>${esc(killLabel)}</button>` : ''}
      </div>
      ${!regen && idle ? '<div class="sub2" style="margin-top:8px">Nada rodou aqui ainda. Um `run start --cwd` nesta pasta ocupa o slot.</div>' : ''}
      ${adminElsewhere && admin && !adminUp ? `<div class="sub2" style="margin-top:8px">O admin já está em wt${adminElsewhere.slot}${adminElsewhere.tag ? ` (${esc(adminElsewhere.tag)})` : ''}: uma instância por máquina.</div>` : ''}
      <div class="sect"><h2>Serviços</h2><span class="spacer"></span><span class="sub2">${up.length} de pé</span></div>
      <div data-key="up">${services}</div>`
  // The machine sits where cx-env's kicker names the slot's owner (cx-env has one machine; its facts card has no row
  // for it, and the panel keeps cx-env's rows).
  return { kicker: `wt${s.slot} · ${s.machine}`, title: s.tag ?? 'Slot livre', body }
}

/* ---------- Fila ---------- */

export type QueueView = {
  connected: boolean
  active: V1Job[]
  queued: V1Job[]
  recent: V1Job[]
  capacity: number | null
  deadLetter: number
  stalls24h: number
  pending: Set<string>
  now: number
}

function jobCard(j: V1Job, pending: Set<string>, now: number, extra = '') {
  const busy = pending.has(j.id)
  const jump =
    j.state === 'queued'
      ? `<div class="actions" data-key="prio"><button class="btn small${j.urgent ? '' : ' primary'}" data-prioritize="${esc(j.id)}" data-on="${j.urgent ? 0 : 1}" ${busy ? 'disabled' : ''} title="${j.urgent ? 'Devolve o job à ordem normal da fila' : 'Passa na frente de todos os jobs não urgentes da fila; espera só a próxima vaga livre'}">${busy ? 'Salvando…' : j.urgent ? 'Tirar urgência' : 'Furar fila'}</button></div>`
      : ''
  return `<div class="card job" data-key="j-${esc(j.id)}">
      <div class="t"><a href="#/runs/${esc(j.id)}" class="mono">${runNo(j.id)}</a> ${esc(j.tag)} <span class="dim">· ${esc(j.kind)}</span></div>
      <div>${jobChip(j)}${j.urgent ? ` ${chip('Urgente', 'bad')}` : ''}</div>
      <div class="m">${j.slot === null ? 'sem slot' : `wt${j.slot}`} · tent. ${j.attempts}${extra} · ${since(j.updatedAt, now)}</div>
      ${j.error ? `<div class="e">${esc(j.error)}</div>` : ''}
      ${jump}
    </div>`
}

export function queueHtml(q: QueueView): string {
  const rows = [
    ...q.active.map((j) => jobCard(j, q.pending, q.now)),
    ...q.queued.map((j) =>
      jobCard(j, q.pending, q.now, ` · ${j.position ?? 0}º na fila${j.backoff ? ' (backoff)' : ''}`),
    ),
  ].join('')
  const cap = q.capacity === null ? '' : ` de ${q.capacity}`
  return `<div class="head" data-key="head">${backButton('queue')}<div><h1>Fila</h1><div class="sub">${liveDot(q.connected)}${q.active.length}${cap} em uso · ${q.queued.length} esperando${q.deadLetter ? ` · ${q.deadLetter} desistidos` : ''}${q.stalls24h ? ` · ${q.stalls24h} travadas em 24 h` : ''}</div></div></div>
      <div class="list" data-key="queue">${rows || '<div class="empty">Fila vazia.</div>'}</div>
      <div class="sect"><h2>Recentes</h2></div>
      <div class="list" data-key="recent">${q.recent.map((j) => jobCard(j, q.pending, q.now)).join('') || '<div class="empty">Nenhum job ainda.</div>'}</div>`
}

export const isActiveJob = (state: string) => ACTIVE.has(state)

/* ---------- Computador ---------- */

/** The executor's memory categories in cx-env's four kinds (`MEMORY_KINDS`). */
export type MemKind = 'fixed' | 'temporary' | 'residual' | 'cache'
const MEMORY_KINDS: Record<MemKind, [string, string]> = {
  fixed: ['Fixo', 'Fica enquanto você trabalha: Windows, programas abertos, Docker e as sessões Claude.'],
  temporary: ['Temporário', 'Some quando a tarefa acaba: lanes, runs, builds e o Node que eles abrem.'],
  residual: ['Residual', 'Ninguém usa mais: servidores e MCPs que perderam o dono. É o que «Otimizar memória» mata.'],
  cache: ['Cache', 'O Windows devolve sozinho quando falta memória; não precisa matar nada.'],
}
export type MemGroup = { kind: MemKind; bytes: number; items: { label: string; detail: string; bytes: number }[] }
export type V1Memory = { totalBytes: number; usedBytes: number; groups: MemGroup[] }

function memoryCard(mem: V1Memory | null) {
  if (!mem) return '<div class="empty">Sem leitura de memória.</div>'
  const scale = Math.max(
    mem.totalBytes,
    mem.groups.reduce((a, g) => a + g.bytes, 0),
  )
  const membar = mem.groups
    .filter((g) => g.bytes > 0)
    .map(
      (g) =>
        `<span class="mem-${g.kind}" style="width:${((g.bytes / scale) * 100).toFixed(2)}%" title="${MEMORY_KINDS[g.kind][0]} · ${mb(g.bytes)}"></span>`,
    )
    .join('')
  const legend =
    mem.groups
      .map((g) => `<span><i class="mem-${g.kind}"></i>${MEMORY_KINDS[g.kind][0]} ${mb(g.bytes)}</span>`)
      .join('') +
    `<span><i style="background:var(--surface3)"></i>Livre ${mb(Math.max(0, mem.totalBytes - mem.usedBytes))}</span>`
  const folds = mem.groups
    .map((g) => {
      const rows = g.items
        .map(
          (i) =>
            `<div class="row" data-key="mi-${g.kind}-${esc(i.label)}"><div class="name"><div>${esc(i.label)}</div><div class="dim" style="font-size:11.5px;white-space:normal">${esc(i.detail)}</div></div><span class="v">${mb(i.bytes)}</span></div>`,
        )
        .join('')
      return `<details class="fold mem" data-key="mem-${g.kind}"><summary><span class="swatch mem-${g.kind}"></span>${MEMORY_KINDS[g.kind][0]}<span class="tot">${mb(g.bytes)}</span><span class="chev">${ICONS.chevron}</span></summary><div class="why">${MEMORY_KINDS[g.kind][1]}</div><div class="rows">${rows || '<div class="empty" style="padding:6px 8px">Nada agora.</div>'}</div></details>`
    })
    .join('')
  return `<div class="membar">${membar}</div><div class="memlegend">${legend}</div>${folds}`
}

export type HealthCheck = { name: string; verdict: 'ok' | 'warn' | 'bad' | 'unknown'; detail: string }
export type SystemView = {
  connected: boolean
  machines: { id: string; name: string }[]
  machine: string
  executor: string
  reportAt: number | null
  gauges: V1Gauges
  cpuCount: number | null
  tiles: { nodeProcesses: number; nodeBytes: number; slotsBytes: number; slotsBusy: number; dockerBytes: number | null }
  memory: V1Memory | null
  consumers: { label: string; detail: string; bytes: number }[]
  projects: { label: string; detail: string; bytes: number }[]
  // The executor's engine and broker reading (feature docker); null before the first one, as cx-env's "Lendo".
  docker: V1Docker | null
  // Residual trees «Otimizar memória» may end (feature reclaim); null when the executor cannot end them.
  reclaim: { count: number; bytes: number } | null
  // Whether the executor takes Reiniciar (feature machine-commands, connected).
  canRestart: boolean
  health: { verdict: HealthCheck['verdict']; checks: HealthCheck[] } | null
  now: number
}

export type V1Docker = {
  error: string | null
  vmMemoryBytes: number | null
  vmCpus: number | null
  containers: { name: string; memoryBytes: number; memoryLimitBytes: number; cpuPct: number }[]
  broker: { memoryUsedBytes: number; memoryLimitBytes: number; memAlarm: boolean; diskAlarm: boolean } | null
  brokerError: string | null
}

export type ReclaimItem = {
  pid: number
  name: string
  bytes: number
  processes: number
  reason: string
  commandLine: string
}

/** cx-env's "Otimizar memória" dialog (page.html `openOptimize`): every residual tree, checked. */
export function optimizeDialogHtml(list: ReclaimItem[]): string {
  const rows = list
    .map(
      (c) =>
        `<label class="reclaim"><input type="checkbox" name="pid" value="${c.pid}" checked><div class="l"><div>${esc(c.name)} <span class="dim">· pid ${c.pid}${c.processes > 1 ? ` + ${c.processes - 1}` : ''}</span></div><div class="dim" style="font-size:12px">${esc(c.reason)}</div><div class="cmd">${esc(c.commandLine)}</div></div><span class="v">${mb(c.bytes)}</span></label>`,
    )
    .join('')
  return `<form method="dialog" class="dlg-form" data-optimize-form>
      <div class="dlg-head"><div style="flex:1;min-width:0"><h3>Otimizar memória</h3><div class="sub2">Processos sem dono. Sessões Claude, slots com dono e Docker nunca entram.</div></div><button class="iconbtn" value="cancel" formnovalidate title="Fechar">${ICONS.close}</button></div>
      <div class="dlg-list scroll">${rows}</div>
      <div class="dlg-actions"><button type="button" class="btn" data-dlg-cancel>Cancelar</button><button class="btn danger" value="kill">Matar selecionados</button></div>
    </form>`
}

/** cx-env's Docker card (page.html `systemScreen`): the broker's watermark, then each container. */
function dockerCard(d: V1Docker | null) {
  if (!d) return '<div class="empty">Lendo o Docker…</div>'
  if (d.error) return `<div class="banner">Docker indisponível: ${esc(d.error)}</div>`
  let rabbit = `<div class="sub2">RabbitMQ: sem leitura (${esc(d.brokerError ?? 'sem dados')})</div>`
  if (d.broker) {
    const rr = d.broker
    const p = rr.memoryLimitBytes ? (rr.memoryUsedBytes / rr.memoryLimitBytes) * 100 : 0
    const st =
      rr.memAlarm || rr.diskAlarm
        ? ['ALARME: publicações bloqueadas', 'bad']
        : p >= 70
          ? ['perto do limite', 'warn']
          : ['ok', 'ok']
    rabbit = `<div class="row" data-key="rabbit"><div class="l"><div class="n">RabbitMQ · watermark ${chip(st[0], st[1])}</div><div class="d">${mb(rr.memoryUsedBytes)} de ${mb(rr.memoryLimitBytes)} · ${pct(p)}${rr.diskAlarm ? ' · alarme de disco' : ''}</div></div><div style="width:90px">${bar(p, rr.memAlarm ? 'bad' : '')}</div></div>`
  }
  const rows = d.containers
    .map(
      (x) =>
        `<div class="row" data-key="d-${esc(x.name)}"><div class="l"><div class="n">${esc(x.name)}</div><div class="d">limite ${mb(x.memoryLimitBytes)} · CPU ${pct(x.cpuPct)} de 1 núcleo</div></div><div class="v">${mb(x.memoryBytes)}</div></div>`,
    )
    .join('')
  const sum = d.containers.reduce((a, x) => a + x.memoryBytes, 0)
  return `${rabbit}<div class="sub2" style="margin:8px 0 2px">${d.containers.length} containers · ${mb(sum)} somados${d.vmCpus ? ` · VM com ${d.vmCpus} CPUs` : ''}</div>${rows || '<div class="empty">Nenhum container rodando.</div>'}`
}

const CHECK_CHIP: Record<HealthCheck['verdict'], [string, string]> = {
  ok: ['ok', 'ok'],
  warn: ['atenção', 'warn'],
  bad: ['falha', 'bad'],
  unknown: ['sem leitura', ''],
}
const VERDICT_CHIP: Record<HealthCheck['verdict'], [string, string]> = {
  ok: ['verde', 'ok'],
  warn: ['amarelo', 'warn'],
  bad: ['vermelho', 'bad'],
  unknown: ['sem leitura', ''],
}

export function systemHtml(v: SystemView): string {
  const g = v.gauges
  const memPct = g.totalBytes > 0 ? (g.usedBytes / g.totalBytes) * 100 : 0
  const cpu = g.cpuPct ?? 0
  const c = 2 * Math.PI * 60
  const c2 = 2 * Math.PI * 46
  const consumers = v.consumers
    .map(
      (x) =>
        `<div class="row" data-key="c-${esc(x.label)}"><div class="l"><div class="n">${esc(x.label)}</div><div class="d">${esc(x.detail)}</div></div><div class="v">${mb(x.bytes)}</div></div>`,
    )
    .join('')
  // As cx-env: only worth a section once a second project runs on the machine.
  const perProject =
    v.projects.length > 1
      ? `<div class="sect"><h2>Por projeto</h2></div><div class="card" data-key="projects">${v.projects
          .map(
            (x) =>
              `<div class="row" data-key="p-${esc(x.label)}"><div class="l"><div class="n">${esc(x.label)}</div><div class="d">${esc(x.detail)}</div></div><div class="v">${mb(x.bytes)}</div></div>`,
          )
          .join('')}</div>`
      : ''
  // The machine picker (the Machines page's place, P5 IA spec decision 9): with one machine there is nothing to pick.
  const picker =
    v.machines.length > 1
      ? `<div class="seg" data-key="machines" role="group" aria-label="Máquina">${v.machines.map((m) => `<button type="button" data-go="#system/${esc(m.name)}" class="${m.name === v.machine ? 'on' : ''}">${esc(m.name)}</button>`).join('')}</div>`
      : ''
  const docker = dockerCard(v.docker)
  const residual = v.reclaim?.count ? v.reclaim : null
  const h = v.health
  const checks = h
    ? h.checks
        .map((x) => {
          const [l, cl] = CHECK_CHIP[x.verdict]
          return `<div class="row" data-key="h-${esc(x.name)}"><div class="l"><div class="n">${esc(x.name)}</div><div class="d">${esc(x.detail)}</div></div>${chip(l, cl)}</div>`
        })
        .join('')
    : '<div class="empty">Sem leitura de saúde.</div>'
  const verdict = h ? chip(VERDICT_CHIP[h.verdict][0], VERDICT_CHIP[h.verdict][1], true) : ''
  // The picker already names the machine when there are several; one machine keeps the line as short as cx-env's.
  const where = v.machines.length > 1 ? ` · ${esc(v.machine)}` : ''
  const sub = `executor ${esc(v.executor)}${where}${v.reportAt === null ? ' · sem relatório' : ` · relatório ${since(v.reportAt, v.now)}`}`
  const browser = `<button type="button" class="btn sm subbtn" data-key="sub-browser" data-go="#/browser" aria-label="Abrir navegador" title="Abrir o navegador da máquina">${ICONS.globe}<span class="lbl">Navegador</span></button>`
  const worktrees = subButton('system', 0, v.machines.length > 1 ? `#worktrees/${v.machine}` : '#worktrees')
  return `<div class="head" data-key="head"><div><h1>Computador</h1><div class="sub">${liveDot(v.connected)}${sub}</div></div><span class="spacer"></span>${picker}${browser}${worktrees}</div>
      <div class="card" data-key="rings"><div class="bigring">
        <svg viewBox="0 0 150 150">
          <circle class="t1" cx="75" cy="75" r="60"/><circle class="a1 ${level(memPct)}" cx="75" cy="75" r="60" stroke-dasharray="${((memPct / 100) * c).toFixed(1)} ${c.toFixed(1)}"/>
          <circle class="t1" cx="75" cy="75" r="46"/><circle class="a2 ${level(cpu)}" cx="75" cy="75" r="46" stroke-dasharray="${((cpu / 100) * c2).toFixed(1)} ${c2.toFixed(1)}"/>
        </svg>
        <div>
          <div class="lbl"><span class="dot live"></span>Memória</div><div class="num">${(g.usedBytes / 1024 ** 3).toFixed(1).replace('.', ',')} <small>/ ${Math.round(g.totalBytes / 1024 ** 3)} GB</small></div>
          <div class="lbl" style="margin-top:10px"><span class="dot info"></span>CPU</div><div class="num">${pct(g.cpuPct)}${v.cpuCount === null ? '' : ` <small>· ${v.cpuCount} núcleos</small>`}</div>
        </div>
      </div></div>
      <div class="tiles" data-key="tiles">
        <div class="tile"><div class="l">node.exe</div><div class="v">${v.tiles.nodeProcesses}</div><div class="l">${mb(v.tiles.nodeBytes)}</div></div>
        <div class="tile"><div class="l">Slots</div><div class="v">${mb(v.tiles.slotsBytes)}</div><div class="l">${v.tiles.slotsBusy} com processos</div></div>
        <div class="tile"><div class="l">Docker VM</div><div class="v">${v.tiles.dockerBytes === null ? '–' : gb(v.tiles.dockerBytes)}</div><div class="l">${v.docker?.vmMemoryBytes ? `de ${gb(v.docker.vmMemoryBytes)}` : 'vmmemWSL'}</div></div>
      </div>
      <div class="sect"><h2>Para onde foi a memória</h2><span class="spacer"></span><button class="btn small" data-optimize ${residual ? '' : 'disabled title="Nada residual agora"'}>Otimizar memória${residual ? ` · ${mb(residual.bytes)}` : ''}</button></div>
      <div class="card" data-key="memory">${memoryCard(v.memory)}</div>
      <div class="sect"><h2>Quem está consumindo</h2></div>
      <div class="card" data-key="consumers">${consumers || '<div class="empty">Sem leitura de processos.</div>'}</div>
      ${perProject}
      <div class="sect"><h2>Docker</h2></div>
      <div class="card" data-key="docker">${docker}</div>
      <div class="sect"><h2>Saúde do motor</h2><span class="spacer"></span><button class="btn small" data-restart-daemon ${v.canRestart ? 'title="Reinicia o executor da máquina; os runs em andamento continuam"' : 'disabled title="O executor está desligado ou é antigo demais para reiniciar pelo painel"'}>Reiniciar</button>${verdict}</div>
      <div class="card" data-key="checks">${checks}</div>`
}

/* ---------- Worktrees ---------- */

export type WtGroup = 'in-use' | 'open' | 'merged' | 'no-pr' | 'detached' | 'closed' | 'loose'
// [group, title, what deleting does, whether the group deletes in bulk] (page.html `WT_GROUPS`).
const WT_GROUPS: [WtGroup, string, string, boolean][] = [
  ['in-use', 'Em uso', 'Slot, sessão do agente, processo ou lane com ambiente vivo. Nunca apagadas daqui.', false],
  ['open', 'PR aberta', 'Trabalho em review. Nunca apagadas daqui.', false],
  [
    'merged',
    'Mergeadas',
    'O código já está na trunk: apaga a pasta e a branch local. Pula as com mudança não commitada ou commit depois da PR.',
    true,
  ],
  [
    'no-pr',
    'Sem PR',
    'Apaga só as limpas e mantém a branch. Protege as com mudança, commit só local ou run em andamento.',
    true,
  ],
  ['detached', 'Sem branch', 'HEAD solto. Apaga só as limpas e sem commit só local.', true],
  [
    'closed',
    'PR fechada sem merge',
    'Uma a uma, de propósito: pode ser trabalho que você ainda quer. A branch fica.',
    false,
  ],
  ['loose', 'Órfãs', 'Pastas de lane que o git já não conhece (sobra de worktree removida pela metade).', true],
]
export const WT_TITLE = Object.fromEntries(WT_GROUPS.map(([g, title]) => [g, title])) as Record<WtGroup, string>
/** The groups whose "Excluir N" deletes them all (cx-env's fourth column). */
export const WT_BULK = new Set(WT_GROUPS.filter(([, , , bulk]) => bulk).map(([g]) => g))
/** Whether a row of the group has its own trash button: never in use or in review. */
export const wtSingle = (g: WtGroup) => g !== 'in-use' && g !== 'open'
export type WtItem = {
  path: string
  name: string
  branch: string | null
  group: WtGroup
  pr: { number: number; id: string; headSha: string | null } | null
  bytes: number
  lastActivity: number | null
}
/**
 * A cleanup as cx-env's `snap.worktrees.cleanup`, read from its batch (one worktree-delete job per folder): `deleted`
 * are the finished jobs, `skipped` the ones a check kept (exit 3), the rest of `total - done` never ran.
 */
export type WtCleanup = {
  id: string
  label: string
  running: boolean
  paused: boolean
  cancelled: boolean
  total: number
  done: number
  deleted: string[]
  skipped: { name: string; reason: string }[]
  error: string | null
}
export type WorktreesView = {
  connected: boolean
  items: WtItem[] | null
  scannedAt: number | null
  machine: string
  multi: boolean
  running: boolean
  // A rescan was asked and the executor has not reported a newer scan yet (cx-env's `scanning`).
  scanning: boolean
  // The executor takes the rescan command (feature machine-commands, connected).
  canScan: boolean
  now: number
}

const bar = (p: number, cls = '') =>
  `<div class="bar"><span class="${cls || level(p)}" style="width:${Math.max(0, Math.min(100, p || 0)).toFixed(1)}%"></span></div>`
const wtGroupLabel = (label: string) => WT_TITLE[label as WtGroup] ?? label

/** The cleanup's bar at the top of every V1 screen (page.html `cleanupBar`); '' once dismissed. */
export function cleanupBarHtml(c: WtCleanup | null, seen: string | null): string {
  if (!c || (!c.running && seen === c.id)) return ''
  const p = c.total ? (c.done / c.total) * 100 : 0
  const untouched = c.total - c.done
  // Pause and cancel act between folders: the ones being deleted (up to 3) finish first, so the bar says "pausando".
  const verb = c.cancelled ? 'Cancelando' : c.paused ? 'Pausada' : 'Excluindo worktrees'
  const head = c.running
    ? `${verb} · ${esc(wtGroupLabel(c.label))} · ${c.done} de ${c.total} · ${Math.round(p)}%${c.paused || c.cancelled ? ' · as que estavam saindo terminam' : ''}`
    : `Limpeza ${c.cancelled ? 'cancelada' : 'concluída'} · ${c.deleted.length} apagada${c.deleted.length === 1 ? '' : 's'}${c.skipped.length ? ` · ${c.skipped.length} pulada${c.skipped.length === 1 ? '' : 's'}` : ''}${untouched > 0 ? ` · ${untouched} não tocada${untouched === 1 ? '' : 's'}` : ''}`
  const controls = c.cancelled
    ? ''
    : `${
        c.paused
          ? '<button class="btn small" data-wt-control="resume" title="Volta a apagar de onde parou">Retomar</button>'
          : '<button class="btn small" data-wt-control="pause" title="Termina as pastas que estão saindo e não começa outra">Pausar</button>'
      }<button class="btn small danger" data-wt-control="cancel" title="Termina as pastas que estão saindo e encerra; o resto fica como está">Cancelar</button>`
  const tail = c.running
    ? controls
    : `<button class="btn small" data-wt-report>Ver relatório</button><button class="iconbtn" data-wt-dismiss="${esc(c.id)}" title="Dispensar">${ICONS.close}</button>`
  return `<div class="card jobbar" data-key="jobbar"><div class="jb-row"><span class="jb-t">${head}</span>${tail}</div>${bar(c.running || c.cancelled ? p : 100, 'progress')}${c.error ? `<div class="sub2" style="color:var(--warn)">${esc(c.error)}</div>` : ''}</div>`
}

/** The confirmation of a delete (page.html `openWorktreeDelete`): the inner form of the one dialog. */
export function worktreeDeleteHtml(title: string, names: string[], note: string): string {
  const rows = names
    .slice(0, 300)
    .map((n) => `<div class="opt"><span class="mono">${esc(n)}</span></div>`)
    .join('')
  return `<form method="dialog" class="dlg-form" data-wt-form>
      <div class="dlg-head"><div style="flex:1;min-width:0"><h3>${esc(title)}</h3><div class="sub2">${note}</div></div><button class="iconbtn" value="cancel" formnovalidate title="Fechar">${ICONS.close}</button></div>
      <div class="dlg-list scroll">${rows}</div>
      <div class="dlg-actions"><button type="button" class="btn" data-dlg-cancel>Cancelar</button><button class="btn danger" value="delete">Excluir</button></div>
    </form>`
}

/** The cleanup's report (page.html `openCleanupReport`). */
export function cleanupReportHtml(c: WtCleanup): string {
  const skipped = c.skipped
    .map(
      (x) =>
        `<div class="opt"><div><span class="mono">${esc(x.name)}</span><div class="dim" style="font-size:12px">${esc(x.reason)}</div></div></div>`,
    )
    .join('')
  const deleted = c.deleted.map((n) => `<div class="opt"><span class="mono">${esc(n)}</span></div>`).join('')
  return `<form method="dialog" class="dlg-form">
      <div class="dlg-head"><div style="flex:1;min-width:0"><h3>Relatório da limpeza</h3><div class="sub2">${esc(wtGroupLabel(c.label))}${c.cancelled ? ' · cancelada' : ''} · ${c.deleted.length} apagadas · ${c.skipped.length} puladas${c.total - c.done > 0 ? ` · ${c.total - c.done} não tocadas` : ''}${c.error ? ` · ${esc(c.error)}` : ''}</div></div><button class="iconbtn" value="cancel" formnovalidate title="Fechar">${ICONS.close}</button></div>
      <div class="dlg-list scroll">${skipped ? `<div class="divider">Puladas</div>${skipped}` : ''}${deleted ? `<div class="divider">Apagadas</div>${deleted}` : ''}</div>
    </form>`
}

// No "blocked" chip as cx-env's: the executor's disk scan has no git status, so each folder is checked right before it
// goes (worktree-remove.ts) and the report lists what a check kept.
function wtRow(i: WtItem, allowSingle: boolean, now: number) {
  const pr = i.pr ? `<a class="open" href="#/pulls/${esc(i.pr.id)}">#${i.pr.number}</a>` : ''
  const meta = [
    i.branch ? `<span class="mono">${esc(i.branch)}</span>` : 'HEAD solto',
    pr,
    i.lastActivity ? since(i.lastActivity, now) : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const right = allowSingle
    ? `<button class="iconbtn" data-wt-one="${esc(i.path)}" data-wt-name="${esc(i.name)}" title="Excluir esta worktree">${ICONS.trash}</button>`
    : ''
  return `<div class="row" data-key="wt-${esc(i.path)}"><div class="name"><div>${esc(i.name)}</div><div class="dim" style="font-size:11.5px;white-space:normal">${meta}</div></div>${right}</div>`
}

export function worktreesHtml(v: WorktreesView): string {
  const items = v.items
  const running = v.running
  const sub =
    items === null
      ? 'sem leitura'
      : `${items.length} pastas${v.multi ? ` · ${esc(v.machine)}` : ''} · lidas ${since(v.scannedAt, v.now)}${v.scanning ? ' · relendo…' : ''}`
  const scan = !v.canScan
    ? 'disabled title="O executor desta máquina está desligado ou é antigo demais para reler pelo painel"'
    : v.scanning || running
      ? 'disabled'
      : ''
  const head = `<div class="head" data-key="head">${backButton('worktrees', v.multi ? `#system/${v.machine}` : '#system')}<div><h1>Worktrees</h1><div class="sub">${liveDot(v.connected)}${sub}</div></div><span class="spacer"></span><button class="btn small" data-wt-scan ${scan}>Ler de novo</button></div>`
  if (items === null)
    return `${head}<div class="empty" data-key="wt-empty">Nenhuma leitura ainda: o executor desta máquina não mandou a varredura do disco.</div>`
  const groups = WT_GROUPS.map(([g, title, why, bulk]) => {
    const list = items.filter((i) => i.group === g)
    if (list.length === 0) return ''
    const ok = list.length
    const single = wtSingle(g)
    const button =
      bulk && ok > 0
        ? `<button class="btn small danger" data-wt-group="${g}" ${running ? 'disabled' : ''}>Excluir ${ok}</button>`
        : ''
    return `<div class="card wtgroup" data-key="wtg-${g}"><div class="wt-head"><div class="l"><div class="n">${title} <span class="dim">· ${list.length}</span></div><div class="d">${why}</div></div>${button}</div>
        <details class="fold mem" data-key="wtf-${g}"><summary>Ver a lista<span class="chev">${ICONS.chevron}</span></summary><div class="rows">${list.map((i) => wtRow(i, single && !running, v.now)).join('')}</div></details></div>`
  }).join('')
  return head + (groups || '<div class="empty" data-key="wt-none">Nenhuma worktree nesta máquina.</div>')
}
