// Every hash route, declared once: its pattern, its title, its place in the nav and, for a detail route, the list it
// opens beside (P5 design §3 call 7). `:name` takes the rest of the path. Hash routes stay because fastify-static
// serves `/` with no SPA fallback.

export type RouteName =
  | 'roadmap'
  | 'phase'
  | 'board'
  | 'task'
  | 'work'
  | 'flows'
  | 'pulls'
  | 'pull'
  | 'balance'
  | 'history'
  | 'conventions'
  | 'overview'
  | 'machines'
  | 'system'
  | 'queues'
  | 'jobs'
  | 'runs'
  | 'run'
  | 'sessions'
  | 'session'
  | 'terminal'
  | 'artifacts'
  | 'visual'
  | 'browser'
  | 'findings'
  | 'gates'
  | 'gate'
  | 'batches'
  | 'batch'
  | 'schedules'
  | 'triggers'
  | 'trigger'
  | 'monitors'
  | 'monitor'
  | 'metrics'
  | 'runMetrics'
  | 'environments'
  | 'environment'
  | 'messages'
  | 'mail'
  | 'calendar'
  | 'notifications'
  | 'integrations'
  | 'integration'
  | 'vault'
  | 'secret'
  | 'hubCalls'
  | 'issues'
  | 'issue'
  | 'code'

type RouteSpec = { pattern: string; title: string }

// The DevRounds paths from before the V2 shell. Bookmarks, notes and the control plane's own links (notifications,
// Slack, run summaries) still carry them, so each keeps working: v2Redirect sends it to its V2 home, and the few with
// no V2 screen (LINKED_FROM) draw on their own in `#screen`. The old rail that listed them is gone (P5-T59).
export const ROUTES: Record<RouteName, RouteSpec> = {
  roadmap: { pattern: '/', title: 'Roadmap' },
  phase: { pattern: '/phase/:key', title: 'Phase' },
  board: { pattern: '/board', title: 'Board' },
  task: { pattern: '/board/:task', title: 'Task' },
  work: { pattern: '/work', title: 'Work' },
  // The open flow (`?flow=`), its mode and run stay in the query; the flow editor still draws here (P5-T115 ports it).
  flows: { pattern: '/flows', title: 'Flows' },
  pulls: { pattern: '/pulls', title: 'Pull requests' },
  // A pull request's row id: the shell looks its number up and lands on `#prs/<number>` (app/PullRedirect.tsx).
  pull: { pattern: '/pulls/:id', title: 'Pull request' },
  balance: { pattern: '/balance', title: 'Balance' },
  history: { pattern: '/history', title: 'History' },
  conventions: { pattern: '/conventions', title: 'Conventions' },
  findings: { pattern: '/findings', title: 'Findings' },
  overview: { pattern: '/overview', title: 'Overview' },
  machines: { pattern: '/machines', title: 'Machines' },
  system: { pattern: '/system', title: 'System' },
  environments: { pattern: '/environments', title: 'Environments' },
  // A worktree's id is `<machine id>:<cwd key>` (environments/inventory.ts).
  environment: { pattern: '/environments/:id', title: 'Worktree' },
  queues: { pattern: '/queues', title: 'Queues' },
  jobs: { pattern: '/jobs', title: 'Jobs' },
  runs: { pattern: '/runs', title: 'Runs' },
  run: { pattern: '/runs/:id', title: 'Run' },
  sessions: { pattern: '/sessions', title: 'Sessions' },
  session: { pattern: '/sessions/:id', title: 'Session' },
  terminal: { pattern: '/terminal/:id', title: 'Terminal' },
  // What runs uploaded (artifact_put), one strip per run; the run and task filters stay in the query.
  artifacts: { pattern: '/artifacts', title: 'Artifacts' },
  visual: { pattern: '/visual', title: 'Visual baselines' },
  // The person's own browser on a machine's hub; the machine stays in the query (`?machine=`).
  browser: { pattern: '/browser', title: 'Browser' },
  gates: { pattern: '/gates', title: 'Gates' },
  gate: { pattern: '/gates/:id', title: 'Gate' },
  batches: { pattern: '/batches', title: 'Batches' },
  batch: { pattern: '/batches/:id', title: 'Batch' },
  schedules: { pattern: '/schedules', title: 'Schedules' },
  triggers: { pattern: '/triggers', title: 'Triggers' },
  trigger: { pattern: '/triggers/:id', title: 'Trigger' },
  monitors: { pattern: '/monitors', title: 'Monitors' },
  monitor: { pattern: '/monitors/:id', title: 'Patrol' },
  metrics: { pattern: '/metrics', title: 'Metrics' },
  // The run indicators (spend, failures, gates by period): Execução › Indicadores draws this page.
  runMetrics: { pattern: '/metrics/runs', title: 'Run metrics' },
  messages: { pattern: '/messages', title: 'Messages' },
  mail: { pattern: '/mail', title: 'Mail' },
  calendar: { pattern: '/calendar', title: 'Calendar' },
  notifications: { pattern: '/notifications', title: 'Notifications' },
  integrations: { pattern: '/integrations', title: 'Integrations' },
  integration: { pattern: '/integrations/:id', title: 'Provider' },
  vault: { pattern: '/vault', title: 'Vault' },
  secret: { pattern: '/vault/:id', title: 'Secret' },
  hubCalls: { pattern: '/hub-calls', title: 'Hub calls' },
  issues: { pattern: '/issues', title: 'Issues' },
  // An issue's id is `<provider>:<identifier>` (features/integrations/integrations.ts).
  issue: { pattern: '/issues/:id', title: 'Issue' },
  // The code viewer (P7-T04): the repository, ref and file stay in the query, so a file is a link.
  code: { pattern: '/code', title: 'Código' },
}

