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
  running: ['rodando', 'info'],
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
  /** The lane's units (cx-env's services): up = a state the provider calls running. */
  services: { name: string; state: string; up: boolean; port: number | null }[]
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

export type SlotsView = { gauges: V1Gauges; slots: V1Slot[]; queueLoad: number; selected: number | null; now: number }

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
      return `<div class="card click slotc ${s.status}${v.selected === s.slot ? ' sel' : ''}" data-key="s-${s.slot}" data-go="#slot/${s.slot}">
        <div class="n">${String(s.slot).padStart(2, '0')}${chip(label, cls, true)}</div>
        <div class="t">${esc(title)}</div>
        <div class="m">${esc(meta)}${s.job ? ` · job ${runNo(s.job.id)}` : ''}</div>
      </div>`
    })
    .join('')
  // cx-env's RAM lock (slot-lease.sh) and default provider: DevRounds admits by each machine's room instead
  // (scheduler/claim.ts), so the switch shows the lock that is always on.
  const ramGate = `<span class="lbl">Trava de RAM</span><button type="button" class="sw ram" role="switch" aria-checked="true" aria-label="Trava de memória" disabled title="O DevRounds só põe um run onde a máquina tem memória livre para ele; não dá para desligar"></button>`
  const controls = `<div class="card ctlrow" data-key="slot-controls">${ramGate}</div>`
  const empty =
    slots.length === 0
      ? '<div class="empty" data-key="slots-empty">Nenhuma worktree com ambiente ou run ao vivo. Um run com ambiente (lane) ocupa a próxima.</div>'
      : ''
  return `${headerHtml(v.gauges, 'Slots', `${busy.length} de ${slots.length} em uso${unowned ? ` · ${unowned} sem TAG` : ''}`, subButton('slots', v.queueLoad))}${controls}<div class="grid2" data-key="slots">${cards}</div>${empty}`
}

export type SlotPanelState = { killArmed: boolean; regenArmed: boolean; busy: boolean }