// The `#fluxo/<area>` path words and the Fluxo view each opens (V1Flow.tsx FLOW_VIEWS).
const AREA_VIEW: Record<string, string> = {
  filas: 'queues',
  agentes: 'agents',
  propostas: 'proposals',
  alertas: 'alerts',
  fluxos: 'definition',
}

// Paths older links still use: bookmarks and P1-era notes say #/run/<id>; pages link #/runs/<id> since P5-T12.
const ALIASES: [pattern: string, name: RouteName][] = [['/run/:id', 'run']]

/**
 * The cx-env V2 screens (page-v2.html @7d69dd2 `V2_TABS`, `V2_MORE`), under the panel's own hashes (`#terminals`, no
 * slash), so a link or a habit from cx-env lands on the same screen. Until each screen is ported (P5-T45..T57) it
 * draws the DevRounds page in `page`; the old `#/x` routes keep working beside them (P5 V2 shell spec, decision 4).
 */
export type V2Screen =
  | 'terminals'
  | 'tarefas'
  | 'architect'
  | 'linear'
  | 'trace'
  | 'metrics'
  | 'settings'
  | 'integrations'
  | 'slack'
  | 'google'
  | 'prs'
  | 'flow'
  | 'triggers'
  | 'slots'
  | 'system'
  | 'plano'
  | 'execucao'
  | 'codigo'

export const V2_SCREENS: Record<V2Screen, { label: string; hash: string; page: RouteName; aliases?: string[] }> = {
  terminals: { label: 'Terminais', hash: '#terminals', page: 'sessions' },
  tarefas: { label: 'Tarefas', hash: '#tarefas', page: 'work' },
  architect: { label: 'Agentes', hash: '#architect', page: 'issues' },
  linear: { label: 'Projetos', hash: '#linear', page: 'issues' },
  trace: { label: 'Atividade', hash: '#trace', page: 'runs' },
  metrics: { label: 'Métricas', hash: '#metricas', page: 'metrics', aliases: ['#metrics'] },
  // Both open the Configurações modal over the screen below (P5 IA spec, decision 4): matchRoute reads them as
  // `settings`, never as a screen. Kept here so a link to either (the V1 rail's Integrações) has its hash.
  settings: { label: 'Configurações', hash: '#configuracoes', page: 'notifications', aliases: ['#settings'] },
  integrations: { label: 'Integrações', hash: '#configuracoes/integracoes', page: 'integrations' },
  slack: { label: 'Slack', hash: '#slack', page: 'messages' },
  google: { label: 'Google', hash: '#google', page: 'mail' },
  prs: { label: 'PRs', hash: '#prs', page: 'pulls' },
  flow: { label: 'Fluxo', hash: '#flow', page: 'flows', aliases: ['#fluxo'] },
  triggers: { label: 'Gatilhos', hash: '#triggers', page: 'triggers', aliases: ['#gatilhos'] },
  slots: { label: 'Slots', hash: '#slots', page: 'environments' },
  system: { label: 'Computador', hash: '#system', page: 'system' },
  // DevRounds' own screens (P5 IA spec §5): the plan and what runs. `page` is the list a bare hash draws.
  plano: { label: 'Plano', hash: '#plano', page: 'roadmap' },
  execucao: { label: 'Execução', hash: '#execucao', page: 'gates' },
  // `#codigo?repo=&ref=&path=&line=` (P7-T04): the project's repository read from its code host, never stored.
  codigo: { label: 'Código', hash: '#codigo', page: 'code' },
}

/** The bar's tabs in cx-env order. `v1` marks the ones cx-env opens in its old panel (an `<a>`, not a button). */
export const V2_TABS: { id: V2Screen; v1: boolean }[] = [
  { id: 'terminals', v1: false },
  { id: 'tarefas', v1: false },
  { id: 'architect', v1: true },
  { id: 'linear', v1: true },
  { id: 'trace', v1: true },
]
/** Apps with a pill of their own after a divider on a wide screen; in the ⋯ menu on a phone. */
export const V2_PINNED: V2Screen[] = ['slack', 'google']
/** Tabs that do not fit a phone's bar: there they move into the ⋯ menu. */
export const V2_PHONE_MORE: V2Screen[] = ['architect', 'trace']
/**
 * The ⋯ menu (P5 IA spec §3): the V2's screens in cx-env order minus Configurações and Integrações (both in the
 * modal), then the DevRounds block. The shell ends it with Configurações and Sair, and on a phone puts the tabs and
 * apps that left the bar on top.
 */
export const V2_MORE: { id: V2Screen; v1: boolean }[] = [
  { id: 'metrics', v1: false },
  { id: 'prs', v1: true },
  { id: 'flow', v1: true },
  { id: 'triggers', v1: true },
  { id: 'slots', v1: true },
  { id: 'system', v1: true },
]
export const V2_DEVROUNDS: V2Screen[] = ['plano', 'execucao', 'codigo']

type ScreenTab = { label: string; list: RouteName; detail?: RouteName; param?: string }
/** Plano's tabs (`#plano/<tab>[/<item>]`): the list each draws and the detail an item opens beside it. */
export const PLAN_TABS = {
  fases: { label: 'Fases', list: 'roadmap', detail: 'phase', param: 'key' },
  quadro: { label: 'Quadro', list: 'board', detail: 'task', param: 'task' },
  achados: { label: 'Achados', list: 'findings' },
} as const satisfies Record<string, ScreenTab>
/** Execução's tabs (`#execucao/<tab>[/<item>]`). */
export const EXECUTION_TABS = {
  gates: { label: 'Gates', list: 'gates', detail: 'gate', param: 'id' },
  visual: { label: 'Visual', list: 'visual' },
  lotes: { label: 'Lotes', list: 'batches', detail: 'batch', param: 'id' },
  jobs: { label: 'Jobs', list: 'jobs' },
  balanco: { label: 'Balanço', list: 'balance' },
  // The run indicators (was Run metrics, `#/metrics/runs`): Execução is where runs are read (P5-T74).
  indicadores: { label: 'Indicadores', list: 'runMetrics' },
} as const satisfies Record<string, ScreenTab>
export type PlanTab = keyof typeof PLAN_TABS
export type ExecutionTab = keyof typeof EXECUTION_TABS
/** The tabs of a DevRounds screen, by screen. */
export const SCREEN_TABS: Partial<Record<V2Screen, Record<string, ScreenTab>>> = {
  plano: PLAN_TABS,
  execucao: EXECUTION_TABS,
}