/** The slot's side panel (cx-env `slotPanel`): its head kicker and title, and the body. */
export function slotPanelHtml(
  s: V1Slot,
  totalBytes: number,
  st: SlotPanelState,
  now: number,
): { kicker: string; title: string; body: string } {
  const [label, cls] = SLOT_STATUS[s.status]
  const up = s.services.filter((x) => x.up)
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
  const svcRow = (x: V1Slot['services'][number]) =>
    `<div class="svc" data-key="svc-${esc(x.name)}">
        <div class="l"><div class="n"><span class="dot ${x.up ? 'live' : ''}"></span>${esc(x.name)}</div><div class="m">${esc(x.state)}${x.port !== null ? ` · :${x.port}` : ''}</div></div>
        <div class="mem"></div>
        <button class="sw" role="switch" aria-checked="${x.up ? 'true' : 'false'}" disabled title="A lane liga e desliga os serviços pelo devlanes"></button>
      </div>`
  const services =
    s.services.length === 0
      ? `<div class="empty">${s.processes > 0 ? 'A lane não informou serviços.' : 'Nenhum serviço de pé.'}</div>`
      : `<details class="fold" data-key="svc-group-${s.slot}"><summary>Serviços <span class="${up.length > 0 ? 'c-ok' : 'dim'}">· ${up.length} de ${s.services.length} ${up.length === 1 ? 'ativo' : 'ativos'}</span><span class="chev">${ICONS.chevron}</span></summary><div class="rows">${s.services.map(svcRow).join('')}</div></details>`
  const body = `<div class="chips" data-key="chips">${chip(label, cls, true)}${s.laneState ? chip(s.laneState, 'mono') : ''}${s.job ? jobChip(s.job) : ''}</div>
      <div class="card" style="margin-top:12px;padding:4px 14px" data-key="facts">
        ${s.appUrl ? `<div class="kv"><span class="l">App</span><span class="r"><a href="${esc(s.appUrl)}" target="_blank" rel="noreferrer">${esc(s.appUrl.replace(/^https?:\/\//, ''))}</a></span></div>` : ''}
        ${s.job ? `<div class="kv"><span class="l">Job</span><span class="r"><a href="#/runs/${esc(s.job.id)}">${runNo(s.job.id)}</a> · ${esc(s.job.kind)}</span></div>` : ''}
        ${history}
        <div class="kv"><span class="l">Worktree</span><span class="r" title="${esc(s.cwd)}">${esc(baseName(s.cwd))}</span></div>
        <div class="kv"><span class="l">Máquina</span><span class="r">${esc(s.machine)}</span></div>
        <div class="kv"><span class="l">Memória</span><span class="r">${mb(s.memoryBytes)} · ${pct(totalBytes > 0 ? (s.memoryBytes / totalBytes) * 100 : null)} da máquina</span></div>
        <div class="kv"><span class="l">Processos</span><span class="r">${s.processes}</span></div>
        ${s.ports.length ? `<div class="kv"><span class="l">Portas</span><span class="r">${s.ports.join(' ')}</span></div>` : ''}
      </div>
      <div class="actions" data-key="actions">
        ${s.appUrl ? `<button class="btn" data-open-browser="${esc(s.appUrl)}" title="Abre o app deste slot no navegador da máquina, dentro do painel">Abrir no painel</button>` : ''}
        ${regen ? `<button class="btn${killable ? (st.regenArmed ? ' danger armed' : '') : ' primary'}" data-regen="${s.slot}" ${st.busy ? 'disabled' : ''} title="${killable ? `Para o que está rodando aqui e roda ${esc(regen)} de novo nesta worktree` : `Roda ${esc(regen)} de novo nesta worktree`}">${esc(regenLabel)}</button>` : ''}
        ${killable ? `<button class="btn danger${st.killArmed ? ' armed' : ''}" data-kill="${s.slot}" ${st.busy ? 'disabled' : ''}>${esc(killLabel)}</button>` : ''}
      </div>
      ${!regen && idle ? '<div class="sub2" style="margin-top:8px">Nada rodou aqui ainda. Um `run start --cwd` nesta pasta ocupa o slot.</div>' : ''}
      <div class="sect"><h2>Serviços</h2><span class="spacer"></span><span class="sub2">${up.length} de pé</span></div>
      <div data-key="up">${services}</div>`
  return { kicker: `wt${s.slot}`, title: s.tag ?? 'Slot livre', body }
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
  docker: { processes: number; bytes: number } | null
  health: { verdict: HealthCheck['verdict']; checks: HealthCheck[] } | null
  now: number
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
  const docker = v.docker
    ? `<div class="sub2" style="margin:0 0 2px">${v.docker.processes} processos · ${mb(v.docker.bytes)} somados</div><div class="empty">O executor soma a memória dos containers; ainda não lê um a um nem o RabbitMQ.</div>`
    : '<div class="empty">Sem leitura de memória.</div>'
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
        <div class="tile"><div class="l">Docker VM</div><div class="v">${v.tiles.dockerBytes === null ? '–' : gb(v.tiles.dockerBytes)}</div><div class="l">vmmemWSL</div></div>
      </div>
      <div class="sect"><h2>Para onde foi a memória</h2><span class="spacer"></span><button class="btn small" data-optimize disabled title="Nada residual agora: o executor ainda não aponta processos sem dono">Otimizar memória</button></div>
      <div class="card" data-key="memory">${memoryCard(v.memory)}</div>
      <div class="sect"><h2>Quem está consumindo</h2></div>
      <div class="card" data-key="consumers">${consumers || '<div class="empty">Sem leitura de processos.</div>'}</div>
      ${perProject}
      <div class="sect"><h2>Docker</h2></div>
      <div class="card" data-key="docker">${docker}</div>
      <div class="sect"><h2>Saúde do motor</h2><span class="spacer"></span><button class="btn small" data-restart-daemon disabled title="O executor ainda não aceita reinício pelo painel: devrounds-executor upgrade na máquina">Reiniciar</button>${verdict}</div>
      <div class="card" data-key="checks">${checks}</div>`
}

/* ---------- Worktrees ---------- */

export type WtGroup = 'in-use' | 'open' | 'merged' | 'no-pr' | 'detached' | 'closed' | 'loose'
// [group, title, what it means]. cx-env's third column says what deleting does; DevRounds does not delete them yet.
const WT_GROUPS: [WtGroup, string, string][] = [
  ['in-use', 'Em uso', 'Slot, sessão do agente, processo ou lane com ambiente vivo. Nunca apagadas daqui.'],
  ['open', 'PR aberta', 'Trabalho em review. Nunca apagadas daqui.'],
  [
    'merged',
    'Mergeadas',
    'O código já está na trunk: apaga a pasta e a branch local. Pula as com mudança não commitada ou commit depois da PR.',
  ],
  [
    'no-pr',
    'Sem PR',
    'Apaga só as limpas e mantém a branch. Protege as com mudança, commit só local ou run em andamento.',
  ],
  ['detached', 'Sem branch', 'HEAD solto. Apaga só as limpas e sem commit só local.'],
  ['closed', 'PR fechada sem merge', 'Uma a uma, de propósito: pode ser trabalho que você ainda quer. A branch fica.'],
  ['loose', 'Órfãs', 'Pastas de lane que o git já não conhece (sobra de worktree removida pela metade).'],
]
export type WtItem = {
  path: string
  name: string
  branch: string | null
  group: WtGroup
  pr: { number: number; id: string } | null
  bytes: number
  lastActivity: number | null
}
export type WorktreesView = {
  connected: boolean
  items: WtItem[] | null
  scannedAt: number | null
  machine: string
  multi: boolean
  now: number
}

function wtRow(i: WtItem, now: number) {
  const pr = i.pr ? `<a class="open" href="#/pulls/${esc(i.pr.id)}">#${i.pr.number}</a>` : ''
  const meta = [
    i.branch ? `<span class="mono">${esc(i.branch)}</span>` : 'HEAD solto',
    pr,
    i.lastActivity ? since(i.lastActivity, now) : '',
  ]
    .filter(Boolean)
    .join(' · ')
  return `<div class="row" data-key="wt-${esc(i.path)}"><div class="name"><div>${esc(i.name)}</div><div class="dim" style="font-size:11.5px;white-space:normal">${meta}</div></div></div>`
}

export function worktreesHtml(v: WorktreesView): string {
  const items = v.items
  const sub =
    items === null
      ? 'sem leitura'
      : `${items.length} pastas${v.multi ? ` · ${esc(v.machine)}` : ''} · lidas ${since(v.scannedAt, v.now)}`
  const head = `<div class="head" data-key="head">${backButton('worktrees', v.multi ? `#system/${v.machine}` : '#system')}<div><h1>Worktrees</h1><div class="sub">${liveDot(v.connected)}${sub}</div></div><span class="spacer"></span><button class="btn small" data-wt-scan disabled title="O executor relê o disco sozinho a cada varredura">Ler de novo</button></div>`
  if (items === null)
    return `${head}<div class="empty" data-key="wt-empty">Nenhuma leitura ainda: o executor desta máquina não mandou a varredura do disco.</div>`
  const groups = WT_GROUPS.map(([g, title, why]) => {
    const list = items.filter((i) => i.group === g)
    if (list.length === 0) return ''
    return `<div class="card wtgroup" data-key="wtg-${g}"><div class="wt-head"><div class="l"><div class="n">${title} <span class="dim">· ${list.length}</span></div><div class="d">${why}</div></div></div>
        <details class="fold mem" data-key="wtf-${g}"><summary>Ver a lista<span class="chev">${ICONS.chevron}</span></summary><div class="rows">${list.map((i) => wtRow(i, v.now)).join('')}</div></details></div>`
  }).join('')
  return head + (groups || '<div class="empty" data-key="wt-none">Nenhuma worktree nesta máquina.</div>')
}