/**
 * DevRounds-only pages with no V2 screen of their own, drawn alone in `#screen`, and the screens that link to each (P5
 * IA spec, decision 9). routes.test.ts holds every route to a home: a menu entry, a section, a tab, or one of these.
 */
export const LINKED_FROM: Partial<Record<RouteName, string>> = {
  run: 'Execução (gates, jobs, lotes, visual), a task, a slot, Computador and the notifications: one job run',
  terminal: "a session's modal (features/sessions/V2Panel.tsx) and a run with a terminal (features/runs/RunPage.tsx)",
  artifacts:
    'a run, from its artifacts strip (features/runs/RunPage.tsx), and a gate check (features/execution/ExecGates.tsx)',
  browser: 'Integrações, from the hub card (features/integrations/V2Integrations.tsx), and Computador',
  // Never drawn: app/PullRedirect.tsx replaces the hash with `#prs/<number>` once the row is read.
  pull: 'Tarefas, Atividade, Computador and a session: one pull request by row id, shown as #prs/<number>',
}

// `name` null: no route matches, or a hand-typed param is not valid percent-encoding (#/phase/%); the app shows the
// V2 home with no nav entry active instead of throwing. On a V2 hash `screen` is set and `name` is its page.
export type Route = {
  name: RouteName | null
  params: Record<string, string>
  query: URLSearchParams
  screen?: V2Screen
  /** `#configuracoes[/<section>[/<item>]]`: the modal over the screen below; a null `section` lets the modal pick. */
  settings?: { section: string | null; item: string | null }
}

const TABLE: [pattern: string, name: RouteName][] = [
  ...(Object.entries(ROUTES) as [RouteName, RouteSpec][]).map(([name, spec]): [string, RouteName] => [
    spec.pattern,
    name,
  ]),
  ...ALIASES,
]

/** The route of a location hash (`#/runs?state=failed`): the query part carries list filters. No hash is V2's home. */
export function matchRoute(hash: string): Route {
  const [path, search = ''] = (hash.replace(/^#/, '') || 'terminals').split('?', 2)
  const query = new URLSearchParams(search)
  if (!path.startsWith('/')) {
    // cx-env's `#terminal/<id>`: Terminais with that session's modal open over it (page-v2.html `route`).
    const panel = /^terminal\/([A-Za-z0-9_-]+)$/.exec(path)
    if (panel) return { name: 'sessions', params: { id: panel[1] }, query, screen: 'terminals' }
    // cx-env's `#tarefas/<id>`: Tarefas with that card's modal open over the board (P5-T48).
    const card = /^tarefas\/([A-Za-z0-9_.-]+)$/.exec(path)
    if (card) return { name: 'work', params: { id: card[1] }, query, screen: 'tarefas' }
    // cx-env's `#slack/<conversation>[/<thread>]`: one conversation, with that thread beside it (P5-T49).
    const chat = /^slack\/([A-Za-z0-9_-]{1,40})(?:\/([0-9.]{1,40}))?$/.exec(path)
    if (chat) return { name: 'messages', params: { channel: chat[1], thread: chat[2] ?? '' }, query, screen: 'slack' }
    // cx-env's `#google/mail/<folder>[/<thread>]` and `#google/agenda` (P5-T50).
    const google = /^google\/(mail|agenda)(?:\/([\w-]{1,100})(?:\/([A-Za-z0-9]{6,40}))?)?$/.exec(path)
    if (google) {
      const mail = google[1] === 'mail'
      const params = { tab: google[1], box: mail ? (google[2] ?? '') : '', thread: mail ? (google[3] ?? '') : '' }
      return { name: 'mail', params, query, screen: 'google' }
    }
    // cx-env's Linear routes (P5-T54): `#linear/mine|loose` pick the view; a card or a project opens beside the last one.
    const lin =
      /^linear\/(?:(mine|loose)|issue\/([A-Z][A-Z0-9]+(?:-[A-Z][A-Z0-9]+)?-\d+)|project\/([0-9a-fA-F-]{36}))$/.exec(
        path,
      )
    if (lin) {
      const params = { view: lin[1] ?? '', issue: lin[2] ?? '', project: (lin[3] ?? '').toLowerCase() }
      return { name: 'issues', params, query, screen: 'linear' }
    }
    // cx-env's `#prs/<number>` and `#gatilhos/<name>` (P5-T56): one pull request or trigger on the V1 page.
    // `#prs/ajustes` (P5-T111): the list with the Slack settings open above it.
    const pr = /^prs\/(\d{1,7}|ajustes)$/.exec(path)
    if (pr) {
      const params: Record<string, string> = pr[1] === 'ajustes' ? { settings: '1' } : { number: pr[1] }
      return { name: 'pulls', params, query, screen: 'prs' }
    }
    const trigger = /^(?:gatilhos|triggers)\/([A-Za-z0-9._-]{1,80})$/.exec(path)
    if (trigger) return { name: 'triggers', params: { trigger: trigger[1] }, query, screen: 'triggers' }
    // cx-env's Fluxo sub-screens (P5-T80, P5-T81): Execuções, one run by its uuid.
    const fluxo = /^(?:fluxo|flow)\/execucoes(?:\/([0-9a-fA-F-]{36}))?$/.exec(path)
    if (fluxo)
      return { name: 'flows', params: { view: 'runs', run: (fluxo[1] ?? '').toLowerCase() }, query, screen: 'flow' }
    // The Esteira (P5-T115, cx-env `#fluxo/esteira[/<flow>[/<run>]]`): the canvas, a flow, a run lit on its flow's graph.
    const esteira = /^(?:fluxo|flow)\/esteira(?:\/([a-z][a-z0-9-]{0,99})(?:\/([0-9a-fA-F-]{36}))?)?$/.exec(path)
    if (esteira) {
      const params = { view: 'esteira', item: esteira[1] ?? '', esteiraRun: (esteira[2] ?? '').toLowerCase() }
      return { name: 'flows', params, query, screen: 'flow' }
    }
    // The Fluxo areas (P5-T110 Filas, P5-T84 Agentes, P5-T85 Propostas): the list, or one queue, agent or proposal.
    const area = /^fluxo\/(filas|agentes|propostas|alertas|fluxos)(?:\/([A-Za-z0-9._-]{1,200}))?$/.exec(path)
    if (area) {
      const params = { view: AREA_VIEW[area[1]] ?? 'home', item: area[2] ?? '' }
      return { name: 'flows', params, query, screen: 'flow' }
    }
    // cx-env's `#trace/<id>`: one run of Atividade (P5-T55), a flow run's uuid here.
    const trace = /^trace\/([0-9a-fA-F-]{36})$/.exec(path)
    if (trace) return { name: 'runs', params: { trace: trace[1].toLowerCase() }, query, screen: 'trace' }
    // cx-env's `#metricas/<tab>`: one of Métricas' categories (P5-T64); no tab is Visão geral.
    const metrics = /^(?:metricas|metrics)\/(fluxo|qualidade|volume|custo)$/.exec(path)
    if (metrics) return { name: 'metrics', params: { tab: metrics[1] }, query, screen: 'metrics' }
    // The Configurações modal (P5 IA spec, decision 4); `#integrations`, the V2 cards, is its Integrações section now.
    const cfg = /^(?:configuracoes|settings)(?:\/([a-z]+)(?:\/(.+))?)?$/.exec(path)
    if (cfg || path === 'integrations') {
      const settings = cfg
        ? { section: cfg[1] ?? null, item: safeDecode(cfg[2]) }
        : { section: 'integracoes', item: null }
      return { name: null, params: {}, query, settings }
    }
    // Plano and Execução: a tab, and an item of it open beside its list (P5 IA spec §5).
    const own = /^(plano|execucao)(?:\/([a-z]+)(?:\/(.+))?)?$/.exec(path)
    if (own) {
      const screen = own[1] as 'plano' | 'execucao'
      const tabs = SCREEN_TABS[screen] ?? {}
      const tab = own[2] && own[2] in tabs ? own[2] : Object.keys(tabs)[0]
      const spec = tabs[tab]
      const item = safeDecode(own[3])
      if (item && spec.detail && spec.param)
        return { name: spec.detail, params: { tab, [spec.param]: item }, query, screen }
      return { name: spec.list, params: { tab }, query, screen }
    }
    // cx-env's sub-screens and slot panel (P5-T57): `#queue` under Slots, `#worktrees` under Computador, `#slot/<n>`;
    // `#system/<machine>` and `#worktrees/<machine>` pick the machine (the Machines page's place now).
    if (path === 'queue') return { name: 'environments', params: { sub: 'queue' }, query, screen: 'slots' }
    const slot = /^slot\/(\d{1,3})$/.exec(path)
    if (slot) return { name: 'environments', params: { slot: slot[1] }, query, screen: 'slots' }
    const box = /^(system|worktrees)(?:\/([\w.-]{1,64}))?$/.exec(path)
    if (box && (box[1] === 'worktrees' || box[2])) {
      const params = { sub: box[1] === 'worktrees' ? 'worktrees' : '', machine: box[2] ?? '' }
      return { name: 'system', params, query, screen: 'system' }
    }
    // cx-env's `#architect/new`: the Agentes screen with the new-item composer open (the sheet on a phone, P5-T53).
    if (path === 'architect/new') return { name: 'issues', params: { new: '1' }, query, screen: 'architect' }
    const wanted = `#${path}`
    const screen = (Object.keys(V2_SCREENS) as V2Screen[]).find(
      (id) => V2_SCREENS[id].hash === wanted || V2_SCREENS[id].aliases?.includes(wanted),
    )
    return screen ? { name: V2_SCREENS[screen].page, params: {}, query, screen } : { name: null, params: {}, query }
  }
  for (const [pattern, name] of TABLE) {
    const names: string[] = []
    const source = pattern.replace(/:(\w+)/g, (_, param: string) => {
      names.push(param)
      return '(.+)'
    })
    const found = new RegExp(`^${source}$`).exec(path)
    if (!found) continue
    try {
      const params = Object.fromEntries(names.map((param, i) => [param, decodeURIComponent(found[i + 1])]))
      return { name, params, query }
    } catch {
      break
    }
  }
  return { name: null, params: {}, query }
}

function safeDecode(value: string | undefined): string | null {
  if (!value) return null
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

/** The hash of a route with its params and query filled in (`hrefOf('run', {id}, q)` = `#/runs/<id>?<q>`). */
export function hrefOf(name: RouteName, params: Record<string, string> = {}, query?: URLSearchParams): string {
  const path = ROUTES[name].pattern.replace(/:(\w+)/g, (_, param: string) => encodeURIComponent(params[param] ?? ''))
  return `#${path}${query && query.size > 0 ? `?${query}` : ''}`
}

// The old DevRounds list hashes a V2 screen now draws (spec decision 4). A detail with no V2 home (`#/runs/<id>`,
// LINKED_FROM) keeps its path and draws alone.
const OLD_TO_V2: Partial<Record<RouteName, V2Screen>> = {
  sessions: 'terminals',
  work: 'tarefas',
  issues: 'linear',
  runs: 'trace',
  metrics: 'metrics',
  messages: 'slack',
  mail: 'google',
  pulls: 'prs',
  flows: 'flow',
  triggers: 'triggers',
  environments: 'slots',
  system: 'system',
  code: 'codigo',
}

// The old DevRounds pages the IA moved (P5 IA spec §3, decision 4): into a Configurações section, or a tab of Plano or
// Execução. A detail keeps its id as the item (`#/vault/<id>` → `#configuracoes/segredos/<id>`).
const OLD_TO_HOME: Partial<Record<RouteName, string>> = {
  notifications: 'configuracoes/notificacoes',
  integrations: 'configuracoes/provedores',
  integration: 'configuracoes/provedores/:id',
  vault: 'configuracoes/segredos',
  secret: 'configuracoes/segredos/:id',
  monitors: 'configuracoes/patrulhas',
  monitor: 'configuracoes/patrulhas/:id',
  queues: 'configuracoes/filas',
  schedules: 'configuracoes/agendamentos',
  conventions: 'configuracoes/convencoes',
  history: 'configuracoes/eventos',
  hubCalls: 'configuracoes/chamadas',
  roadmap: 'plano/fases',
  phase: 'plano/fases/:key',
  board: 'plano/quadro',
  task: 'plano/quadro/:task',
  findings: 'plano/achados',
  gates: 'execucao/gates',
  gate: 'execucao/gates/:id',
  visual: 'execucao/visual',
  batches: 'execucao/lotes',
  batch: 'execucao/lotes/:id',
  jobs: 'execucao/jobs',
  balance: 'execucao/balanco',
  // Overview stops being a screen (P5 IA spec, decision 8): what waits for a person is the dock's "Aguardando você"
  // (control-plane notifications/dock.ts), what got worse and the measured fixes are Balanço.
  overview: 'execucao/balanco',
  runMetrics: 'execucao/indicadores',
}

/** The V2 hash an old DevRounds list hash moves to, filters kept (`#/runs?state=failed` → `#trace?state=failed`). */
export function v2Redirect(route: Route): string | null {
  const home = route.screen || route.settings || route.name === null ? undefined : OLD_TO_HOME[route.name]
  if (home) {
    const path = home.replace(/:(\w+)/g, (_, param: string) => encodeURIComponent(route.params[param] ?? ''))
    return `#${path}${route.query.size > 0 ? `?${route.query}` : ''}`
  }
  // A session's page is its modal over Terminais now (P5-T46).
  if (!route.screen && route.name === 'session') return `#terminal/${route.params.id}`
  // Details whose lists moved to a V1 screen (P5-T59): a trigger by key, a Linear issue by identifier, and the
  // Machines page and a worktree, both read on Computador (P5-T57).
  if (!route.screen && route.name === 'trigger') return `#gatilhos/${encodeURIComponent(route.params.id ?? '')}`
  if (!route.screen && route.name === 'issue') {
    const [provider, identifier] = (route.params.id ?? '').split(/:(.*)/s, 2)
    return provider === 'linear' && identifier ? `#linear/issue/${identifier}` : V2_SCREENS.linear.hash
  }
  if (!route.screen && route.name === 'machines') return V2_SCREENS.system.hash
  if (!route.screen && route.name === 'environment') return '#worktrees'
  // The Messages and Mail pages kept the open conversation in the query (`?c=&t=`, `?box=&t=`); the V2 hash has it in
  // the path. The Calendar page is the Google screen's Agenda tab.
  const q = route.query
  const t = q.get('t') ? `/${q.get('t')}` : ''
  if (!route.screen && route.name === 'messages' && q.get('c')) return `#slack/${q.get('c')}${t}`
  if (!route.screen && route.name === 'mail' && (q.get('box') || t))
    return `#google/mail/${q.get('box') || 'inbox'}${t}`
  if (!route.screen && route.name === 'calendar') return '#google/agenda'
  const screen = route.screen || route.name === null ? undefined : OLD_TO_V2[route.name]
  if (!screen) return null
  return `${V2_SCREENS[screen].hash}${route.query.size > 0 ? `?${route.query}` : ''}`
}
